import crypto from 'node:crypto';

export function createAuthAdmin(db) {
  return async function authAdmin(req, res, next) {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }

    const raw = header.slice(7).trim();
    if (!raw) {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }

    let tokenRow = null;
    if (raw.includes('|')) {
      const idx = raw.indexOf('|');
      const idStr = raw.slice(0, idx);
      const plain = raw.slice(idx + 1);
      if (!/^\d+$/.test(idStr) || !plain) {
        return res.status(401).json({ message: 'Unauthenticated.' });
      }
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

    if (!tokenRow) {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }

    if (tokenRow.expires_at && new Date(tokenRow.expires_at) <= new Date()) {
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

    if (String(admin.peran || '').toLowerCase() !== 'admin') {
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
