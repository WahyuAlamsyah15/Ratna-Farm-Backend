function normalizeIp(raw) {
  const ip = String(raw || '').trim();
  if (!ip) return 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

// shortcut: in-memory per-process rate limiter, upgrade to Redis if running >1 container
export function createRateLimiter({ windowMs, max }) {
  const hits = new Map();

  return function rateLimit(req, res, next) {
    const now = Date.now();
    const key = normalizeIp(req.ip || req.socket?.remoteAddress);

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
