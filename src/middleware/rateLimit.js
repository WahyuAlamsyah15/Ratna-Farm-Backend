const DEFAULT_ANOMALY_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_ANOMALY_THRESHOLD = 3;
const DEFAULT_AUTO_BLOCK_MS = 24 * 60 * 60 * 1000;

export function normalizeIp(raw) {
  const ip = String(raw || '').trim();
  if (!ip) return 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

export function getClientIp(req) {
  return normalizeIp(req?.ip || req?.socket?.remoteAddress);
}

// shortcut: in-memory per-process rate limiter, upgrade to Redis if running >1 container
export function createRateLimiter({ windowMs, max, onLimit }) {
  const hits = new Map();

  return async function rateLimit(req, res, next) {
    const now = Date.now();
    const key = getClientIp(req);

    if (hits.size > 1000) {
      for (const [k, entry] of hits.entries()) {
        if (entry.resetAt <= now) hits.delete(k);
      }
    }

    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    entry.count += 1;
    if (entry.count > max) {
      if (typeof onLimit === 'function') {
        await onLimit(req);
      }
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        success: false,
        message: 'Terlalu banyak permintaan. Coba lagi beberapa saat.',
        retry_after_seconds: retryAfter,
      });
    }
    return next();
  };
}

// shortcut: in-memory per-key limiter (nomor WA/dll), upgrade to Redis if running >1 container
export function createKeyRateLimiter({ windowMs, max }) {
  const hits = new Map();

  return {
    check(rawKey) {
      const key = String(rawKey || '').trim();
      if (!key) return { allowed: true, retryAfter: 0 };
      const now = Date.now();
      if (hits.size > 1000) {
        for (const [k, entry] of hits.entries()) {
          if (entry.resetAt <= now) hits.delete(k);
        }
      }
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        return { allowed: true, retryAfter: 0 };
      }
      if (entry.count >= max) {
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
        };
      }
      return { allowed: true, retryAfter: 0 };
    },
    record(rawKey) {
      const key = String(rawKey || '').trim();
      if (!key) return;
      const now = Date.now();
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        hits.set(key, { count: 1, resetAt: now + windowMs });
      } else {
        entry.count += 1;
      }
    },
  };
}

