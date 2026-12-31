import crypto from 'node:crypto';
import { isPgBigIntId } from '../validate.js';

const ALLOWED_ADMIN_ROLES = new Set([
  'admin',
  'ceo',
  'staf marketing',
  'staf_marketing',
]);

async function resolveBearerToken(db, req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  const raw = header.slice(7).trim();
  if (!raw) return null;

  let tokenRow = null;
  if (raw.includes('|')) {
    const idx = raw.indexOf('|');
    const idStr = raw.slice(0, idx);
    const plain = raw.slice(idx + 1);
    if (!isPgBigIntId(idStr) || !plain) return null;
    const hashed = crypto.createHash('sha256').update(plain).digest('hex');
    const result = await db.query(
      `SELECT id, tokenable_type, tokenable_id, expires_at
       FROM personal_access_tokens
       WHERE id = $1 AND token = $2
       LIMIT 1`,
      [idStr, hashed]
    );
    tokenRow = result.rows[0] || null;
  } else {
    const hashed = crypto.createHash('sha256').update(raw).digest('hex');
    const result = await db.query(
      `SELECT id, tokenable_type, tokenable_id, expires_at
       FROM personal_access_tokens
       WHERE token = $1
       LIMIT 1`,
      [hashed]
    );
    tokenRow = result.rows[0] || null;
  }

  if (!tokenRow) return null;
  if (tokenRow.expires_at && new Date(tokenRow.expires_at) <= new Date()) {
    return null;
  }
  return tokenRow;
}

export function createAuthAdmin(db) {
  return async function authAdmin(req, res, next) {
    const tokenRow = await resolveBearerToken(db, req);
    if (!tokenRow) {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }

    if (tokenRow.tokenable_type !== 'App\\Models\\Admin') {
      return res.status(403).json({
        success: false,
        message: 'Akses ditolak. Khusus admin.',
      });
    }

    const adminResult = await db.query(
      `SELECT id_admin, nama, username, peran, dibuat_pada, diperbarui_pada
       FROM admin
       WHERE id_admin = $1
       LIMIT 1`,
      [tokenRow.tokenable_id]
    );
    const admin = adminResult.rows[0];
    if (!admin) {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }

    const role = String(admin.peran || '').trim().toLowerCase();
    if (!ALLOWED_ADMIN_ROLES.has(role)) {
      return res.status(403).json({
        success: false,
        message: 'Akses ditolak. Khusus admin.',
      });
    }

    await db.query(
      `UPDATE personal_access_tokens
       SET last_used_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [tokenRow.id]
    );

    req.admin = admin;
    req.tokenId = tokenRow.id;
    return next();
  };
}

export function createAuthCustomer(db) {
  return async function authCustomer(req, res, next) {
    const tokenRow = await resolveBearerToken(db, req);
    if (!tokenRow) {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }

    if (tokenRow.tokenable_type !== 'App\\Models\\Pelanggan') {
      return res.status(403).json({
        success: false,
        message: 'Akses ditolak. Khusus pelanggan.',
      });
    }

    const custRes = await db.query(
      `SELECT id_pelanggan, nama, email, no_whatsapp, dibuat_pada, diperbarui_pada
       FROM pelanggan
       WHERE id_pelanggan = $1
       LIMIT 1`,
      [tokenRow.tokenable_id]
    );
    const customer = custRes.rows[0];
    if (!customer) {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }

    await db.query(
      `UPDATE personal_access_tokens
       SET last_used_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [tokenRow.id]
    );

    req.customer = customer;
    req.tokenId = tokenRow.id;
    return next();
  };
}

export function createOptionalCustomer(db) {
  return async function optionalCustomer(req, _res, next) {
    const tokenRow = await resolveBearerToken(db, req);
    if (tokenRow && tokenRow.tokenable_type === 'App\\Models\\Pelanggan') {
      const custRes = await db.query(
        `SELECT id_pelanggan, nama, email, no_whatsapp
         FROM pelanggan
         WHERE id_pelanggan = $1
         LIMIT 1`,
        [tokenRow.tokenable_id]
      );
      req.customer = custRes.rows[0] || null;
    } else {
      req.customer = null;
    }
    return next();
  };
}
