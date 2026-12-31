import net from 'node:net';
import { Router } from 'express';
import { getClientIp, normalizeIp } from '../middleware/rateLimit.js';
import {
  addError,
  isBlank,
  isIntegerValue,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const MAX_DURATION_MINUTES = 365 * 24 * 60;

export function createAdminIpBlocksRouter(db, ipGuard, authAdmin) {
  const router = Router();

  // GET /api/admin/ip-blocks (daftar IP terblokir, daftar rawan, dan semua IP yang pernah memesan)
  router.get('/admin/ip-blocks', authAdmin, async (req, res) => {
    await ipGuard.runSweepers();
    const [blocked, orderRowsRes] = await Promise.all([
      ipGuard.listBlocked(),
      db.query(
        `SELECT
           p.id_pesanan,
           p.ip_pemesan AS ip,
           p.nama_penerima,
           p.no_kontak,
           p.tanggal,
           p.status_pesanan,
           p.total,
           COALESCE(
             ARRAY_AGG(DISTINCT pr.nama) FILTER (WHERE pr.nama IS NOT NULL),
             '{}'
           ) AS produk
         FROM pesanan p
         LEFT JOIN detail_pesanan dp ON dp.id_pesanan = p.id_pesanan
         LEFT JOIN produk pr ON pr.id_produk = dp.id_produk
         WHERE p.ip_pemesan IS NOT NULL AND p.ip_pemesan <> ''
         GROUP BY p.id_pesanan, p.ip_pemesan, p.nama_penerima, p.no_kontak, p.tanggal, p.status_pesanan, p.total
         ORDER BY p.tanggal DESC
         LIMIT 300`
      ),
    ]);
    const blockedSet = new Set(blocked.map((b) => b.ip));
    const byIp = new Map();
    for (const r of orderRowsRes.rows) {
      const produkList = Array.isArray(r.produk) ? r.produk.filter(Boolean) : [];
      let group = byIp.get(r.ip);
      if (!group) {
        group = {
          ip: r.ip,
          total_pesanan: 0,
          total_dibatalkan: 0,
          terakhir_pesan: r.tanggal,
          pesanan_terakhir: r.id_pesanan,
          nama_terakhir: r.nama_penerima,
          kontak_terakhir: r.no_kontak,
          terblokir: blockedSet.has(r.ip),
          produkSet: new Set(),
          riwayat_pesanan: [],
        };
        byIp.set(r.ip, group);
      }
      group.total_pesanan += 1;
      if (r.status_pesanan === 'DIBATALKAN') group.total_dibatalkan += 1;
      for (const namaProduk of produkList) group.produkSet.add(namaProduk);
      group.riwayat_pesanan.push({
        id_pesanan: r.id_pesanan,
        nama_penerima: r.nama_penerima,
        no_kontak: r.no_kontak,
        tanggal: r.tanggal,
        status_pesanan: r.status_pesanan,
        total: Number(r.total || 0),
        produk: produkList,
      });
    }
    const orderIps = Array.from(byIp.values()).map(({ produkSet, ...rest }) => ({
      ...rest,
      produk_dipesan: Array.from(produkSet),
    }));
    const anomalies = ipGuard.listRecentAnomalies();

    // Gabungkan anomali aktif (OTP tidak dimasukkan / rate limit / bukti palsu) dengan IP yang pernah batal/tidak memproses pesanan
    const watchlistMap = new Map();
    for (const a of anomalies) {
      watchlistMap.set(a.ip, {
        ...a,
        total_dibatalkan: 0,
        pesanan_terakhir: null,
      });
    }
    for (const o of orderIps) {
      if (o.total_dibatalkan <= 0 || o.terblokir) continue;
      const existing = watchlistMap.get(o.ip);
      if (existing) {
        existing.total_dibatalkan = o.total_dibatalkan;
        existing.pesanan_terakhir = o.pesanan_terakhir;
        if (!existing.last_phone) existing.last_phone = o.kontak_terakhir;
      } else {
        watchlistMap.set(o.ip, {
          ip: o.ip,
          count: o.total_dibatalkan,
          threshold: ipGuard.threshold,
          category: 'PESANAN_TIDAK_DIPROSES',
          categories: ['PESANAN_TIDAK_DIPROSES'],
          last_phone: o.kontak_terakhir || null,
          last_reason: `${o.total_dibatalkan} pesanan dibatalkan / tidak diproses (terakhir #${o.pesanan_terakhir})`,
          last_at: o.terakhir_pesan,
          reset_at: null,
          total_dibatalkan: o.total_dibatalkan,
          pesanan_terakhir: o.pesanan_terakhir,
        });
      }
    }
    const watchlist = Array.from(watchlistMap.values()).sort((a, b) =>
      String(b.last_at || '').localeCompare(String(a.last_at || ''))
    );

    return res.json({
      success: true,
      data: {
        blocked,
        anomalies,
        watchlist,
        order_ips: orderIps,
        threshold: ipGuard.threshold,
        your_ip: getClientIp(req),
      },
    });
  });

  // POST /api/admin/ip-blocks (blokir IP secara manual oleh admin)
  router.post('/admin/ip-blocks', authAdmin, async (req, res) => {
    const body = req.body || {};
    const rawIp = normalizeInput(body.ip);
    const cleanIp = rawIp ? normalizeIp(rawIp) : '';
    const alasan = normalizeInput(body.alasan) || 'Diblokir manual oleh admin';
    const rawDurasi = body.durasi_menit;
    const isPermanent = rawDurasi === null || rawDurasi === undefined || rawDurasi === '' || Number(rawDurasi) === 0;

    const errors = {};
    if (isBlank(rawIp) || typeof rawIp !== 'string' || !net.isIP(cleanIp)) {
      addError(errors, 'ip', 'Alamat IP tidak valid (gunakan format IPv4/IPv6, contoh: 203.0.113.10).');
    }
    if (typeof alasan !== 'string' || alasan.length > 255) {
      addError(errors, 'alasan', 'Alasan blokir maksimal 255 karakter.');
    }
    if (
      !isPermanent &&
      (!isIntegerValue(rawDurasi) ||
        Number(rawDurasi) < 1 ||
        Number(rawDurasi) > MAX_DURATION_MINUTES)
    ) {
      addError(errors, 'durasi_menit', 'Durasi blokir harus berupa bilangan bulat (menit) atau kosong untuk permanen.');
    }
    throwIfErrors(errors);

    const saved = await ipGuard.blockIp({
      ip: cleanIp,
      alasan,
      sumber: 'MANUAL',
      jumlahAnomali: 0,
      durationMinutes: isPermanent ? null : Number(rawDurasi),
      idAdmin: req.admin.id_admin,
    });

    return res.status(201).json({
      success: true,
      message: `Alamat IP ${cleanIp} berhasil diblokir.`,
      data: saved,
    });
  });

  // DELETE /api/admin/ip-blocks/:ip (buka blokir IP)
  router.delete('/admin/ip-blocks/:ip', authAdmin, async (req, res) => {
    const cleanIp = normalizeIp(req.params.ip);
    if (!net.isIP(cleanIp)) {
      return res.status(422).json({
        success: false,
        message: 'Alamat IP tidak valid.',
      });
    }

    const removed = await ipGuard.unblockIp(cleanIp);
    if (!removed) {
      return res.status(404).json({
        success: false,
        message: 'Alamat IP tidak ditemukan dalam daftar blokir.',
      });
    }

    return res.json({
      success: true,
      message: `Blokir untuk IP ${cleanIp} berhasil dibuka.`,
      data: { ip: cleanIp },
    });
  });

  return router;
}
