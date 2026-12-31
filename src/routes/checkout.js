import crypto from 'node:crypto';
import { Router } from 'express';
import {
  calculateShippingAsync,
  calculateShippingFromDistance,
  isInJabodetabek,
  resolveDrivingDistanceKm,
} from '../domain/shipping.js';
import { fromCentiKg, restoreOrderStock, toCentiKg } from '../domain/stock.js';
import {
  formatCheckoutOtpMessage,
  maskWaNumber,
  normalizeWaNumber,
  sendWhatsAppText,
} from '../domain/whatsapp.js';
import { createRateLimiter, getClientIp } from '../middleware/rateLimit.js';
import {
  HttpError,
  ValidationError,
  addError,
  hashOtp,
  isBlank,
  isFiniteNumber,
  isPgInt4,
  isUuid,
  normalizeInput,
  throwIfErrors,
  verifyOtpHash,
} from '../validate.js';

const RECEIVE_METHODS = new Set(['DIANTAR', 'AMBIL_SENDIRI']);
const PAY_METHODS = new Set(['QRIS']);
const KODE_POS_RE = /^\d{5}$/;
const ID_WA_RE = /^628\d{8,12}$/;
const OTP_RE = /^\d{6}$/;
const CHECKOUT_OTP_TTL_MS = 5 * 60 * 1000;
const OTP_ABANDON_WINDOW_MS = 24 * 60 * 60 * 1000;
const OTP_MAX_UNVERIFIED_PER_DAY = 2;
const OTP_MAX_ATTEMPTS = 5;
const MAX_UNPAID_ORDERS_PER_PHONE = 2;
const MAX_DIRECT_ITEMS = 50;
const MAX_QTY_CENTI = 1_000_000; // 10.000 kg
const MAX_SHIPPING_WEIGHT_KG = 100_000;
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomCode(len) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += ALNUM[bytes[i] % ALNUM.length];
  }
  return out;
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function formatYmdInTz(date, timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(date)
    .replace(/-/g, '');
}

