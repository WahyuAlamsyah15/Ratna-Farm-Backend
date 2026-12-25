import crypto from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { createRateLimiter } from '../middleware/rateLimit.js';
import {
  addError,
  isBlank,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

export function createAuthRouter(db, authAdmin, { tokenTtlHours }) {
  const router = Router();
  const loginLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });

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
    }
    throwIfErrors(errors);

    const { rows } = await db.query(
      'SELECT * FROM admin WHERE username = $1 LIMIT 1',
      [username]
    );
    const admin = rows[0];

    // Kompatibel dengan hash bcrypt Laravel ($2y$...)
    const valid =
      admin &&
      (await bcrypt.compare(
        password,
        String(admin.password_hash).replace(/^\$2y\$/, '$2a$')
      ));

    if (!valid) {
      return res.status(401).json({
        success: false,
        message: 'Username atau password salah.',
      });
    }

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
