import { Router } from 'express';
import { restoreOrderStock } from '../domain/stock.js';
import { formatOrderStatusUpdateMessage, sendWhatsAppText } from '../domain/whatsapp.js';
import { addError, normalizeInput, throwIfErrors } from '../validate.js';

const ORDER_FLOW = ['BARU', 'DIPROSES', 'DIKIRIM_SIAP_DIAMBIL', 'SELESAI'];
const VALID_NEXT_STATUS = new Set([
  'DIPROSES',
  'DIKIRIM_SIAP_DIAMBIL',
  'SELESAI',
  'DIBATALKAN',
]);

async function hydrateOrders(db, orders) {
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id_pesanan);
  const [itemsRes, addrRes, payRes, histRes] = await Promise.all([
    db.query(
      `SELECT dp.id_detail, dp.id_pesanan, dp.id_produk, dp.id_paket, dp.jumlah_kg,
              dp.harga_satuan, dp.subtotal, p.slug, p.nama, p.varian
       FROM detail_pesanan dp
       JOIN produk p ON p.id_produk = dp.id_produk
       WHERE dp.id_pesanan = ANY($1::varchar[])
       ORDER BY dp.id_detail ASC`,
      [ids]
    ),
    db.query(
      `SELECT * FROM alamat_pengiriman
       WHERE id_pesanan = ANY($1::varchar[])`,
      [ids]
    ),
    db.query(
      `SELECT id_pembayaran, id_pesanan, metode, jumlah, status_bayar,
              qris_url, kedaluwarsa_pada, waktu_bayar, bukti_ref
       FROM pembayaran
       WHERE id_pesanan = ANY($1::varchar[])
       ORDER BY id_pembayaran DESC`,
      [ids]
    ),
    db.query(
      `SELECT id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan
       FROM riwayat_status_pesanan
       WHERE id_pesanan = ANY($1::varchar[])
       ORDER BY waktu_ubah ASC`,
      [ids]
    ),
  ]);

  const itemsMap = new Map();
  for (const r of itemsRes.rows) {
    if (!itemsMap.has(r.id_pesanan)) itemsMap.set(r.id_pesanan, []);
    itemsMap.get(r.id_pesanan).push({
      ...r,
      jumlah_kg: Number(r.jumlah_kg),
      harga_satuan: Number(r.harga_satuan),
      subtotal: Number(r.subtotal),
    });
  }
  const addrMap = new Map(addrRes.rows.map((r) => [r.id_pesanan, r]));
  const payMap = new Map();
  for (const r of payRes.rows) {
    if (!payMap.has(r.id_pesanan)) payMap.set(r.id_pesanan, r);
  }
  const histMap = new Map();
  for (const r of histRes.rows) {
    if (!histMap.has(r.id_pesanan)) histMap.set(r.id_pesanan, []);
    histMap.get(r.id_pesanan).push(r);
  }

  return orders.map((o) => {
    const pay = payMap.get(o.id_pesanan) || null;
    return {
      ...o,
      jarak_km: o.jarak_km != null ? Number(o.jarak_km) : null,
      biaya_ongkir: Number(o.biaya_ongkir ?? 0),
      total: Number(o.total ?? 0),
      status_bayar: pay?.status_bayar ?? 'BELUM_DIBAYAR',
      metode_bayar: pay?.metode ?? 'QRIS',
      waktu_bayar: pay?.waktu_bayar ?? null,
      kedaluwarsa_pada: pay?.kedaluwarsa_pada ?? null,
      qris_url: pay?.qris_url ?? null,
      bukti_ref: pay?.bukti_ref ?? null,
      alamat: addrMap.get(o.id_pesanan) || null,
      items: itemsMap.get(o.id_pesanan) || [],
      riwayat: histMap.get(o.id_pesanan) || [],
    };
  });
}