export function createCheckoutRouter(db, options = {}, optionalCustomer) {
  const {
    timezone,
    paymentExpireMinutes,
    shipping,
    mapboxToken,
    midtransServerKey,
    midtransApiUrl,
    ipGuard = null,
  } = options;
  const otpTtlMs = options.checkoutOtpTtlMs ?? CHECKOUT_OTP_TTL_MS;
  const otpCooldownMs = options.otpCooldownMs ?? otpTtlMs;
  const router = Router();
  const midtransEnabled = Boolean(midtransServerKey && midtransApiUrl);
  const checkoutLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 8,
    onLimit: (req) => ipGuard?.recordAnomaly(req, 'Rate limit checkout terlampaui'),
  });
  const otpLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    onLimit: (req) =>
      ipGuard?.recordAnomaly(req, 'Rate limit OTP checkout terlampaui', {
        category: 'OTP_TIDAK_DIVERIFIKASI',
      }),
  });
  const orderLookupLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 30,
    onLimit: (req) =>
      ipGuard?.recordAnomaly(req, 'Rate limit pelacakan pesanan terlampaui'),
  });
  const ongkirLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 30,
    onLimit: (req) =>
      ipGuard?.recordAnomaly(req, 'Rate limit hitung ongkir terlampaui'),
  });
  const withOptCustomer = optionalCustomer || ((_req, _res, next) => next());

  // shortcut: in-memory OTP checkout & 24h unverified tracker per process, upgrade to Redis if running >1 container
  const pendingOtps = new Map();
  const lastSentByPhone = new Map();
  const unverifiedByPhone = new Map();

  async function sweepExpiredOtps() {
    const now = Date.now();
    for (const [wa, entry] of pendingOtps.entries()) {
      if (entry.expiresAt <= now && !entry.inFlight) {
        pendingOtps.delete(wa);
        await ipGuard?.recordAnomaly(
          entry.ip,
          'OTP checkout tidak dimasukkan hingga kedaluwarsa',
          { phone: entry.phone, category: 'OTP_TIDAK_DIVERIFIKASI' }
        );
      }
    }
    if (lastSentByPhone.size > 500) {
      for (const [k, sentAt] of lastSentByPhone.entries()) {
        if (sentAt + otpCooldownMs <= now) lastSentByPhone.delete(k);
      }
    }
    if (unverifiedByPhone.size > 500) {
      for (const [k, entry] of unverifiedByPhone.entries()) {
        if (entry.resetAt <= now) unverifiedByPhone.delete(k);
      }
    }
  }

  ipGuard?.registerSweeper(sweepExpiredOtps);

  async function countUnpaidOrdersForPhone(normalizedWa, queryable = db) {
    const phoneCandidates = normalizedWa.startsWith('62')
      ? [normalizedWa, `0${normalizedWa.slice(2)}`, normalizedWa.slice(2)]
      : [normalizedWa];
    const unpaidRes = await queryable.query(
      `SELECT COUNT(DISTINCT p.id_pesanan)::int AS total
       FROM pesanan p
       JOIN pembayaran pay ON pay.id_pesanan = p.id_pesanan
       WHERE p.status_pesanan = 'BARU'
         AND pay.status_bayar = 'BELUM_DIBAYAR'
         AND REGEXP_REPLACE(p.no_kontak, '[^0-9]', '', 'g') = ANY($1::text[])`,
      [phoneCandidates]
    );
    return Number(unpaidRes.rows[0]?.total || 0);
  }

  // POST /api/checkout/otp (kirim OTP 6 digit WA sebelum checkout tanpa login; cooldown 5m, maks 2x/24j tanpa verifikasi)
  router.post('/checkout/otp', otpLimiter, async (req, res) => {
    await sweepExpiredOtps();
    const body = req.body || {};
    const namaPenerima = normalizeInput(body.nama_penerima ?? body.nama);
    const noKontak = normalizeInput(body.no_kontak ?? body.no_whatsapp);
    const normalizedWa = normalizeWaNumber(noKontak);

    const errors = {};
    if (
      isBlank(namaPenerima) ||
      typeof namaPenerima !== 'string' ||
      namaPenerima.length > 100
    ) {
      addError(errors, 'nama_penerima', 'Nama penerima wajib diisi (maks 100 karakter).');
    }
    if (
      isBlank(noKontak) ||
      typeof noKontak !== 'string' ||
      noKontak.length > 20 ||
      !ID_WA_RE.test(normalizedWa)
    ) {
      addError(
        errors,
        'no_kontak',
        'Nomor WhatsApp Indonesia tidak valid (contoh: 081234567890).'
      );
    }
    throwIfErrors(errors);

    const formattedPhone = `+${normalizedWa}`;
    if ((await countUnpaidOrdersForPhone(normalizedWa)) >= MAX_UNPAID_ORDERS_PER_PHONE) {
      await ipGuard?.recordAnomaly(
        req,
        'Batas pesanan belum dibayar per nomor WA terlampaui',
        { phone: formattedPhone, category: 'PESANAN_TIDAK_DIPROSES' }
      );
      return res.status(429).json({
        success: false,
        message:
          'Nomor WhatsApp ini masih memiliki 2 pesanan yang belum dibayar. Selesaikan atau batalkan pesanan sebelumnya terlebih dahulu.',
      });
    }

    const now = Date.now();
    const prevUnverified = unverifiedByPhone.get(normalizedWa);
    const activeUnverified =
      prevUnverified && prevUnverified.resetAt > now ? prevUnverified : null;
    if (activeUnverified && activeUnverified.count >= OTP_MAX_UNVERIFIED_PER_DAY) {
      const retryAfter = Math.max(1, Math.ceil((activeUnverified.resetAt - now) / 1000));
      await ipGuard?.recordAnomaly(
        req,
        'Terlalu sering minta OTP checkout tanpa verifikasi',
        { phone: formattedPhone, category: 'OTP_TIDAK_DIVERIFIKASI' }
      );
      return res.status(429).json({
        success: false,
        message:
          'Nomor WhatsApp ini sudah terlalu sering meminta OTP tanpa menyelesaikan pesanan. Coba lagi dalam 24 jam.',
        data: { retry_after_seconds: retryAfter, otp_active: false },
      });
    }

    const lastSent = lastSentByPhone.get(normalizedWa);
    if (lastSent && now - lastSent < otpCooldownMs) {
      const retryAfter = Math.max(1, Math.ceil((otpCooldownMs - (now - lastSent)) / 1000));
      const mins = Math.floor(retryAfter / 60);
      const secs = retryAfter % 60;
      const tunggu = mins > 0 ? `${mins} menit ${secs} detik` : `${secs} detik`;
      return res.status(429).json({
        success: false,
        message: `Kode OTP sebelumnya masih berlaku. Cek WhatsApp Anda atau tunggu ${tunggu} untuk minta kode baru.`,
        data: { retry_after_seconds: retryAfter, otp_active: true },
      });
    }

    const prevPending = pendingOtps.get(normalizedWa);
    if (prevPending?.inFlight) {
      return res.status(409).json({
        success: false,
        message: 'Pesanan Anda sedang diproses. Mohon tunggu sebentar.',
      });
    }
    const otp = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const clientIp = getClientIp(req);

    pendingOtps.set(normalizedWa, {
      salt,
      hash: hashOtp(salt, otp),
      ip: clientIp,
      phone: formattedPhone,
      expiresAt: now + otpTtlMs,
      attempts: 0,
      inFlight: false,
    });
    lastSentByPhone.set(normalizedWa, now);
    unverifiedByPhone.set(
      normalizedWa,
      activeUnverified
        ? { count: activeUnverified.count + 1, resetAt: activeUnverified.resetAt }
        : { count: 1, resetAt: now + OTP_ABANDON_WINDOW_MS }
    );

    const ttlMinutes = Math.max(1, Math.round(otpTtlMs / 60_000));
    const sent = await sendWhatsAppText(
      options,
      normalizedWa,
      formatCheckoutOtpMessage({ nama: namaPenerima, otp, ttlMinutes }),
      { initiateSession: false }
    );
    if (!sent) {
      if (prevPending) pendingOtps.set(normalizedWa, prevPending);
      else pendingOtps.delete(normalizedWa);
      if (lastSent) lastSentByPhone.set(normalizedWa, lastSent);
      else lastSentByPhone.delete(normalizedWa);
      if (activeUnverified) unverifiedByPhone.set(normalizedWa, activeUnverified);
      else unverifiedByPhone.delete(normalizedWa);
      return res.status(503).json({
        success: false,
        message:
          'Gagal mengirim kode OTP ke WhatsApp. Pastikan nomor WhatsApp aktif lalu coba lagi.',
      });
    }

    return res.json({
      success: true,
      message: 'Kode OTP 6 digit telah dikirim ke WhatsApp Anda.',
      data: {
        no_kontak: formattedPhone,
        expires_in_seconds: Math.max(1, Math.round(otpTtlMs / 1000)),
        resend_after_seconds: Math.max(0, Math.round(otpCooldownMs / 1000)),
      },
    });
  });

  // POST /api/ongkir/hitung (Mapbox Directions API bila token ada, fallback Haversine)
  router.post('/ongkir/hitung', ongkirLimiter, async (req, res) => {
    const body = req.body || {};
    const rawMetode = normalizeInput(body.metode_terima);
    const metodeTerima =
      rawMetode === 'diantar'
        ? 'DIANTAR'
        : rawMetode === 'ambil'
          ? 'AMBIL_SENDIRI'
          : rawMetode;
    const beratKg = normalizeInput(body.berat_kg);
    const lat = normalizeInput(body.lat ?? body.latitude);
    const lng = normalizeInput(body.lng ?? body.longitude);

    const errors = {};
    if (!RECEIVE_METHODS.has(metodeTerima)) {
      addError(errors, 'metode_terima', 'Metode terima harus DIANTAR atau AMBIL_SENDIRI.');
    }
    if (!isFiniteNumber(beratKg) || Number(beratKg) <= 0 || Number(beratKg) > MAX_SHIPPING_WEIGHT_KG) {
      addError(
        errors,
        'berat_kg',
        `Berat kg harus antara 0 dan ${MAX_SHIPPING_WEIGHT_KG.toLocaleString('id-ID')} kg.`
      );
    }
    if (metodeTerima === 'DIANTAR') {
      if (!isFiniteNumber(lat) || Number(lat) < -90 || Number(lat) > 90) {
        addError(errors, 'lat', 'Latitude wajib diisi (-90 s/d 90).');
      }
      if (!isFiniteNumber(lng) || Number(lng) < -180 || Number(lng) > 180) {
        addError(errors, 'lng', 'Longitude wajib diisi (-180 s/d 180).');
      }
    }
    throwIfErrors(errors);

    const calc = await calculateShippingAsync(
      {
        lat: Number(lat),
        lng: Number(lng),
        beratKg: Number(beratKg),
        metodeTerima,
      },
      shipping,
      mapboxToken
    );

    if (!calc.dalam_jabodetabek) {
      return res.status(422).json({
        success: false,
        message: calc.keterangan,
        data: calc,
      });
    }

    return res.json({
      success: true,
      data: calc,
    });
  });

  // POST /api/checkout (mendukung items[] langsung ATAU X-Cart-Session + paket_harga + pelanggan login / guest OTP WA)
  router.post('/checkout', checkoutLimiter, withOptCustomer, async (req, res) => {
    await sweepExpiredOtps();
    const body = req.body || {};
    const namaPenerima = normalizeInput(body.nama_penerima);
    const noKontak = normalizeInput(body.no_kontak);
    const normalizedWa = normalizeWaNumber(noKontak);
    const otp = normalizeInput(body.otp);
    const isGuest = !req.customer;
    const metodeTerima = normalizeInput(body.metode_terima);
    const alamatLengkap = normalizeInput(body.alamat_lengkap);
    const kotaKabupaten = normalizeInput(body.kota_kabupaten);
    const kodePos = normalizeInput(body.kode_pos);
    const latitude = normalizeInput(body.latitude);
    const longitude = normalizeInput(body.longitude);
    const catatan = normalizeInput(body.catatan);
    const metode = normalizeInput(body.metode || 'QRIS');
    const directItems = Array.isArray(body.items) ? body.items : null;

    const errors = {};
    if (
      isBlank(namaPenerima) ||
      typeof namaPenerima !== 'string' ||
      namaPenerima.length > 100
    ) {
      addError(errors, 'nama_penerima', 'Nama penerima wajib diisi (maks 100 karakter).');
    }
    if (
      isBlank(noKontak) ||
      typeof noKontak !== 'string' ||
      noKontak.length > 20 ||
      !ID_WA_RE.test(normalizedWa)
    ) {
      addError(
        errors,
        'no_kontak',
        'Nomor WhatsApp Indonesia tidak valid (contoh: 081234567890).'
      );
    }
    if (!RECEIVE_METHODS.has(metodeTerima)) {
      addError(errors, 'metode_terima', 'Metode terima harus DIANTAR atau AMBIL_SENDIRI.');
    }

    const isDelivery = metodeTerima === 'DIANTAR';
    if (isDelivery && (isBlank(alamatLengkap) || typeof alamatLengkap !== 'string')) {
      addError(errors, 'alamat_lengkap', 'Alamat lengkap wajib diisi jika diantar.');
    }
    if (
      isDelivery &&
      (isBlank(kotaKabupaten) ||
        typeof kotaKabupaten !== 'string' ||
        kotaKabupaten.length > 100)
    ) {
      addError(errors, 'kota_kabupaten', 'Kota/kabupaten wajib diisi jika diantar.');
    }
    if (
      isDelivery &&
      (isBlank(kodePos) || typeof kodePos !== 'string' || !KODE_POS_RE.test(kodePos))
    ) {
      addError(errors, 'kode_pos', 'Kode pos wajib terdiri dari 5 digit angka.');
    }
    if (
      isDelivery &&
      (!isFiniteNumber(latitude) || Number(latitude) < -90 || Number(latitude) > 90)
    ) {
      addError(errors, 'latitude', 'Latitude wajib diisi (-90 s/d 90) jika diantar.');
    }
    if (
      isDelivery &&
      (!isFiniteNumber(longitude) ||
        Number(longitude) < -180 ||
        Number(longitude) > 180)
    ) {
      addError(errors, 'longitude', 'Longitude wajib diisi (-180 s/d 180) jika diantar.');
    }
    if (!isBlank(catatan) && (typeof catatan !== 'string' || catatan.length > 255)) {
      addError(errors, 'catatan', 'Catatan maksimal 255 karakter.');
    }
    if (!PAY_METHODS.has(metode)) {
      addError(errors, 'metode', 'Metode pembayaran hanya mendukung QRIS.');
    }
    if (isGuest && (typeof otp !== 'string' || !OTP_RE.test(otp))) {
      addError(
        errors,
        'otp',
        'Kode OTP 6 digit wajib diisi untuk verifikasi nomor WhatsApp.'
      );
    }

    if (directItems) {
      if (directItems.length === 0) {
        addError(errors, 'items', 'Item pesanan tidak boleh kosong.');
      } else if (directItems.length > MAX_DIRECT_ITEMS) {
        addError(errors, 'items', `Maksimal ${MAX_DIRECT_ITEMS} item dalam satu pesanan.`);
      }
      for (const it of directItems) {
        if (isBlank(it?.id_produk) && isBlank(it?.slug)) {
          addError(errors, 'items', 'Setiap item wajib memiliki id_produk atau slug.');
          break;
        }
        if (!isBlank(it?.id_produk) && !isPgInt4(it.id_produk)) {
          addError(errors, 'items', 'ID produk harus bilangan bulat valid.');
          break;
        }
        const centi = isFiniteNumber(it?.jumlah_kg) ? toCentiKg(it.jumlah_kg) : -1;
        if (centi < 100 || centi > MAX_QTY_CENTI || centi % 50 !== 0) {
          addError(
            errors,
            'items',
            'Jumlah kg setiap item harus antara 1 dan 10.000 kg (kelipatan 0,5 kg).'
          );
          break;
        }
        if (!isBlank(it?.id_paket) && !isPgInt4(it.id_paket)) {
          addError(errors, 'items', 'ID paket harus bilangan bulat valid.');
          break;
        }
      }
    }
    throwIfErrors(errors);

    const sessionId = req.header('X-Cart-Session');
    if (!directItems && (!sessionId || !isUuid(sessionId))) {
      return res.status(422).json({
        success: false,
        message: 'ID sesi keranjang tidak valid.',
      });
    }

    let lockedOtp = null;
    if (isGuest) {
      const pending = pendingOtps.get(normalizedWa);
      if (!pending || (!pending.inFlight && pending.expiresAt <= Date.now())) {
        if (pending) {
          pendingOtps.delete(normalizedWa);
          await ipGuard?.recordAnomaly(
            pending.ip,
            'OTP checkout tidak dimasukkan hingga kedaluwarsa',
            { phone: pending.phone, category: 'OTP_TIDAK_DIVERIFIKASI' }
          );
        }
        return res.status(422).json({
          success: false,
          message:
            'Kode OTP tidak ditemukan atau sudah kedaluwarsa. Klik Kirim Kode OTP terlebih dahulu.',
        });
      }
      if (pending.inFlight) {
        return res.status(409).json({
          success: false,
          message: 'Pesanan Anda sedang diproses. Mohon tunggu sebentar.',
        });
      }
      if (!verifyOtpHash(pending.hash, pending.salt, otp)) {
        pending.attempts += 1;
        if (pending.attempts >= OTP_MAX_ATTEMPTS) {
          pendingOtps.delete(normalizedWa);
          await ipGuard?.recordAnomaly(
            req,
            '5x salah memasukkan kode OTP checkout',
            { phone: `+${normalizedWa}`, category: 'OTP_TIDAK_DIVERIFIKASI' }
          );
          return res.status(422).json({
            success: false,
            message: 'Terlalu banyak percobaan OTP salah. Silakan minta kode OTP baru.',
          });
        }
        return res.status(422).json({
          success: false,
          message: 'Kode OTP salah. Periksa kembali pesan WhatsApp Anda.',
        });
      }
      // Kunci sinkron sebelum await apa pun agar 2 request paralel tidak memakai OTP yang sama
      pending.inFlight = true;
      lockedOtp = pending;
    }

    const customerId = req.customer?.id_pelanggan ?? null;
    const rawClientIp = getClientIp(req);
    const clientIp = rawClientIp && rawClientIp !== 'unknown' ? rawClientIp : null;

    let checkoutSucceeded = false;
    try {
      // Hitung jarak Mapbox di luar transaksi agar kunci FOR UPDATE stok tidak tertahan oleh network I/O
      let precomputedDistance = null;
      if (isDelivery) {
        if (!isInJabodetabek({ lat: Number(latitude), lng: Number(longitude) }, shipping)) {
          return res.status(422).json({
            success: false,
            message: 'Pengiriman hanya tersedia di wilayah Jabodetabek.',
          });
        }
        let preBeratKg = 0;
        if (directItems) {
          preBeratKg = directItems.reduce(
            (sum, it) => sum + Number(it.jumlah_kg || 0),
            0
          );
        } else if (mapboxToken) {
          const wRes = await db.query(
            `SELECT COALESCE(SUM(ik.jumlah_kg), 0) AS total_kg
             FROM item_keranjang ik
             JOIN keranjang k ON k.id_keranjang = ik.id_keranjang
             WHERE k.session_id = $1`,
            [sessionId]
          );
          preBeratKg = Number(wRes.rows[0]?.total_kg || 0);
        }
        precomputedDistance = await resolveDrivingDistanceKm(
          {
            farmLat: shipping.farmLat,
            farmLng: shipping.farmLng,
            lat: Number(latitude),
            lng: Number(longitude),
            hindariTol: preBeratKg > 0 && preBeratKg <= shipping.batasMotorKg,
          },
          mapboxToken
        );
      }

      const result = await db.withTransaction(async (client) => {
        if (
          (await countUnpaidOrdersForPhone(normalizedWa, client)) >=
          MAX_UNPAID_ORDERS_PER_PHONE
        ) {
          throw new HttpError(429, {
            success: false,
            message:
              'Nomor WhatsApp ini masih memiliki 2 pesanan yang belum dibayar. Selesaikan atau batalkan pesanan sebelumnya terlebih dahulu.',
            _unpaidLimitExceeded: true,
          });
        }

        let cart = null;
        let rawItems = [];

        if (directItems) {
          const numericIds = [];
          const slugs = [];
          for (const it of directItems) {
            if (!isBlank(it.id_produk) && isPgInt4(it.id_produk)) {
              numericIds.push(Number(it.id_produk));
            } else if (!isBlank(it.slug)) {
              slugs.push(String(it.slug));
            }
          }

          const lookupRes = await client.query(
            `SELECT id_produk, slug, id_produk_sumber
             FROM produk
             WHERE id_produk = ANY($1::int[]) OR slug = ANY($2::varchar[])`,
            [numericIds, slugs]
          );
          const byId = new Map(lookupRes.rows.map((r) => [Number(r.id_produk), r]));
          const bySlug = new Map(lookupRes.rows.map((r) => [r.slug, r]));

          for (const it of directItems) {
            const found = !isBlank(it.id_produk)
              ? byId.get(Number(it.id_produk))
              : bySlug.get(String(it.slug));
            if (!found) {
              throw new ValidationError({
                product: ['Ada produk yang tidak ditemukan.'],
              });
            }
            rawItems.push({
              id_produk: Number(found.id_produk),
              id_produk_sumber: found.id_produk_sumber,
              id_paket: !isBlank(it.id_paket) ? Number(it.id_paket) : null,
              jumlah_kg: Number(it.jumlah_kg),
            });
          }
        } else {
          const cartRes = await client.query(
            `SELECT * FROM keranjang
             WHERE session_id = $1
             FOR UPDATE`,
            [sessionId]
          );
          cart = cartRes.rows[0];
          if (!cart) {
            throw new ValidationError({
              cart: ['Keranjang belanja tidak ditemukan.'],
            });
          }

          const itemsRes = await client.query(
            `SELECT ik.id_item, ik.id_produk, ik.id_paket, ik.jumlah_kg, p.id_produk_sumber
             FROM item_keranjang ik
             JOIN produk p ON p.id_produk = ik.id_produk
             WHERE ik.id_keranjang = $1`,
            [cart.id_keranjang]
          );
          rawItems = itemsRes.rows;
          if (rawItems.length === 0) {
            throw new ValidationError({
              cart: ['Keranjang belanja masih kosong.'],
            });
          }
        }

        const idSet = new Set();
        const paketIds = new Set();
        for (const item of rawItems) {
          if (item.id_produk) idSet.add(Number(item.id_produk));
          if (item.id_produk_sumber) idSet.add(Number(item.id_produk_sumber));
          if (item.id_paket) paketIds.add(Number(item.id_paket));
        }
        const productIds = Array.from(idSet).sort((a, b) => a - b);

        const lockedRes = await client.query(
          `SELECT * FROM produk
           WHERE id_produk = ANY($1::int[])
           ORDER BY id_produk ASC
           FOR UPDATE`,
          [productIds]
        );
        const products = new Map(
          lockedRes.rows.map((p) => [Number(p.id_produk), p])
        );

        const paketMap = new Map();
        if (paketIds.size > 0) {
          const pkgRes = await client.query(
            `SELECT id_paket, id_produk, jenis, berat_kg, harga_paket
             FROM paket_harga
             WHERE id_paket = ANY($1::int[])`,
            [Array.from(paketIds)]
          );
          for (const pkg of pkgRes.rows) {
            paketMap.set(Number(pkg.id_paket), pkg);
          }
        }

        const combinedCenti = new Map();
        const lineDetails = [];
        let subtotal = 0;
        let totalCentiKg = 0;
        let isPreorder = false;

        for (const item of rawItems) {
          const product = products.get(Number(item.id_produk));
          if (!product || product.status !== 'AKTIF') {
            throw new ValidationError({
              product: ['Ada produk yang sudah tidak tersedia.'],
            });
          }

          let sourceProductId;
          if (product.varian === 'SEGAR') {
            sourceProductId = Number(product.id_produk);
          } else if (product.varian === 'MARINASI') {
            sourceProductId = Number(product.id_produk_sumber);
            isPreorder = true;
          } else {
            throw new ValidationError({
              product: ['Varian produk tidak valid.'],
            });
          }

          const sourceProduct = products.get(sourceProductId);
          if (
            !sourceProduct ||
            sourceProduct.varian !== 'SEGAR' ||
            sourceProduct.status !== 'AKTIF' ||
            toCentiKg(sourceProduct.stok_kg) <= 0
          ) {
            throw new ValidationError({
              stock: [`Stok produk sumber ${product.nama} tidak tersedia.`],
            });
          }

          const itemCenti = toCentiKg(item.jumlah_kg);
          if (itemCenti < 100 || itemCenti > MAX_QTY_CENTI || itemCenti % 50 !== 0) {
            throw new ValidationError({
              items: ['Jumlah kg setiap item harus antara 1 dan 10.000 kg (kelipatan 0,5 kg).'],
            });
          }
          totalCentiKg += itemCenti;
          combinedCenti.set(
            sourceProductId,
            (combinedCenti.get(sourceProductId) || 0) + itemCenti
          );

          let hargaSatuan = Number(product.harga_per_kg);
          const jumlah = fromCentiKg(itemCenti);
          let lineSubtotal = round2(hargaSatuan * jumlah);
          let idPaketFinal = null;

          if (item.id_paket != null) {
            const pkg = paketMap.get(Number(item.id_paket));
            if (!pkg || Number(pkg.id_produk) !== Number(product.id_produk)) {
              throw new ValidationError({
                id_paket: [`Paket harga tidak valid untuk ${product.nama}.`],
              });
            }
            const pkgCenti = toCentiKg(pkg.berat_kg);
            if (itemCenti < pkgCenti) {
              throw new ValidationError({
                id_paket: [
                  `Jumlah minimal untuk paket ${product.nama} adalah ${Number(pkg.berat_kg)} kg.`,
                ],
              });
            }
            hargaSatuan = round2(Number(pkg.harga_paket) / Number(pkg.berat_kg));
            lineSubtotal = round2((Number(pkg.harga_paket) * itemCenti) / pkgCenti);
            idPaketFinal = Number(pkg.id_paket);
          }

          subtotal = round2(subtotal + lineSubtotal);
          lineDetails.push({
            id_produk: product.id_produk,
            id_paket: idPaketFinal,
            jumlah_kg: jumlah,
            harga_satuan: hargaSatuan,
            subtotal: lineSubtotal,
          });
        }

        for (const [sourceId, reqCenti] of combinedCenti.entries()) {
          const sourceProduct = products.get(sourceId);
          if (reqCenti > toCentiKg(sourceProduct.stok_kg)) {
            throw new ValidationError({
              stock: [
                `Jumlah gabungan produk melebihi stok ${sourceProduct.nama}. ` +
                  `Stok tersedia: ${sourceProduct.stok_kg} kg.`,
              ],
            });
          }
        }

        const shippingCalc = isDelivery
          ? calculateShippingFromDistance(
              {
                jarakKm: precomputedDistance.jarakKm,
                beratKg: fromCentiKg(totalCentiKg),
                metodeTerima,
                sumberJarak: precomputedDistance.sumberJarak,
              },
              shipping
            )
          : calculateShippingFromDistance(
              { jarakKm: 0, beratKg: fromCentiKg(totalCentiKg), metodeTerima },
              shipping
            );

        const biayaOngkir = shippingCalc.ongkir;
        const jarakKm = isDelivery ? shippingCalc.jarak_km : null;
        const total = round2(subtotal + biayaOngkir);

        const now = new Date();
        const ymd = formatYmdInTz(now, timezone);

        let orderId;
        while (true) {
          orderId = `RF-${ymd}-${randomCode(6)}`;
          const exists = await client.query(
            'SELECT 1 FROM pesanan WHERE id_pesanan = $1 LIMIT 1',
            [orderId]
          );
          if (exists.rows.length === 0) break;
        }

        const orderRes = await client.query(
          `INSERT INTO pesanan
             (id_pesanan, id_pelanggan, tanggal, nama_penerima, no_kontak,
              catatan, metode_terima, jarak_km, biaya_ongkir, total,
              status_pesanan, is_preorder, estimasi_siap, ip_pemesan)
           VALUES ($1, $2, NOW(), $3, $4, $5, $6, $7, $8, $9, 'BARU', $10, NULL, $11)
           RETURNING *`,
          [
            orderId,
            customerId,
            namaPenerima,
            noKontak,
            catatan ?? null,
            metodeTerima,
            jarakKm,
            biayaOngkir,
            total,
            isPreorder,
            clientIp,
          ]
        );
        const order = orderRes.rows[0];

        if (isDelivery) {
          await client.query(
            `INSERT INTO alamat_pengiriman
               (id_pesanan, alamat_lengkap, kota_kabupaten, kode_pos,
                latitude, longitude)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              order.id_pesanan,
              alamatLengkap,
              kotaKabupaten,
              kodePos,
              Number(latitude),
              Number(longitude),
            ]
          );
        }

        for (const d of lineDetails) {
          await client.query(
            `INSERT INTO detail_pesanan
               (id_pesanan, id_produk, id_paket, jumlah_kg, harga_satuan, subtotal)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              order.id_pesanan,
              d.id_produk,
              d.id_paket,
              d.jumlah_kg,
              d.harga_satuan,
              d.subtotal,
            ]
          );
        }

        for (const [sourceId, usedCenti] of combinedCenti.entries()) {
          const sourceProduct = products.get(sourceId);
          const nextStock = fromCentiKg(toCentiKg(sourceProduct.stok_kg) - usedCenti);
          await client.query(
            `UPDATE produk
             SET stok_kg = $1, diperbarui_pada = NOW()
             WHERE id_produk = $2`,
            [nextStock, sourceId]
          );
        }

        const expiresAt = new Date(
          Date.now() + paymentExpireMinutes * 60 * 1000
        ).toISOString();

        await client.query(
          `INSERT INTO pembayaran
             (id_pesanan, metode, jumlah, status_bayar, qris_url,
              kedaluwarsa_pada, waktu_bayar, bukti_ref)
           VALUES ($1, $2, $3, 'BELUM_DIBAYAR', NULL, $4, NULL, NULL)`,
          [order.id_pesanan, metode, total, expiresAt]
        );

        await client.query(
          `INSERT INTO riwayat_status_pesanan
             (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
           VALUES ($1, NULL, 'BARU', NULL, NOW(), 'Pesanan berhasil dibuat.')`,
          [order.id_pesanan]
        );

        if (cart) {
          await client.query('DELETE FROM keranjang WHERE id_keranjang = $1', [
            cart.id_keranjang,
          ]);
        }

        return {
          order,
          subtotal,
          biayaOngkir,
          jarakKm,
          total,
          isPreorder,
          paymentMethod: metode,
          kedaluwarsaPada: expiresAt,
        };
      });

      checkoutSucceeded = true;
      if (isGuest) {
        pendingOtps.delete(normalizedWa);
        lastSentByPhone.delete(normalizedWa);
        unverifiedByPhone.delete(normalizedWa);
      }

      return res.status(201).json({
        success: true,
        message: 'Pesanan berhasil dibuat.',
        data: {
          id_pesanan: result.order.id_pesanan,
          id_pelanggan: result.order.id_pelanggan ?? null,
          tanggal: result.order.tanggal,
          status_pesanan: result.order.status_pesanan,
          is_preorder: result.isPreorder,
          estimasi_siap: result.order.estimasi_siap,
          subtotal: result.subtotal,
          jarak_km: result.jarakKm,
          biaya_ongkir: result.biayaOngkir,
          total: result.total,
          metode: result.paymentMethod,
          status_bayar: 'BELUM_DIBAYAR',
          kedaluwarsa_pada: result.kedaluwarsaPada,
        },
      });
    } catch (err) {
      if (err instanceof HttpError && err.payload?._unpaidLimitExceeded) {
        await ipGuard?.recordAnomaly(
          req,
          'Batas pesanan belum dibayar per nomor WA terlampaui',
          { phone: `+${normalizedWa}`, category: 'PESANAN_TIDAK_DIPROSES' }
        );
        const { _unpaidLimitExceeded: _flag, ...publicPayload } = err.payload;
        return res.status(429).json(publicPayload);
      }
      throw err;
    } finally {
      if (lockedOtp && !checkoutSucceeded) {
        lockedOtp.inFlight = false;
      }
    }
  });

  // POST /api/orders/:id_pesanan/cancel (pembatalan pesanan belum dibayar dengan verifikasi pemilik)
  router.post('/orders/:id_pesanan/cancel', withOptCustomer, async (req, res) => {
    const id = String(req.params.id_pesanan || '').trim().toUpperCase();
    const alasan =
      normalizeInput(req.body?.catatan) || 'Dibatalkan oleh pelanggan sebelum pembayaran.';
    const contactHeader = normalizeWaNumber(req.header('x-order-contact') || '');

    const outcome = await db.withTransaction(async (client) => {
      const orderRes = await client.query(
        'SELECT * FROM pesanan WHERE id_pesanan = $1 FOR UPDATE',
        [id]
      );
      const order = orderRes.rows[0];
      if (!order) return { code: 404, message: 'Pesanan tidak ditemukan.' };

      const orderDigits = normalizeWaNumber(order.no_kontak);
      const isCustomerOwner = Boolean(
        req.customer &&
          order.id_pelanggan &&
          Number(req.customer.id_pelanggan) === Number(order.id_pelanggan)
      );
      const isContactOwner = Boolean(contactHeader && contactHeader === orderDigits);
      if (!isCustomerOwner && !isContactOwner) {
        return {
          code: 403,
          anomaly: true,
          message: 'Verifikasi nomor WhatsApp pemesan diperlukan untuk membatalkan pesanan ini.',
        };
      }

      if (order.status_pesanan === 'DIBATALKAN') {
        return { code: 200, alreadyCancelled: true, id_pesanan: id };
      }
      if (order.status_pesanan !== 'BARU') {
        return {
          code: 422,
          message: 'Pesanan yang sudah diproses tidak dapat dibatalkan di sini.',
        };
      }

      const paysRes = await client.query(
        `SELECT status_bayar, bukti_ref FROM pembayaran
         WHERE id_pesanan = $1`,
        [id]
      );
      if (paysRes.rows.some((p) => p.status_bayar === 'TERBAYAR')) {
        return {
          code: 422,
          message: 'Pesanan yang sudah dibayar tidak dapat dibatalkan pelanggan.',
        };
      }
      if (
        paysRes.rows.some(
          (p) =>
            p.status_bayar === 'BELUM_DIBAYAR' &&
            typeof p.bukti_ref === 'string' &&
            p.bukti_ref.startsWith('/api/admin/uploads/bukti/')
        )
      ) {
        return {
          code: 409,
          message:
            'Bukti pembayaran sudah diunggah dan sedang diverifikasi admin sehingga pesanan tidak dapat dibatalkan di sini.',
        };
      }

      await restoreOrderStock(client, [id]);
      await client.query(
        `UPDATE pembayaran
         SET status_bayar = 'GAGAL', diperbarui_pada = NOW()
         WHERE id_pesanan = $1 AND status_bayar = 'BELUM_DIBAYAR'`,
        [id]
      );
      await client.query(
        `UPDATE pesanan
         SET status_pesanan = 'DIBATALKAN', diperbarui_pada = NOW()
         WHERE id_pesanan = $1`,
        [id]
      );
      await client.query(
        `INSERT INTO riwayat_status_pesanan
           (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
         VALUES ($1, 'BARU', 'DIBATALKAN', NULL, NOW(), $2)`,
        [id, alasan.slice(0, 255)]
      );

      return {
        code: 200,
        id_pesanan: id,
        status_pesanan: 'DIBATALKAN',
        noKontak: order.no_kontak,
        ipPemesan: order.ip_pemesan || null,
      };
    });

    if (outcome.code !== 200) {
      if (outcome.anomaly) {
        await ipGuard?.recordAnomaly(
          req,
          'Percobaan pembatalan pesanan tanpa verifikasi pemilik'
        );
      }
      return res.status(outcome.code).json({
        success: false,
        message: outcome.message,
      });
    }

    if (!outcome.alreadyCancelled) {
      await ipGuard?.recordAnomaly(
        outcome.ipPemesan || req,
        `Pesanan #${id} dibatalkan sebelum dibayar`,
        { phone: outcome.noKontak, category: 'PESANAN_TIDAK_DIPROSES' }
      );
    }

    return res.json({
      success: true,
      message: 'Pesanan dibatalkan dan stok dikembalikan.',
      data: {
        id_pesanan: outcome.id_pesanan,
        status_pesanan: outcome.status_pesanan || 'DIBATALKAN',
        ...(outcome.alreadyCancelled ? { alreadyCancelled: true } : {}),
      },
    });
  });

  // GET /api/orders/:id_pesanan (pelacakan pesanan publik dengan rate limit & masking PII untuk non-pemilik)
  router.get('/orders/:id_pesanan', orderLookupLimiter, withOptCustomer, async (req, res) => {
    const id = String(req.params.id_pesanan || '').trim().toUpperCase();
    const orderRes = await db.query(
      'SELECT * FROM pesanan WHERE id_pesanan = $1 LIMIT 1',
      [id]
    );
    const order = orderRes.rows[0];
    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Pesanan tidak ditemukan.',
      });
    }

    const [itemsRes, addrRes, payRes, histRes] = await Promise.all([
      db.query(
        `SELECT dp.id_detail, dp.id_produk, dp.id_paket, dp.jumlah_kg,
                dp.harga_satuan, dp.subtotal, p.slug, p.nama, p.varian
         FROM detail_pesanan dp
         JOIN produk p ON p.id_produk = dp.id_produk
         WHERE dp.id_pesanan = $1
         ORDER BY dp.id_detail ASC`,
        [order.id_pesanan]
      ),
      db.query(
        'SELECT * FROM alamat_pengiriman WHERE id_pesanan = $1 LIMIT 1',
        [order.id_pesanan]
      ),
      db.query(
        `SELECT id_pembayaran, metode, jumlah, status_bayar, qris_url,
                kedaluwarsa_pada, waktu_bayar, bukti_ref
         FROM pembayaran
         WHERE id_pesanan = $1
         ORDER BY id_pembayaran DESC
         LIMIT 1`,
        [order.id_pesanan]
      ),
      db.query(
        `SELECT status_lama, status_baru, waktu_ubah, catatan
         FROM riwayat_status_pesanan
         WHERE id_pesanan = $1
         ORDER BY waktu_ubah ASC`,
        [order.id_pesanan]
      ),
    ]);

    const payment = payRes.rows[0] || null;
    const contactHeader = normalizeWaNumber(req.header('x-order-contact') || '');
    const isOwner = Boolean(
      (req.customer &&
        order.id_pelanggan &&
        Number(req.customer.id_pelanggan) === Number(order.id_pelanggan)) ||
        (contactHeader && contactHeader === normalizeWaNumber(order.no_kontak))
    );

    const { ip_pemesan: _hiddenIp, ...publicOrder } = order;
    const rawAddr = addrRes.rows[0] || null;
    let safeAddr = rawAddr;
    if (rawAddr && !isOwner) {
      const { latitude: _lat, longitude: _lng, ...restAddr } = rawAddr;
      safeAddr = restAddr;
    }

    return res.json({
      success: true,
      data: {
        ...publicOrder,
        no_kontak: isOwner ? publicOrder.no_kontak : maskWaNumber(publicOrder.no_kontak),
        status_bayar: payment?.status_bayar ?? 'BELUM_DIBAYAR',
        metode_bayar: payment?.metode ?? 'QRIS',
        waktu_bayar: payment?.waktu_bayar ?? null,
        kedaluwarsa_pada: payment?.kedaluwarsa_pada ?? null,
        qris_url: payment?.qris_url ?? null,
        mode_bayar: midtransEnabled ? 'MIDTRANS' : 'STATIC',
        bukti_terunggah: Boolean(
          typeof payment?.bukti_ref === 'string' &&
            payment.bukti_ref.startsWith('/api/admin/uploads/bukti/')
        ),
        alamat: safeAddr,
        items: itemsRes.rows,
        riwayat: histRes.rows,
      },
    });
  });

  return router;
}
