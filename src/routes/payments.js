import crypto from 'node:crypto';
import { Router } from 'express';
import { formatPaymentPaidMessage, sendWhatsAppText } from '../domain/whatsapp.js';

function verifyMidtransSignature(body, serverKey) {
  const raw = `${body.order_id || ''}${body.status_code || ''}${body.gross_amount || ''}${serverKey}`;
  const expected = crypto.createHash('sha512').update(raw).digest('hex');
  const provided = String(body.signature_key || '').toLowerCase();
  if (expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}

function mapMidtransStatus(txStatus) {
  if (txStatus === 'settlement' || txStatus === 'capture') return 'TERBAYAR';
  if (txStatus === 'refund' || txStatus === 'partial_refund') return 'DIKEMBALIKAN';
  if (['deny', 'cancel', 'expire', 'failure'].includes(txStatus)) return 'GAGAL';
  return 'BELUM_DIBAYAR';
}

function extractBaseOrderId(midtransOrderId) {
  return String(midtransOrderId || '').replace(/-R\d+$/i, '');
}

async function chargeMidtransQris({
  apiUrl,
  serverKey,
  midtransOrderId,
  grossAmount,
  expireMinutes,
}) {
  const auth = Buffer.from(`${serverKey}:`).toString('base64');
  const res = await fetch(`${apiUrl}/v2/charge`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Basic ${auth}`,
    },
    body: JSON.stringify({
      payment_type: 'qris',
      transaction_details: {
        order_id: midtransOrderId,
        gross_amount: Math.round(Number(grossAmount)),
      },
      custom_expiry: {
        expiry_duration: expireMinutes,
        unit: 'minute',
      },
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || (json.status_code && !String(json.status_code).startsWith('2'))) {
    throw new Error(json?.status_message || `Midtrans charge gagal (${res.status}).`);
  }
  const qrAction = Array.isArray(json.actions)
    ? json.actions.find((a) => a.name === 'generate-qr-code')
    : null;
  return {
    qrisUrl: qrAction?.url || json.qr_string || null,
    transactionId: json.transaction_id || midtransOrderId,
    expiryTime: json.expiry_time ? new Date(json.expiry_time).toISOString() : null,
  };
}

export function createPaymentsRouter(db, options = {}) {
  const { midtransServerKey, midtransApiUrl, paymentExpireMinutes, timezone = 'Asia/Jakarta' } =
    options;
  const router = Router();

  // POST /api/payments/:id_pesanan/qris (buat transaksi QRIS baru atau Bayar Ulang via Midtrans)
  router.post('/payments/:id_pesanan/qris', async (req, res) => {
    if (!midtransServerKey || !midtransApiUrl) {
      return res.status(503).json({
        success: false,
        code: 'MIDTRANS_NOT_CONFIGURED',
        message: 'MIDTRANS_SERVER_KEY atau MIDTRANS_API_URL belum dikonfigurasi.',
      });
    }

    const orderId = String(req.params.id_pesanan || '').trim().toUpperCase();
    const forceNew = Boolean(req.body?.force_new);

    const prep = await db.withTransaction(async (client) => {
      const orderRes = await client.query(
        'SELECT * FROM pesanan WHERE id_pesanan = $1 FOR UPDATE',
        [orderId]
      );
      const order = orderRes.rows[0];
      if (!order) return { error: 404, message: 'Pesanan tidak ditemukan.' };
      if (order.status_pesanan === 'DIBATALKAN') {
        return { error: 422, message: 'Pesanan sudah dibatalkan.' };
      }

      const paysRes = await client.query(
        `SELECT * FROM pembayaran
         WHERE id_pesanan = $1
         ORDER BY id_pembayaran DESC`,
        [orderId]
      );
      const latest = paysRes.rows[0] || null;
      if (paysRes.rows.some((p) => p.status_bayar === 'TERBAYAR')) {
        return { error: 409, message: 'Pesanan ini sudah terbayar.' };
      }

      const stillValid =
        latest &&
        latest.status_bayar === 'BELUM_DIBAYAR' &&
        latest.qris_url &&
        latest.kedaluwarsa_pada &&
        new Date(latest.kedaluwarsa_pada) > new Date();

      if (stillValid && !forceNew) {
        return { existing: latest };
      }

      const attempt = paysRes.rows.length;
      const reuseInitial =
        latest && latest.status_bayar === 'BELUM_DIBAYAR' && !latest.qris_url && !forceNew;
      const midtransOrderId = reuseInitial ? orderId : `${orderId}-R${attempt + 1}`;

      return { order, latest, reuseInitial, midtransOrderId };
    });

    if (prep.error) {
      return res.status(prep.error).json({ success: false, message: prep.message });
    }
    if (prep.existing) {
      return res.json({ success: true, data: prep.existing });
    }

    let charge;
    try {
      charge = await chargeMidtransQris({
        apiUrl: midtransApiUrl,
        serverKey: midtransServerKey,
        midtransOrderId: prep.midtransOrderId,
        grossAmount: prep.order.total,
        expireMinutes: paymentExpireMinutes,
      });
    } catch (err) {
      return res.status(502).json({
        success: false,
        message: err.message || 'Gagal membuat transaksi QRIS di Midtrans.',
      });
    }

    const expiresAt =
      charge.expiryTime ||
      new Date(Date.now() + paymentExpireMinutes * 60 * 1000).toISOString();

    const saved = await db.withTransaction(async (client) => {
      if (prep.reuseInitial && prep.latest) {
        const upd = await client.query(
          `UPDATE pembayaran
           SET qris_url = $1, kedaluwarsa_pada = $2, bukti_ref = $3, diperbarui_pada = NOW()
           WHERE id_pembayaran = $4
           RETURNING id_pembayaran, id_pesanan, metode, jumlah, status_bayar,
                     qris_url, kedaluwarsa_pada, waktu_bayar`,
          [charge.qrisUrl, expiresAt, charge.transactionId, prep.latest.id_pembayaran]
        );
        return upd.rows[0];
      }

      // Tandai percobaan QRIS sebelumnya gagal sebelum membuat baris pembayaran baru (Bayar Ulang)
      await client.query(
        `UPDATE pembayaran
         SET status_bayar = 'GAGAL', diperbarui_pada = NOW()
         WHERE id_pesanan = $1 AND status_bayar = 'BELUM_DIBAYAR'`,
        [orderId]
      );
      const ins = await client.query(
        `INSERT INTO pembayaran
           (id_pesanan, metode, jumlah, status_bayar, qris_url,
            kedaluwarsa_pada, waktu_bayar, bukti_ref)
         VALUES ($1, 'QRIS', $2, 'BELUM_DIBAYAR', $3, $4, NULL, $5)
         RETURNING id_pembayaran, id_pesanan, metode, jumlah, status_bayar,
                   qris_url, kedaluwarsa_pada, waktu_bayar`,
        [orderId, prep.order.total, charge.qrisUrl, expiresAt, charge.transactionId]
      );
      return ins.rows[0];
    });

    return res.status(201).json({
      success: true,
      message: 'Transaksi QRIS berhasil dibuat.',
      data: saved,
    });
  });

  // GET /api/payments/:id_pesanan/status
  router.get('/payments/:id_pesanan/status', async (req, res) => {
    const id = String(req.params.id_pesanan || '').trim().toUpperCase();
    const payRes = await db.query(
      `SELECT pay.id_pembayaran, pay.id_pesanan, pay.metode, pay.jumlah,
              pay.status_bayar, pay.qris_url, pay.kedaluwarsa_pada, pay.waktu_bayar,
              p.status_pesanan, p.is_preorder, p.estimasi_siap
       FROM pembayaran pay
       JOIN pesanan p ON p.id_pesanan = pay.id_pesanan
       WHERE pay.id_pesanan = $1
       ORDER BY pay.id_pembayaran DESC
       LIMIT 1`,
      [id]
    );
    const payment = payRes.rows[0];
    if (!payment) {
      return res.status(404).json({
        success: false,
        message: 'Data pembayaran tidak ditemukan.',
      });
    }

    return res.json({
      success: true,
      data: payment,
    });
  });

  // POST /api/payments/webhook (notifikasi resmi Midtrans QRIS)
  router.post('/payments/webhook', async (req, res) => {
    if (!midtransServerKey) {
      return res.status(503).json({
        success: false,
        message: 'MIDTRANS_SERVER_KEY belum dikonfigurasi.',
      });
    }

    const body = req.body || {};
    if (!verifyMidtransSignature(body, midtransServerKey)) {
      return res.status(401).json({
        success: false,
        message: 'Signature Midtrans tidak valid.',
      });
    }

    const orderId = extractBaseOrderId(body.order_id);
    const nextStatus = mapMidtransStatus(
      String(body.transaction_status || '').toLowerCase()
    );

    const updated = await db.withTransaction(async (client) => {
      const orderRes = await client.query(
        'SELECT * FROM pesanan WHERE id_pesanan = $1 FOR UPDATE',
        [orderId]
      );
      const order = orderRes.rows[0];
      if (!order) return null;

      const payRes = await client.query(
        `SELECT * FROM pembayaran
         WHERE id_pesanan = $1
         ORDER BY id_pembayaran DESC
         LIMIT 1
         FOR UPDATE`,
        [orderId]
      );
      const payment = payRes.rows[0];
      if (!payment) return null;

      if (payment.status_bayar === nextStatus) {
        return { id_pesanan: orderId, status_bayar: nextStatus };
      }

      let estimasiSiap = order.estimasi_siap;
      let newlyPaid = false;

      if (nextStatus === 'TERBAYAR') {
        newlyPaid = true;
        const paidAt = new Date();
        await client.query(
          `UPDATE pembayaran
           SET status_bayar = 'TERBAYAR', waktu_bayar = $1,
               bukti_ref = $2, diperbarui_pada = NOW()
           WHERE id_pembayaran = $3`,
          [paidAt.toISOString(), body.transaction_id || null, payment.id_pembayaran]
        );

        if (order.is_preorder) {
          const poRes = await client.query(
            `SELECT COALESCE(MAX(p.lama_po_hari), 1) AS max_po
             FROM detail_pesanan dp
             JOIN produk p ON p.id_produk = dp.id_produk
             WHERE dp.id_pesanan = $1`,
            [orderId]
          );
          const days = Number(poRes.rows[0]?.max_po || 1);
          estimasiSiap = new Date(
            paidAt.getTime() + days * 24 * 60 * 60 * 1000
          ).toISOString();
          await client.query(
            `UPDATE pesanan
             SET estimasi_siap = $1, diperbarui_pada = NOW()
             WHERE id_pesanan = $2`,
            [estimasiSiap, orderId]
          );
        }
      } else {
        // Sesuai Activity Tab 2 & 3: status GAGAL tidak langsung membatalkan pesanan
        // agar pelanggan bisa memilih "Bayar Ulang". Pembatalan dilakukan lewat
        // POST /api/orders/:id/cancel atau otomatis saat kedaluwarsa (releaseExpiredOrders).
        await client.query(
          `UPDATE pembayaran
           SET status_bayar = $1, diperbarui_pada = NOW()
           WHERE id_pembayaran = $2`,
          [nextStatus, payment.id_pembayaran]
        );
      }

      return {
        id_pesanan: orderId,
        status_bayar: nextStatus,
        newlyPaid,
        order: { ...order, estimasi_siap: estimasiSiap },
      };
    });

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: 'Pesanan tidak ditemukan.',
      });
    }

    if (updated.newlyPaid && updated.order?.no_kontak) {
      sendWhatsAppText(
        options,
        updated.order.no_kontak,
        formatPaymentPaidMessage(updated.order, timezone)
      ).catch(() => {});
    }

    return res.json({
      success: true,
      data: { id_pesanan: updated.id_pesanan, status_bayar: updated.status_bayar },
    });
  });

  return router;
}
