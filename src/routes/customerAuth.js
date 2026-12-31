import crypto from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import {
  formatRegisterOtpMessage,
  formatResetPasswordOtpMessage,
  maskWaNumber,
  normalizeWaNumber,
  sendWhatsAppText,
} from '../domain/whatsapp.js';
import { createRateLimiter, getClientIp } from '../middleware/rateLimit.js';
import {
  addError,
  hashOtp,
  isBlank,
  normalizeInput,
  throwIfErrors,
  verifyOtpHash,
} from '../validate.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_WA_RE = /^628\d{8,12}$/;
const OTP_RE = /^\d{6}$/;
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_COOLDOWN_MS = OTP_TTL_MS;
const OTP_ABANDON_WINDOW_MS = 24 * 60 * 60 * 1000;
const OTP_MAX_UNVERIFIED_PER_DAY = 2;
const OTP_MAX_ATTEMPTS = 5;
const LOGIN_LOCK_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILED = 5;
const DUMMY_BCRYPT_HASH =
  '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
export const INACTIVE_CUSTOMER_DAYS = 90;

// Menghapus akun pelanggan yang tidak aktif melewati batas hari tanpa merusak data pesanan/omzet
export async function purgeInactiveCustomers(db, inactiveDays = INACTIVE_CUSTOMER_DAYS) {
  return db.withTransaction(async (client) => {
    const stale = await client.query(
      `SELECT id_pelanggan
       FROM pelanggan
       WHERE terakhir_aktif_pada <= NOW() - ($1::int * INTERVAL '1 day')
       FOR UPDATE SKIP LOCKED`,
      [inactiveDays]
    );
    if (stale.rows.length === 0) return 0;

    const ids = stale.rows.map((r) => Number(r.id_pelanggan));
    await client.query(
      'UPDATE pesanan SET id_pelanggan = NULL WHERE id_pelanggan = ANY($1::int[])',
      [ids]
    );
    await client.query(
      'UPDATE keranjang SET id_pelanggan = NULL WHERE id_pelanggan = ANY($1::int[])',
      [ids]
    );
    await client.query(
      'UPDATE percakapan SET id_pelanggan = NULL WHERE id_pelanggan = ANY($1::int[])',
      [ids]
    );
    await client.query(
      `DELETE FROM personal_access_tokens
       WHERE tokenable_type = $1 AND tokenable_id = ANY($2::int[])`,
      ['App\\Models\\Pelanggan', ids]
    );
    await client.query(
      'DELETE FROM pelanggan WHERE id_pelanggan = ANY($1::int[])',
      [ids]
    );
    return ids.length;
  });
}

function validateRegisterFields(body = {}, { requireOtp = false } = {}) {
  const nama = normalizeInput(body.nama);
  const rawEmail = normalizeInput(body.email);
  const email = typeof rawEmail === 'string' ? rawEmail.toLowerCase() : null;
  const rawWa = normalizeInput(body.no_whatsapp ?? body.noWhatsapp);
  const normalizedWa = normalizeWaNumber(rawWa);
  const password = body.password;
  const otp = normalizeInput(body.otp);

  const errors = {};
  if (isBlank(nama) || typeof nama !== 'string' || nama.length > 100) {
    addError(errors, 'nama', 'Nama lengkap wajib diisi (maks 100 karakter).');
  }
  if (
    isBlank(email) ||
    typeof email !== 'string' ||
    email.length > 100 ||
    !EMAIL_RE.test(email)
  ) {
    addError(errors, 'email', 'Email tidak valid.');
  }
  if (
    isBlank(rawWa) ||
    typeof rawWa !== 'string' ||
    rawWa.length > 20 ||
    !ID_WA_RE.test(normalizedWa)
  ) {
    addError(
      errors,
      'no_whatsapp',
      'Nomor WhatsApp Indonesia tidak valid (contoh: 081234567890).'
    );
  }
  if (typeof password !== 'string' || password.length < 8) {
    addError(errors, 'password', 'Password minimal 8 karakter.');
  } else if (password.length > 72) {
    addError(errors, 'password', 'Password maksimal 72 karakter.');
  }
  if (requireOtp && (typeof otp !== 'string' || !OTP_RE.test(otp))) {
    addError(errors, 'otp', 'Kode OTP harus 6 digit angka.');
  }
  throwIfErrors(errors);

  return {
    nama,
    email,
    noWhatsapp: `+${normalizedWa}`,
    normalizedWa,
    password,
    otp,
  };
}

