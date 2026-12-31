import crypto from 'node:crypto';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

export function hashOtp(salt, otp) {
  return crypto.createHash('sha256').update(`${salt}:${otp}`).digest();
}

export function verifyOtpHash(expectedBuf, salt, candidate) {
  const actualBuf = hashOtp(salt, candidate);
  return (
    actualBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(actualBuf, expectedBuf)
  );
}

export class HttpError extends Error {
  constructor(status, payload) {
    super(payload?.message || 'Error');
    this.status = status;
    this.payload = payload;
  }
}

export class ValidationError extends HttpError {
  constructor(errors) {
    const first = Object.values(errors).flat()[0] || 'Data tidak valid.';
    super(422, { message: first, errors });
  }
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

// Meniru TrimStrings + ConvertEmptyStringsToNull bawaan Laravel
export function normalizeInput(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

export function isBlank(value) {
  return value === undefined || value === null || value === '';
}

export function isFiniteNumber(value) {
  if (typeof value === 'boolean' || isBlank(value)) return false;
  return Number.isFinite(Number(value));
}

export const PG_INT4_MAX = 2147483647;
export const PG_INT8_MAX = 9223372036854775807n;

export function isIntegerValue(value) {
  if (!isFiniteNumber(value)) return false;
  return Number.isInteger(Number(value));
}

export function isPgInt4(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= PG_INT4_MAX;
  }
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) return false;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= PG_INT4_MAX;
}

export function isPgBigIntId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1;
  }
  if (typeof value !== 'string' || !/^\d{1,19}$/.test(value)) return false;
  const bi = BigInt(value);
  return bi >= 1n && bi <= PG_INT8_MAX;
}

export function addError(errors, field, message) {
  if (!errors[field]) errors[field] = [];
  errors[field].push(message);
}

export function throwIfErrors(errors) {
  if (Object.keys(errors).length > 0) {
    throw new ValidationError(errors);
  }
}