export function createIpGuard(db, options = {}) {
  const anomalyWindowMs = options.anomalyWindowMs ?? DEFAULT_ANOMALY_WINDOW_MS;
  const anomalyThreshold = options.anomalyThreshold ?? DEFAULT_ANOMALY_THRESHOLD;
  const autoBlockMs = options.autoBlockMs ?? DEFAULT_AUTO_BLOCK_MS;
  // shortcut: hitungan anomali 1-2x di memori; begitu mencapai batas 3x langsung disimpan permanen di tabel ip_terblokir
  const strikes = new Map();
  const sweepers = [];

  function registerSweeper(fn) {
    if (typeof fn === 'function') sweepers.push(fn);
  }

  async function runSweepers() {
    for (const fn of sweepers) {
      await fn();
    }
  }

  async function getActiveBlock(rawIp) {
    const ip = normalizeIp(rawIp);
    if (!ip || ip === 'unknown') return null;
    const { rows } = await db.query(
      `SELECT ip, alasan, sumber, jumlah_anomali, diblokir_pada, berakhir_pada, id_admin
       FROM ip_terblokir
       WHERE ip = $1
       LIMIT 1`,
      [ip]
    );
    const row = rows[0];
    if (!row) return null;
    if (row.berakhir_pada && new Date(row.berakhir_pada).getTime() <= Date.now()) {
      await db.query('DELETE FROM ip_terblokir WHERE ip = $1', [ip]);
      return null;
    }
    return row;
  }

  async function blockIp({
    ip: rawIp,
    alasan,
    sumber = 'MANUAL',
    jumlahAnomali = 0,
    durationMinutes = null,
    idAdmin = null,
  }) {
    const ip = normalizeIp(rawIp);
    const berakhirPada =
      durationMinutes && Number(durationMinutes) > 0
        ? new Date(Date.now() + Number(durationMinutes) * 60 * 1000).toISOString()
        : null;
    const cleanReason = String(alasan || 'Diblokir oleh admin').trim().slice(0, 255);
    const { rows } = await db.query(
      `INSERT INTO ip_terblokir
         (ip, alasan, sumber, jumlah_anomali, diblokir_pada, berakhir_pada, id_admin)
       VALUES ($1, $2, $3, $4, NOW(), $5, $6)
       ON CONFLICT (ip) DO UPDATE SET
         alasan = EXCLUDED.alasan,
         sumber = EXCLUDED.sumber,
         jumlah_anomali = EXCLUDED.jumlah_anomali,
         diblokir_pada = NOW(),
         berakhir_pada = EXCLUDED.berakhir_pada,
         id_admin = EXCLUDED.id_admin
       RETURNING ip, alasan, sumber, jumlah_anomali, diblokir_pada, berakhir_pada, id_admin`,
      [ip, cleanReason, sumber, Number(jumlahAnomali || 0), berakhirPada, idAdmin]
    );
    strikes.delete(ip);
    return rows[0];
  }

  async function unblockIp(rawIp) {
    const ip = normalizeIp(rawIp);
    strikes.delete(ip);
    const { rows } = await db.query(
      'DELETE FROM ip_terblokir WHERE ip = $1 RETURNING ip',
      [ip]
    );
    return rows.length > 0;
  }

  async function recordAnomaly(reqOrIp, reason = 'Aktivitas mencurigakan', meta = {}) {
    const ip = typeof reqOrIp === 'string' ? normalizeIp(reqOrIp) : getClientIp(reqOrIp);
    if (!ip || ip === 'unknown') return { blocked: false, count: 0 };

    const now = Date.now();
    if (strikes.size > 1000) {
      for (const [k, entry] of strikes.entries()) {
        if (entry.resetAt <= now) strikes.delete(k);
      }
    }

    const category = meta.category || 'ANOMALI';
    const phone = meta.phone ? String(meta.phone).trim() : null;
    const prev = strikes.get(ip);
    const categories =
      prev && prev.resetAt > now ? new Set(prev.categories) : new Set();
    categories.add(category);

    const entry =
      !prev || prev.resetAt <= now
        ? {
            count: 1,
            resetAt: now + anomalyWindowMs,
            lastReason: reason,
            lastAt: new Date(now).toISOString(),
            lastPhone: phone,
            category,
            categories,
          }
        : {
            count: prev.count + 1,
            resetAt: prev.resetAt,
            lastReason: reason,
            lastAt: new Date(now).toISOString(),
            lastPhone: phone || prev.lastPhone || null,
            category,
            categories,
          };
    strikes.set(ip, entry);

    if (entry.count >= anomalyThreshold) {
      await blockIp({
        ip,
        alasan: `Otomatis (${entry.count}x anomali): ${reason}`,
        sumber: 'OTOMATIS',
        jumlahAnomali: entry.count,
        durationMinutes: Math.max(1, Math.round(autoBlockMs / 60_000)),
        idAdmin: null,
      });
      return { blocked: true, count: entry.count };
    }
    return { blocked: false, count: entry.count };
  }

  async function listBlocked() {
    await db.query(
      'DELETE FROM ip_terblokir WHERE berakhir_pada IS NOT NULL AND berakhir_pada <= NOW()'
    );
    const { rows } = await db.query(
      `SELECT ip, alasan, sumber, jumlah_anomali, diblokir_pada, berakhir_pada, id_admin
       FROM ip_terblokir
       ORDER BY diblokir_pada DESC`
    );
    return rows;
  }

  function listRecentAnomalies() {
    const now = Date.now();
    const out = [];
    for (const [ip, entry] of strikes.entries()) {
      if (entry.resetAt <= now) {
        strikes.delete(ip);
        continue;
      }
      out.push({
        ip,
        count: entry.count,
        threshold: anomalyThreshold,
        category: entry.category || 'ANOMALI',
        categories: Array.from(entry.categories || []),
        last_phone: entry.lastPhone || null,
        last_reason: entry.lastReason,
        last_at: entry.lastAt,
        reset_at: new Date(entry.resetAt).toISOString(),
      });
    }
    return out.sort((a, b) => b.last_at.localeCompare(a.last_at));
  }

  async function blockMiddleware(req, res, next) {
    const ip = getClientIp(req);
    const blocked = await getActiveBlock(ip);
    if (blocked) {
      return res.status(403).json({
        success: false,
        code: 'IP_BLOCKED',
        message:
          'Akses dari alamat IP Anda sedang diblokir karena aktivitas mencurigakan. Hubungi admin jika ini kekeliruan.',
        data: {
          berakhir_pada: blocked.berakhir_pada,
        },
      });
    }
    return next();
  }

  return {
    threshold: anomalyThreshold,
    registerSweeper,
    runSweepers,
    getActiveBlock,
    blockIp,
    unblockIp,
    recordAnomaly,
    listBlocked,
    listRecentAnomalies,
    blockMiddleware,
  };
}
