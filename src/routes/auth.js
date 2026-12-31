import crypto from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { createRateLimiter, getClientIp } from '../middleware/rateLimit.js';
import {
  addError,
  isBlank,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const LOGIN_LOCK_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILED = 5;
const DUMMY_BCRYPT_HASH =
  '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

export function createAuthRouter(db, authAdmin, { tokenTtlHours }) {
  const router = Router();
  const loginLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });
  // shortcut: in-memory admin failed-login lockout per IP+username, upgrade to Redis if running >1 container
  const failedLogins = new Map();

  // POST /api/login
  router.post('/login', loginLimiter, async (req, res) => {
    const body = req.body || {};
    const username = normalizeInput(body.username);
    const password = body.password;

    const errors = {};
    if (isBlank(username) || typeof username !== 'string') {
      addError(errors, 'username', 'Username wajib diisi.');
    } else if (username.length > 50) {
      addError(errors, 'username', 'Username maksimal 50 karakter.');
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
    const lockKey = `${getClientIp(req)}:${username.toLowerCase()}`;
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
      'SELECT * FROM admin WHERE username = $1 LIMIT 1',
      [username]
    );
    const admin = rows[0];

    // Samakan waktu komputasi bcrypt saat username tidak ditemukan agar tahan timing attack
    const hashToCheck = admin
      ? String(admin.password_hash).replace(/^\$2y\$/, '$2a$')
      : DUMMY_BCRYPT_HASH;
    const matched = await bcrypt.compare(password, hashToCheck);
    const valid = Boolean(admin && matched);

    if (!valid) {
      const nextEntry =
        !lockEntry || lockEntry.resetAt <= now
          ? { count: 1, resetAt: now + LOGIN_LOCK_WINDOW_MS }
          : { count: lockEntry.count + 1, resetAt: lockEntry.resetAt };
      failedLogins.set(lockKey, nextEntry);
      return res.status(401).json({
        success: false,
        message: 'Username atau password salah.',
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
        'App\\Models\\Admin',
        admin.id_admin,
        'admin-token',
        hashed,
        '["*"]',
        expiresAt,
      ]
    );

    const { password_hash: _hidden, ...safeAdmin } = admin;
    const token = `${inserted.rows[0].id}|${plain}`;

    return res.json({
      success: true,
      message: 'Login berhasil.',
      data: {
        user: safeAdmin,
        token,
        expires_at: expiresAt,
      },
    });
  });

  // POST /api/logout
  router.post('/logout', authAdmin, async (req, res) => {
    await db.query('DELETE FROM personal_access_tokens WHERE id = $1', [
      req.tokenId,
    ]);

    return res.json({
      success: true,
      message: 'Logout berhasil.',
    });
  });

  // GET /api/user
  router.get('/user', authAdmin, (req, res) => {
    return res.json(req.admin);
  });

  return router;
}