function datePartsInTz(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

function formatDayKey(d, timeZone) {
  const { year, month, day } = datePartsInTz(d, timeZone);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatMonthKey(d, timeZone) {
  const { year, month } = datePartsInTz(d, timeZone);
  return `${year}-${String(month).padStart(2, '0')}`;
}

export function createAdminOrdersRouter(db, authAdmin, options = {}) {
  const { timezone } = options;
  const router = Router();

  // GET /api/admin/orders
  router.get('/admin/orders', authAdmin, async (req, res) => {
    const status = normalizeInput(req.query.status);
    const statusBayar = normalizeInput(req.query.status_bayar);
    const q = normalizeInput(req.query.q);
    const rawLimit = Number(req.query.limit);
    const limit =
      Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 200;

    const whereParts = [];
    const params = [];
    if (status) {
      params.push(status);
      whereParts.push(`status_pesanan = $${params.length}`);
    }
    if (statusBayar) {
      params.push(statusBayar);
      whereParts.push(
        `COALESCE((SELECT pay.status_bayar FROM pembayaran pay WHERE pay.id_pesanan = pesanan.id_pesanan ORDER BY pay.id_pembayaran DESC LIMIT 1), 'BELUM_DIBAYAR') = $${params.length}`
      );
    }
    if (q) {
      params.push(`%${q}%`);
      whereParts.push(
        `(id_pesanan ILIKE $${params.length} OR nama_penerima ILIKE $${params.length})`
      );
    }
    params.push(limit);
    const whereSql =
      whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

    const { rows } = await db.query(
      `SELECT * FROM pesanan ${whereSql} ORDER BY tanggal DESC LIMIT $${params.length}`,
      params
    );
    const list = await hydrateOrders(db, rows);

    return res.json({ success: true, data: list });
  });

  // GET /api/admin/orders/:id
  router.get('/admin/orders/:id', authAdmin, async (req, res) => {
    const id = String(req.params.id || '').trim().toUpperCase();
    const { rows } = await db.query(
      'SELECT * FROM pesanan WHERE id_pesanan = $1 LIMIT 1',
      [id]
    );
    if (!rows[0]) {
      return res.status(404).json({
        success: false,
        message: 'Pesanan tidak ditemukan.',
      });
    }
    const [order] = await hydrateOrders(db, rows);
    return res.json({ success: true, data: order });
  });

  // PUT /api/admin/orders/:id/status (1 tahap: BARU->DIPROSES->DIKIRIM_SIAP_DIAMBIL->SELESAI atau DIBATALKAN)
  router.put('/admin/orders/:id/status', authAdmin, async (req, res) => {
    const id = String(req.params.id || '').trim().toUpperCase();
    const statusBaru = normalizeInput(req.body?.status_baru ?? req.body?.status);
    const catatan = normalizeInput(req.body?.catatan);

    const errors = {};
    if (!VALID_NEXT_STATUS.has(statusBaru)) {
      addError(
        errors,
        'status_baru',
        'Status harus DIPROSES, DIKIRIM_SIAP_DIAMBIL, SELESAI, atau DIBATALKAN.'
      );
    }
    if (catatan && (typeof catatan !== 'string' || catatan.length > 255)) {
      addError(errors, 'catatan', 'Catatan maksimal 255 karakter.');
    }
    throwIfErrors(errors);

    const outcome = await db.withTransaction(async (client) => {
      const orderRes = await client.query(
        'SELECT * FROM pesanan WHERE id_pesanan = $1 FOR UPDATE',
        [id]
      );
      const order = orderRes.rows[0];
      if (!order) return { code: 404, message: 'Pesanan tidak ditemukan.' };

      const payRes = await client.query(
        `SELECT status_bayar FROM pembayaran
         WHERE id_pesanan = $1
         ORDER BY id_pembayaran DESC
         LIMIT 1`,
        [id]
      );
      const statusBayar = payRes.rows[0]?.status_bayar ?? 'BELUM_DIBAYAR';

      if (statusBaru === 'DIBATALKAN') {
        if (!['BARU', 'DIPROSES'].includes(order.status_pesanan)) {
          return {
            code: 422,
            message: 'Pesanan yang sudah dikirim atau selesai tidak bisa dibatalkan.',
          };
        }
        await restoreOrderStock(client, [id]);
        if (statusBayar === 'TERBAYAR') {
          await client.query(
            `UPDATE pembayaran
             SET status_bayar = 'DIKEMBALIKAN', diperbarui_pada = NOW()
             WHERE id_pesanan = $1 AND status_bayar = 'TERBAYAR'`,
            [id]
          );
        } else {
          await client.query(
            `UPDATE pembayaran
             SET status_bayar = 'GAGAL', diperbarui_pada = NOW()
             WHERE id_pesanan = $1 AND status_bayar = 'BELUM_DIBAYAR'`,
            [id]
          );
        }
      } else {
        if (statusBayar !== 'TERBAYAR') {
          return {
            code: 422,
            message: 'Pesanan hanya dapat diproses setelah pembayaran TERBAYAR.',
          };
        }
        const curIdx = ORDER_FLOW.indexOf(order.status_pesanan);
        const nextIdx = ORDER_FLOW.indexOf(statusBaru);
        if (curIdx < 0 || nextIdx !== curIdx + 1) {
          return {
            code: 422,
            message: 'Urutan perubahan status tidak valid (harus satu tahap).',
          };
        }
      }

      const updated = await client.query(
        `UPDATE pesanan
         SET status_pesanan = $1, diperbarui_pada = NOW()
         WHERE id_pesanan = $2
         RETURNING *`,
        [statusBaru, id]
      );

      await client.query(
        `INSERT INTO riwayat_status_pesanan
           (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
         VALUES ($1, $2, $3, $4, NOW(), $5)`,
        [id, order.status_pesanan, statusBaru, req.admin.id_admin, catatan ?? null]
      );

      return { code: 200, order: updated.rows[0] };
    });

    if (outcome.code !== 200) {
      return res.status(outcome.code).json({
        success: false,
        message: outcome.message,
      });
    }

    const [hydrated] = await hydrateOrders(db, [outcome.order]);
    if (hydrated?.no_kontak) {
      sendWhatsAppText(
        options,
        hydrated.no_kontak,
        formatOrderStatusUpdateMessage(hydrated, statusBaru, catatan)
      ).catch(() => {});
    }

    return res.json({
      success: true,
      message: 'Status pesanan berhasil diperbarui.',
      data: hydrated,
    });
  });

  // GET /api/admin/reports?periode=harian|bulanan (hanya pesanan TERBAYAR & tidak dibatalkan)
  router.get('/admin/reports', authAdmin, async (req, res) => {
    const periode = req.query.periode === 'bulanan' ? 'bulanan' : 'harian';
    const lookbackDays = periode === 'bulanan' ? 190 : 16;
    const { rows } = await db.query(
      `SELECT * FROM pesanan
       WHERE status_pesanan <> 'DIBATALKAN'
         AND tanggal >= NOW() - ($1::int * INTERVAL '1 day')
       ORDER BY tanggal DESC`,
      [lookbackDays]
    );
    const hydrated = await hydrateOrders(db, rows);
    const paidOrders = hydrated.filter((o) => o.status_bayar === 'TERBAYAR');

    const now = new Date();
    const today = datePartsInTz(now, timezone);
    const buckets = [];

    if (periode === 'harian') {
      for (let i = 13; i >= 0; i -= 1) {
        const d = new Date(Date.UTC(today.year, today.month - 1, today.day - i, 12));
        buckets.push({
          kunci: formatDayKey(d, timezone),
          label: d.toLocaleDateString('id-ID', {
            day: 'numeric',
            month: 'short',
            timeZone: timezone,
          }),
          total: 0,
          jumlah: 0,
        });
      }
    } else {
      for (let i = 5; i >= 0; i -= 1) {
        const d = new Date(Date.UTC(today.year, today.month - 1 - i, 15, 12));
        buckets.push({
          kunci: formatMonthKey(d, timezone),
          label: d.toLocaleDateString('id-ID', {
            month: 'short',
            year: '2-digit',
            timeZone: timezone,
          }),
          total: 0,
          jumlah: 0,
        });
      }
    }

    const bucketMap = new Map(buckets.map((b) => [b.kunci, b]));
    const perProduk = new Map();

    for (const o of paidOrders) {
      const d = new Date(o.tanggal);
      const key =
        periode === 'harian'
          ? formatDayKey(d, timezone)
          : formatMonthKey(d, timezone);
      const bucket = bucketMap.get(key);
      if (!bucket) continue;
      bucket.total += Number(o.total);
      bucket.jumlah += 1;

      for (const it of o.items) {
        const cur = perProduk.get(it.nama) || { nama: it.nama, kg: 0, nilai: 0 };
        cur.kg = Math.round((cur.kg + Number(it.jumlah_kg)) * 100) / 100;
        cur.nilai += Number(it.subtotal);
        perProduk.set(it.nama, cur);
      }
    }

    const totalPendapatan = buckets.reduce((s, b) => s + b.total, 0);
    const jumlahPesanan = buckets.reduce((s, b) => s + b.jumlah, 0);

    return res.json({
      success: true,
      data: {
        periode,
        totalPendapatan,
        jumlahPesanan,
        rataRata: jumlahPesanan ? Math.round(totalPendapatan / jumlahPesanan) : 0,
        deret: buckets,
        terlaris: Array.from(perProduk.values()).sort((a, b) => b.nilai - a.nilai),
      },
    });
  });

  return router;
}
