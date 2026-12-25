const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export function isIntegerValue(value) {
  if (!isFiniteNumber(value)) return false;
  return Number.isInteger(Number(value));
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