async function hydrateCustomerOrders(db, orders) {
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
              qris_url, kedaluwarsa_pada, waktu_bayar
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
    itemsMap.get(r.id_pesanan).push(r);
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
    const { ip_pemesan: _hiddenIp, ...safeOrder } = o;
    return {
      ...safeOrder,
      status_bayar: pay?.status_bayar ?? 'BELUM_DIBAYAR',
      metode_bayar: pay?.metode ?? 'QRIS',
      waktu_bayar: pay?.waktu_bayar ?? null,
      kedaluwarsa_pada: pay?.kedaluwarsa_pada ?? null,
      qris_url: pay?.qris_url ?? null,
      alamat: addrMap.get(o.id_pesanan) || null,
      items: itemsMap.get(o.id_pesanan) || [],
      riwayat: histMap.get(o.id_pesanan) || [],
    };
  });
}

export function createCustomerAuthRouter(db, authCustomer, options = {}) {
  const { tokenTtlHours, ipGuard = null } = options;
  const otpCooldownMs = options.otpCooldownMs ?? OTP_COOLDOWN_MS;
  const router = Router();
  const authLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 15,
    onLimit: (req) =>
      ipGuard?.recordAnomaly(req, 'Rate limit autentikasi pelanggan terlampaui'),
  });
  const otpLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    onLimit: (req) => ipGuard?.recordAnomaly(req, 'Rate limit OTP WhatsApp terlampaui'),
  });

  // shortcut: in-memory OTP & failed-login lockout per process, upgrade to DB/Redis if running >1 container
  const pendingOtps = new Map();
  const lastSentByPhone = new Map();
  const unverifiedByPhone = new Map();
  const failedLogins = new Map();

  function pruneOtpMaps(now) {
    if (pendingOtps.size > 500) {
      for (const [k, entry] of pendingOtps.entries()) {
        if (entry.expiresAt <= now) pendingOtps.delete(k);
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

  async function issueOtp({ otpKey, normalizedWa, messageFactory }) {
    const now = Date.now();
    pruneOtpMaps(now);

    const prevUnverified = unverifiedByPhone.get(normalizedWa);
    const activeUnverified =
      prevUnverified && prevUnverified.resetAt > now ? prevUnverified : null;
    if (activeUnverified && activeUnverified.count >= OTP_MAX_UNVERIFIED_PER_DAY) {
      const retryAfter = Math.max(1, Math.ceil((activeUnverified.resetAt - now) / 1000));
      return {
        ok: false,
        status: 429,
        payload: {
          success: false,
          message:
            'Nomor WhatsApp ini sudah terlalu sering meminta OTP tanpa verifikasi. Coba lagi dalam 24 jam.',
          data: { retry_after_seconds: retryAfter, otp_active: false },
        },
      };
    }

    const lastSent = lastSentByPhone.get(normalizedWa);
    if (lastSent && now - lastSent < otpCooldownMs) {
      const retryAfter = Math.max(1, Math.ceil((otpCooldownMs - (now - lastSent)) / 1000));
      const mins = Math.floor(retryAfter / 60);
      const secs = retryAfter % 60;
      const tunggu = mins > 0 ? `${mins} menit ${secs} detik` : `${secs} detik`;
      return {
        ok: false,
        status: 429,
        payload: {
          success: false,
          message: `Kode OTP sebelumnya masih berlaku. Cek WhatsApp Anda atau tunggu ${tunggu} untuk minta kode baru.`,
          data: { retry_after_seconds: retryAfter, otp_active: true },
        },
      };
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');

    pendingOtps.set(otpKey, {
      salt,
      hash: hashOtp(salt, otp),
      expiresAt: now + OTP_TTL_MS,
      attempts: 0,
    });
    lastSentByPhone.set(normalizedWa, now);
    unverifiedByPhone.set(
      normalizedWa,
      activeUnverified
        ? { count: activeUnverified.count + 1, resetAt: activeUnverified.resetAt }
        : { count: 1, resetAt: now + OTP_ABANDON_WINDOW_MS }
    );

    const sent = await sendWhatsAppText(options, normalizedWa, messageFactory(otp), {
      initiateSession: false,
    });
    if (!sent) {
      pendingOtps.delete(otpKey);
      if (lastSent) lastSentByPhone.set(normalizedWa, lastSent);
      else lastSentByPhone.delete(normalizedWa);
      if (activeUnverified) unverifiedByPhone.set(normalizedWa, activeUnverified);
      else unverifiedByPhone.delete(normalizedWa);
      return {
        ok: false,
        status: 503,
        payload: {
          success: false,
          message:
            'Gagal mengirim kode OTP ke WhatsApp. Pastikan nomor WhatsApp aktif lalu coba lagi.',
        },
      };
    }

    return { ok: true };
  }

  function checkAndConsumeOtp(otpKey, normalizedWa, otp) {
    const entry = pendingOtps.get(otpKey);
    if (!entry || entry.expiresAt <= Date.now()) {
      pendingOtps.delete(otpKey);
      return {
        ok: false,
        message: 'Kode OTP tidak ditemukan atau sudah kedaluwarsa. Silakan kirim ulang kode OTP.',
      };
    }
    if (!verifyOtpHash(entry.hash, entry.salt, otp)) {
      entry.attempts += 1;
      if (entry.attempts >= OTP_MAX_ATTEMPTS) {
        pendingOtps.delete(otpKey);
        return {
          ok: false,
          message: 'Terlalu banyak percobaan OTP salah. Silakan minta kode OTP baru.',
        };
      }
      return {
        ok: false,
        message: 'Kode OTP salah. Periksa kembali pesan WhatsApp Anda.',
      };
    }
    pendingOtps.delete(otpKey);
    lastSentByPhone.delete(normalizedWa);
    unverifiedByPhone.delete(normalizedWa);
    return { ok: true };
  }

  // POST /api/customer/register/otp (kirim OTP 6 digit ke WA, 1x per 5 menit, maks 2x/24 jam tanpa verifikasi)
  router.post('/customer/register/otp', otpLimiter, async (req, res) => {
    const { nama, email, noWhatsapp, normalizedWa } = validateRegisterFields(req.body);

    const existing = await db.query(
      'SELECT 1 FROM pelanggan WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    if (existing.rows.length > 0) {
      return res.status(422).json({
        success: false,
        message: 'Email sudah terdaftar. Silakan masuk.',
      });
    }

    const issued = await issueOtp({
      otpKey: `reg:${email}|${normalizedWa}`,
      normalizedWa,
      messageFactory: (otp) => formatRegisterOtpMessage({ nama, otp, ttlMinutes: 5 }),
    });
    if (!issued.ok) {
      return res.status(issued.status).json(issued.payload);
    }

    return res.json({
      success: true,
      message: 'Kode OTP 6 digit telah dikirim ke WhatsApp Anda.',
      data: {
        no_whatsapp: noWhatsapp,
        expires_in_seconds: Math.round(OTP_TTL_MS / 1000),
        resend_after_seconds: Math.round(otpCooldownMs / 1000),
      },
    });
  });

  // POST /api/customer/register (verifikasi OTP WA + simpan akun pelanggan)
  router.post('/customer/register', authLimiter, async (req, res) => {
    const { nama, email, noWhatsapp, normalizedWa, password, otp } =
      validateRegisterFields(req.body, { requireOtp: true });

    const existing = await db.query(
      'SELECT 1 FROM pelanggan WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    if (existing.rows.length > 0) {
      return res.status(422).json({
        success: false,
        message: 'Email sudah terdaftar. Silakan masuk.',
      });
    }

    const otpKey = `reg:${email}|${normalizedWa}`;
    const verified = checkAndConsumeOtp(otpKey, normalizedWa, otp);
    if (!verified.ok) {
      return res.status(422).json({ success: false, message: verified.message });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    let inserted;
    try {
      inserted = await db.query(
        `INSERT INTO pelanggan (nama, email, no_whatsapp, password_hash)
         VALUES ($1, $2, $3, $4)
         RETURNING id_pelanggan, nama, email, no_whatsapp, dibuat_pada, diperbarui_pada`,
        [nama, email, noWhatsapp, passwordHash]
      );
    } catch (err) {
      if (err?.code === '23505') {
        return res.status(422).json({
          success: false,
          message: 'Email sudah terdaftar. Silakan masuk.',
        });
      }
      throw err;
    }

    return res.status(201).json({
      success: true,
      message: 'Daftar akun berhasil!',
      data: inserted.rows[0],
    });
  });

  // POST /api/customer/forgot-password/otp (kirim OTP 6 digit ke WA terdaftar berdasarkan email)
  router.post('/customer/forgot-password/otp', otpLimiter, async (req, res) => {
    const rawEmail = normalizeInput(req.body?.email);
    const email = typeof rawEmail === 'string' ? rawEmail.toLowerCase() : null;

    const errors = {};
    if (isBlank(email) || typeof email !== 'string' || !EMAIL_RE.test(email)) {
      addError(errors, 'email', 'Email tidak valid.');
    }
    throwIfErrors(errors);

    const { rows } = await db.query(
      'SELECT * FROM pelanggan WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    const customer = rows[0];
    if (!customer) {
      return res.status(404).json({
        success: false,
        message: 'Email tidak terdaftar.',
      });
    }

    const normalizedWa = normalizeWaNumber(customer.no_whatsapp);
    if (!ID_WA_RE.test(normalizedWa)) {
      return res.status(422).json({
        success: false,
        message: 'Nomor WhatsApp pada akun ini tidak valid. Hubungi admin untuk bantuan.',
      });
    }

    const issued = await issueOtp({
      otpKey: `reset:${email}|${normalizedWa}`,
      normalizedWa,
      messageFactory: (otp) =>
        formatResetPasswordOtpMessage({ nama: customer.nama, otp, ttlMinutes: 5 }),
    });
    if (!issued.ok) {
      return res.status(issued.status).json(issued.payload);
    }

    return res.json({
      success: true,
      message: 'Kode OTP reset password telah dikirim ke WhatsApp Anda.',
      data: {
        no_whatsapp_samaran: maskWaNumber(customer.no_whatsapp),
        expires_in_seconds: Math.round(OTP_TTL_MS / 1000),
        resend_after_seconds: Math.round(otpCooldownMs / 1000),
      },
    });
  });

  // POST /api/customer/forgot-password/reset (verifikasi OTP WA + simpan password baru + cabut sesi lama)
  router.post('/customer/forgot-password/reset', authLimiter, async (req, res) => {
    const body = req.body || {};
    const rawEmail = normalizeInput(body.email);
    const email = typeof rawEmail === 'string' ? rawEmail.toLowerCase() : null;
    const otp = normalizeInput(body.otp);
    const password = body.password;

    const errors = {};
    if (isBlank(email) || typeof email !== 'string' || !EMAIL_RE.test(email)) {
      addError(errors, 'email', 'Email tidak valid.');
    }
    if (typeof otp !== 'string' || !OTP_RE.test(otp)) {
      addError(errors, 'otp', 'Kode OTP harus 6 digit angka.');
    }
    if (typeof password !== 'string' || password.length < 8) {
      addError(errors, 'password', 'Password baru minimal 8 karakter.');
    } else if (password.length > 72) {
      addError(errors, 'password', 'Password baru maksimal 72 karakter.');
    }
    throwIfErrors(errors);

    const { rows } = await db.query(
      'SELECT * FROM pelanggan WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    const customer = rows[0];
    if (!customer) {
      return res.status(422).json({
        success: false,
        message: 'Kode OTP tidak ditemukan atau sudah kedaluwarsa. Silakan kirim ulang kode OTP.',
      });
    }

    const normalizedWa = normalizeWaNumber(customer.no_whatsapp);
    const verified = checkAndConsumeOtp(`reset:${email}|${normalizedWa}`, normalizedWa, otp);
    if (!verified.ok) {
      return res.status(422).json({ success: false, message: verified.message });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await db.withTransaction(async (client) => {
      await client.query(
        `UPDATE pelanggan
         SET password_hash = $1, terakhir_aktif_pada = NOW(), diperbarui_pada = NOW()
         WHERE id_pelanggan = $2`,
        [passwordHash, customer.id_pelanggan]
      );
      await client.query(
        `DELETE FROM personal_access_tokens
         WHERE tokenable_type = $1 AND tokenable_id = $2`,
        ['App\\Models\\Pelanggan', customer.id_pelanggan]
      );
    });

    return res.json({
      success: true,
      message: 'Password berhasil diperbarui. Silakan masuk dengan password baru Anda.',
    });
  });

  // POST /api/customer/login
  router.post('/customer/login', authLimiter, async (req, res) => {
    const body = req.body || {};
    const rawEmail = normalizeInput(body.email);
    const email = typeof rawEmail === 'string' ? rawEmail.toLowerCase() : null;
    const password = body.password;

    const errors = {};
    if (isBlank(email) || typeof email !== 'string') {
      addError(errors, 'email', 'Email wajib diisi.');
    }
    if (typeof password !== 'string' || password.length === 0) {
      addError(errors, 'password', 'Password wajib diisi.');
    } else if (password.length > 72) {
      addError(errors, 'password', 'Password maksimal 72 karakter.');
    }
    throwIfErrors(errors);

    const now = Date.now();
    if (failedLogins.size > 1000) {
      for (const [k, entry] of failedLogins.entries()) {
        if (entry.resetAt <= now) failedLogins.delete(k);
      }
    }
    const lockKey = `${getClientIp(req)}:${email}`;
    const lockEntry = failedLogins.get(lockKey);
    if (lockEntry && lockEntry.resetAt > now && lockEntry.count >= LOGIN_MAX_FAILED) {
      const retryAfter = Math.max(1, Math.ceil((lockEntry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        success: false,
        message:
          'Terlalu banyak percobaan login gagal. Tunggu 15 menit sebelum mencoba lagi.',
        retry_after_seconds: retryAfter,
      });
    }

    const { rows } = await db.query(
      'SELECT * FROM pelanggan WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    const customer = rows[0];

    const hashToCheck = customer
      ? String(customer.password_hash).replace(/^\$2y\$/, '$2a$')
      : DUMMY_BCRYPT_HASH;
    const matched = await bcrypt.compare(password, hashToCheck);
    const valid = Boolean(customer && matched);

    if (!valid) {
      const nextEntry =
        !lockEntry || lockEntry.resetAt <= now
          ? { count: 1, resetAt: now + LOGIN_LOCK_WINDOW_MS }
          : { count: lockEntry.count + 1, resetAt: lockEntry.resetAt };
      failedLogins.set(lockKey, nextEntry);
      return res.status(401).json({
        success: false,
        message: 'Email atau password salah.',
      });
    }

    failedLogins.delete(lockKey);

    const plain = crypto.randomBytes(20).toString('hex');
    const hashed = crypto.createHash('sha256').update(plain).digest('hex');
    const expiresAt = new Date(
      Date.now() + tokenTtlHours * 60 * 60 * 1000
    ).toISOString();

    const inserted = await db.query(
      `INSERT INTO personal_access_tokens
         (tokenable_type, tokenable_id, name, token, abilities, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        'App\\Models\\Pelanggan',
        customer.id_pelanggan,
        'customer-token',
        hashed,
        '["customer"]',
        expiresAt,
      ]
    );

    await db.query(
      'UPDATE pelanggan SET terakhir_aktif_pada = NOW() WHERE id_pelanggan = $1',
      [customer.id_pelanggan]
    );

    const { password_hash: _hidden, ...safeCustomer } = customer;
    const token = `${inserted.rows[0].id}|${plain}`;

    return res.json({
      success: true,
      message: 'Login berhasil.',
      data: {
        user: safeCustomer,
        token,
        expires_at: expiresAt,
      },
    });
  });

  // POST /api/customer/logout
  router.post('/customer/logout', authCustomer, async (req, res) => {
    await db.query('DELETE FROM personal_access_tokens WHERE id = $1', [
      req.tokenId,
    ]);
    return res.json({ success: true, message: 'Logout berhasil.' });
  });

  // GET /api/customer/me
  router.get('/customer/me', authCustomer, async (req, res) => {
    await db.query(
      'UPDATE pelanggan SET terakhir_aktif_pada = NOW() WHERE id_pelanggan = $1',
      [req.customer.id_pelanggan]
    );
    return res.json({ success: true, data: req.customer });
  });

  // GET /api/customer/orders
  router.get('/customer/orders', authCustomer, async (req, res) => {
    await db.query(
      'UPDATE pelanggan SET terakhir_aktif_pada = NOW() WHERE id_pelanggan = $1',
      [req.customer.id_pelanggan]
    );
    const { rows } = await db.query(
      `SELECT * FROM pesanan
       WHERE id_pelanggan = $1
       ORDER BY tanggal DESC`,
      [req.customer.id_pelanggan]
    );
    const data = await hydrateCustomerOrders(db, rows);
    return res.json({ success: true, data });
  });

  return router;
}
