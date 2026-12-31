import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express, { Router } from 'express';
import {
  formatAdminPaymentProofMessage,
  formatCustomerProofSubmittedMessage,
  formatPaymentPaidMessage,
  formatPaymentRejectedMessage,
  normalizeWaNumber,
  sendWhatsAppImage,
  sendWhatsAppText,
} from '../domain/whatsapp.js';
import {
  createKeyRateLimiter,
  createRateLimiter,
} from '../middleware/rateLimit.js';
import {
  addError,
  detectImageType,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const MAX_PROOF_BYTES = 3 * 1024 * 1024;
const PROOF_URL_PREFIX = '/api/admin/uploads/bukti/';
const SAFE_PROOF_FILENAME_RE = /^bukti-[a-f0-9-]+\.(jpg|png|webp)$/;
const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

function isUploadedProofRef(ref) {
  return typeof ref === 'string' && ref.startsWith(PROOF_URL_PREFIX);
}

function verifyMidtransSignature(body, serverKey) {
  const raw = `${body.order_id || ''}${body.status_code || ''}${body.gross_amount || ''}${serverKey}`;
  const expected = crypto.createHash('sha512').update(raw).digest('hex');
  const provided = String(body.signature_key || '').toLowerCase();
  const expBuf = Buffer.from(expected, 'utf8');
  const provBuf = Buffer.from(provided, 'utf8');
  if (expBuf.length !== provBuf.length) return false;
  return crypto.timingSafeEqual(expBuf, provBuf);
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

export function createPaymentsRouter(db, authAdmin, options = {}) {
  const {
    midtransServerKey,
    midtransApiUrl,
    staticQrisUrl = '',
    waAdminPhone = '',
    paymentExpireMinutes,
    timezone = 'Asia/Jakarta',
    ipGuard = null,
  } = options;
  const midtransEnabled = Boolean(midtransServerKey && midtransApiUrl);
  const proofUploadDir = path.join(
    options.uploadDir || path.resolve('storage/uploads'),
    'bukti'
  );
  const noteAnomaly = (req, reason) => ipGuard?.recordAnomaly(req, reason);
  const qrisLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 15,
    onLimit: (req) => noteAnomaly(req, 'Rate limit QRIS terlampaui'),
  });
  const statusLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 40,
    onLimit: (req) => noteAnomaly(req, 'Rate limit cek status pembayaran terlampaui'),
  });
  const proofLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    onLimit: (req) => noteAnomaly(req, 'Rate limit upload bukti terlampaui'),
  });
  const proofPhoneLimiter = createKeyRateLimiter({
    windowMs: 24 * 60 * 60 * 1000,
    max: 3,
  });
  const rawProofParser = express.raw({
    type: ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'],
    limit: '3mb',
  });
  const router = Router();

  // POST /api/payments/:id_pesanan/qris (Midtrans QRIS dinamis atau otomatis fallback QRIS Statis)
  router.post('/payments/:id_pesanan/qris', qrisLimiter, async (req, res) => {
    const orderId = String(req.params.id_pesanan || '').trim().toUpperCase();
    const forceNew = Boolean(req.body?.force_new);

    // Mode QRIS Statis (aktif otomatis saat Midtrans belum dikonfigurasi)
    if (!midtransEnabled) {
      const staticRes = await db.withTransaction(async (client) => {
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

        const qrisTarget = staticQrisUrl || null;
        if (latest && latest.status_bayar === 'BELUM_DIBAYAR') {
          if (isUploadedProofRef(latest.bukti_ref)) {
            if (forceNew) {
              return {
                error: 409,
                message: 'Bukti pembayaran Anda sedang diverifikasi admin.',
              };
            }
            return {
              payment: {
                ...latest,
                qris_url: latest.qris_url || qrisTarget,
              },
            };
          }

          const notExpired =
            !latest.kedaluwarsa_pada || new Date(latest.kedaluwarsa_pada) > new Date();
          if (!forceNew || notExpired) {
            if (qrisTarget && !latest.qris_url) {
              await client.query(
                `UPDATE pembayaran SET qris_url = $1, diperbarui_pada = NOW()
                 WHERE id_pembayaran = $2`,
                [qrisTarget, latest.id_pembayaran]
              );
            }
            return {
              payment: {
                ...latest,
                qris_url: latest.qris_url || qrisTarget,
              },
            };
          }
        }

        const expiresAt = new Date(
          Date.now() + paymentExpireMinutes * 60 * 1000
        ).toISOString();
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
           VALUES ($1, 'QRIS', $2, 'BELUM_DIBAYAR', $3, $4, NULL, NULL)
           RETURNING id_pembayaran, id_pesanan, metode, jumlah, status_bayar,
                     qris_url, kedaluwarsa_pada, waktu_bayar, bukti_ref`,
          [orderId, order.total, qrisTarget, expiresAt]
        );
        return { payment: ins.rows[0] };
      });

      if (staticRes.error) {
        return res.status(staticRes.error).json({
          success: false,
          message: staticRes.message,
        });
      }

      const { bukti_ref: proofRef, ...publicPay } = staticRes.payment;
      return res.json({
        success: true,
        data: {
          ...publicPay,
          mode: 'STATIC',
          bukti_terunggah: isUploadedProofRef(proofRef),
        },
      });
    }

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

      if (
        latest &&
        latest.status_bayar === 'BELUM_DIBAYAR' &&
        isUploadedProofRef(latest.bukti_ref)
      ) {
        return { error: 409, message: 'Bukti pembayaran Anda sedang diverifikasi admin.' };
      }

      const stillValid =
        latest &&
        latest.status_bayar === 'BELUM_DIBAYAR' &&
        latest.qris_url &&
        latest.kedaluwarsa_pada &&
        new Date(latest.kedaluwarsa_pada) > new Date();

      if (stillValid) {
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
      return res.json({
        success: true,
        data: { ...prep.existing, mode: 'MIDTRANS', bukti_terunggah: false },
      });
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
      data: { ...saved, mode: 'MIDTRANS', bukti_terunggah: false },
    });
  });

  // POST /api/payments/:id_pesanan/proof (upload bukti transfer QRIS statis, mendukung guest dengan verifikasi WA)
  router.post(
    '/payments/:id_pesanan/proof',
    proofLimiter,
    rawProofParser,
    async (req, res) => {
      const orderId = String(req.params.id_pesanan || '').trim().toUpperCase();
      const contactHeader = normalizeWaNumber(req.header('x-order-contact') || '');
      const buf = req.body;

      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        return res.status(422).json({
          success: false,
          message: 'Foto bukti pembayaran wajib diunggah.',
        });
      }
      if (buf.length > MAX_PROOF_BYTES) {
        return res.status(413).json({
          success: false,
          message: 'Ukuran foto bukti pembayaran maksimal 3 MB.',
        });
      }

      const detected = detectImageType(buf);
      if (!detected) {
        await noteAnomaly(req, 'Upload bukti bukan gambar valid');
        return res.status(422).json({
          success: false,
          message: 'Format file tidak didukung. Gunakan gambar JPG, PNG, atau WebP.',
        });
      }

      const check = await db.query(
        'SELECT * FROM pesanan WHERE id_pesanan = $1 LIMIT 1',
        [orderId]
      );
      const existingOrder = check.rows[0];
      if (!existingOrder) {
        return res.status(404).json({
          success: false,
          message: 'Pesanan tidak ditemukan.',
        });
      }

      const orderDigits = normalizeWaNumber(existingOrder.no_kontak);
      if (!contactHeader || contactHeader !== orderDigits) {
        await noteAnomaly(req, 'Nomor WA tidak cocok saat upload bukti');
        return res.status(403).json({
          success: false,
          message: 'Nomor WhatsApp tidak cocok dengan data pemesan pada pesanan ini.',
        });
      }

      const phoneLimit = proofPhoneLimiter.check(orderDigits);
      if (!phoneLimit.allowed) {
        await noteAnomaly(req, 'Batas harian upload bukti per nomor WA terlampaui');
        res.setHeader('Retry-After', String(phoneLimit.retryAfter));
        return res.status(429).json({
          success: false,
          message:
            'Nomor WhatsApp ini sudah mencapai batas pengiriman bukti hari ini. Hubungi admin untuk bantuan.',
          retry_after_seconds: phoneLimit.retryAfter,
        });
      }

      const filename = `bukti-${crypto.randomUUID()}.${detected.ext}`;
      const proofUrl = `${PROOF_URL_PREFIX}${filename}`;

      await fs.mkdir(proofUploadDir, { recursive: true });
      const filePath = path.join(proofUploadDir, filename);
      await fs.writeFile(filePath, buf);

      let saved;
      try {
        saved = await db.withTransaction(async (client) => {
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
             ORDER BY id_pembayaran DESC
             FOR UPDATE`,
            [orderId]
          );
          if (paysRes.rows.some((p) => p.status_bayar === 'TERBAYAR')) {
            return { error: 409, message: 'Pesanan ini sudah berstatus Terbayar.' };
          }

          const latest = paysRes.rows[0] || null;
          if (
            latest &&
            latest.status_bayar === 'BELUM_DIBAYAR' &&
            isUploadedProofRef(latest.bukti_ref)
          ) {
            return {
              error: 409,
              message: 'Bukti pembayaran Anda sudah diterima dan sedang diverifikasi admin.',
            };
          }

          if (latest && latest.status_bayar === 'BELUM_DIBAYAR') {
            await client.query(
              `UPDATE pembayaran
               SET bukti_ref = $1, diperbarui_pada = NOW()
               WHERE id_pembayaran = $2`,
              [proofUrl, latest.id_pembayaran]
            );
          } else {
            const expiresAt = new Date(
              Date.now() + paymentExpireMinutes * 60 * 1000
            ).toISOString();
            await client.query(
              `INSERT INTO pembayaran
                 (id_pesanan, metode, jumlah, status_bayar, qris_url,
                  kedaluwarsa_pada, waktu_bayar, bukti_ref)
               VALUES ($1, 'QRIS', $2, 'BELUM_DIBAYAR', $3, $4, NULL, $5)`,
              [orderId, order.total, staticQrisUrl || null, expiresAt, proofUrl]
            );
          }

          await client.query(
            `INSERT INTO riwayat_status_pesanan
               (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
             VALUES ($1, $2, $3, NULL, NOW(), $4)`,
            [
              orderId,
              order.status_pesanan,
              order.status_pesanan,
              'Bukti pembayaran diunggah pelanggan, menunggu verifikasi admin.',
            ]
          );

          return { order };
        });
      } catch (err) {
        await fs.unlink(filePath).catch(() => {});
        throw err;
      }

      if (saved.error) {
        await fs.unlink(filePath).catch(() => {});
        return res.status(saved.error).json({
          success: false,
          message: saved.message,
        });
      }

      proofPhoneLimiter.record(orderDigits);

      const [adminWaNotified, customerWaNotified] = await Promise.all([
        waAdminPhone
          ? sendWhatsAppImage(
              options,
              waAdminPhone,
              {
                buffer: buf,
                mimetype: detected.mime,
                fileName: `bukti-${orderId}.${detected.ext}`,
                caption: formatAdminPaymentProofMessage(saved.order),
              },
              { initiateSession: false }
            )
          : false,
        saved.order?.no_kontak
          ? sendWhatsAppText(
              options,
              saved.order.no_kontak,
              formatCustomerProofSubmittedMessage(saved.order),
              { initiateSession: false }
            )
          : false,
      ]);

      return res.json({
        success: true,
        message: 'Bukti pembayaran berhasil dikirim ke admin.',
        data: {
          id_pesanan: orderId,
          status_bayar: 'BELUM_DIBAYAR',
          bukti_terunggah: true,
          admin_wa_notified: adminWaNotified,
          customer_wa_notified: customerWaNotified,
        },
      });
    }
  );

  // GET /api/admin/uploads/bukti/:filename (akses foto bukti transfer khusus admin)
  router.get('/admin/uploads/bukti/:filename', authAdmin, async (req, res) => {
    const filename = String(req.params.filename || '');
    if (!SAFE_PROOF_FILENAME_RE.test(filename)) {
      return res.status(404).json({ message: 'File bukti tidak ditemukan.' });
    }
    const ext = filename.split('.').pop();
    const filePath = path.join(proofUploadDir, filename);
    try {
      const data = await fs.readFile(filePath);
      res.setHeader('Content-Type', MIME_BY_EXT[ext] || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.send(data);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return res.status(404).json({ message: 'File bukti tidak ditemukan.' });
      }
      throw err;
    }
  });

  // PUT /api/admin/orders/:id_pesanan/payment (verifikasi manual pembayaran QRIS statis oleh admin)
  router.put('/admin/orders/:id_pesanan/payment', authAdmin, async (req, res) => {
    const orderId = String(req.params.id_pesanan || '').trim().toUpperCase();
    const statusBayar = String(
      normalizeInput(req.body?.status_bayar) || ''
    ).toUpperCase();
    const catatan = normalizeInput(req.body?.catatan);

    const errors = {};
    if (statusBayar !== 'TERBAYAR' && statusBayar !== 'GAGAL') {
      addError(errors, 'status_bayar', 'Status pembayaran harus TERBAYAR atau GAGAL.');
    }
    if (catatan && (typeof catatan !== 'string' || catatan.length > 255)) {
      addError(errors, 'catatan', 'Catatan maksimal 255 karakter.');
    }
    throwIfErrors(errors);

    const outcome = await db.withTransaction(async (client) => {
      const orderRes = await client.query(
        'SELECT * FROM pesanan WHERE id_pesanan = $1 FOR UPDATE',
        [orderId]
      );
      const order = orderRes.rows[0];
      if (!order) return { error: 404, message: 'Pesanan tidak ditemukan.' };
      if (order.status_pesanan === 'DIBATALKAN') {
        return { error: 422, message: 'Pesanan yang dibatalkan tidak bisa diverifikasi.' };
      }

      const payRes = await client.query(
        `SELECT * FROM pembayaran
         WHERE id_pesanan = $1
         ORDER BY id_pembayaran DESC
         LIMIT 1
         FOR UPDATE`,
        [orderId]
      );
      const payment = payRes.rows[0];
      if (!payment) {
        return { error: 404, message: 'Data pembayaran tidak ditemukan.' };
      }
      if (payment.status_bayar !== 'BELUM_DIBAYAR') {
        return {
          error: 409,
          message:
            payment.status_bayar === 'TERBAYAR'
              ? 'Pembayaran pesanan ini sudah berstatus Terbayar.'
              : `Pembayaran dengan status ${payment.status_bayar} tidak dapat diverifikasi ulang.`,
        };
      }

      let estimasiSiap = order.estimasi_siap;
      let waktuBayar = payment.waktu_bayar;

      if (statusBayar === 'TERBAYAR') {
        const paidAt = new Date();
        waktuBayar = paidAt.toISOString();
        await client.query(
          `UPDATE pembayaran
           SET status_bayar = 'TERBAYAR', waktu_bayar = $1, diperbarui_pada = NOW()
           WHERE id_pembayaran = $2`,
          [waktuBayar, payment.id_pembayaran]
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

        await client.query(
          `INSERT INTO riwayat_status_pesanan
             (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
           VALUES ($1, $2, $3, $4, NOW(), $5)`,
          [
            orderId,
            order.status_pesanan,
            order.status_pesanan,
            req.admin.id_admin,
            catatan || 'Pembayaran QRIS dikonfirmasi lunas oleh admin.',
          ]
        );
      } else {
        const retryUntil = new Date(
          Date.now() + paymentExpireMinutes * 60 * 1000
        ).toISOString();
        await client.query(
          `UPDATE pembayaran
           SET status_bayar = 'GAGAL',
               kedaluwarsa_pada = GREATEST(COALESCE(kedaluwarsa_pada, $1::timestamptz), $1::timestamptz),
               diperbarui_pada = NOW()
           WHERE id_pembayaran = $2`,
          [retryUntil, payment.id_pembayaran]
        );
        await client.query(
          `INSERT INTO riwayat_status_pesanan
             (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
           VALUES ($1, $2, $3, $4, NOW(), $5)`,
          [
            orderId,
            order.status_pesanan,
            order.status_pesanan,
            req.admin.id_admin,
            catatan || 'Bukti pembayaran ditolak admin.',
          ]
        );
      }

      return {
        order: { ...order, estimasi_siap: estimasiSiap },
        status_bayar: statusBayar,
        waktu_bayar: waktuBayar,
        estimasi_siap: estimasiSiap,
      };
    });

    if (outcome.error) {
      return res.status(outcome.error).json({
        success: false,
        message: outcome.message,
      });
    }

    if (outcome.order?.no_kontak) {
      const msg =
        statusBayar === 'TERBAYAR'
          ? formatPaymentPaidMessage(outcome.order, timezone)
          : formatPaymentRejectedMessage(outcome.order, catatan);
      sendWhatsAppText(options, outcome.order.no_kontak, msg).catch(() => {});
    }

    return res.json({
      success: true,
      message:
        statusBayar === 'TERBAYAR'
          ? 'Pembayaran berhasil dikonfirmasi lunas.'
          : 'Bukti pembayaran ditolak.',
      data: {
        id_pesanan: orderId,
        status_bayar: outcome.status_bayar,
        waktu_bayar: outcome.waktu_bayar,
        estimasi_siap: outcome.estimasi_siap,
      },
    });
  });

  // GET /api/payments/:id_pesanan/status
  router.get('/payments/:id_pesanan/status', statusLimiter, async (req, res) => {
    const id = String(req.params.id_pesanan || '').trim().toUpperCase();
    const payRes = await db.query(
      `SELECT pay.id_pembayaran, pay.id_pesanan, pay.metode, pay.jumlah,
              pay.status_bayar, pay.qris_url, pay.kedaluwarsa_pada, pay.waktu_bayar,
              pay.bukti_ref, p.status_pesanan, p.is_preorder, p.estimasi_siap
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

    const { bukti_ref: proofRef, ...publicPay } = payment;
    return res.json({
      success: true,
      data: {
        ...publicPay,
        mode: midtransEnabled ? 'MIDTRANS' : 'STATIC',
        bukti_terunggah: isUploadedProofRef(proofRef),
      },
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

      if (Math.round(Number(body.gross_amount)) !== Math.round(Number(order.total))) {
        return {
          error: 422,
          message: 'Nominal pembayaran Midtrans tidak cocok dengan total pesanan.',
        };
      }

      if (order.status_pesanan === 'DIBATALKAN') {
        if (nextStatus === 'TERBAYAR') {
          await client.query(
            `INSERT INTO riwayat_status_pesanan
               (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
             VALUES ($1, 'DIBATALKAN', 'DIBATALKAN', NULL, NOW(), $2)`,
            [
              orderId,
              `Pembayaran Midtrans (${body.transaction_id || '-'}) masuk terlambat setelah pesanan dibatalkan; perlu tindak lanjut refund admin.`,
            ]
          );
        }
        return {
          id_pesanan: orderId,
          status_bayar: payment.status_bayar,
          newlyPaid: false,
          latePaymentOnCancelled: nextStatus === 'TERBAYAR',
          order,
        };
      }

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
    if (updated.error) {
      return res.status(updated.error).json({
        success: false,
        message: updated.message,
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
      data: {
        id_pesanan: updated.id_pesanan,
        status_bayar: updated.status_bayar,
        ...(updated.latePaymentOnCancelled ? { late_payment_on_cancelled: true } : {}),
      },
    });
  });

  return router;
}
