import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
let envLoaded = false;

export function loadEnv() {
  if (envLoaded) return;
  envLoaded = true;
  try {
    process.loadEnvFile(path.join(ROOT_DIR, '.env'));
  } catch {
    // .env opsional saat env disuntik langsung oleh Docker
  }
}

export function requireEnv(name) {
  const val = process.env[name];
  if (val === undefined || val.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

function requirePositiveInt(name) {
  const num = Number(requireEnv(name));
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return num;
}

function requireNumber(name) {
  const num = Number(requireEnv(name));
  if (!Number.isFinite(num)) {
    throw new Error(`Environment variable ${name} must be a valid number`);
  }
  return num;
}

export function loadDbConfig() {
  loadEnv();
  const base = {
    max: requirePositiveInt('DB_POOL_MAX'),
    idleTimeoutMillis: requirePositiveInt('DB_IDLE_TIMEOUT_MS'),
  };

  if (process.env.DB_SSL === 'true') {
    base.ssl = {
      rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
    };
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    return { ...base, connectionString: databaseUrl };
  }

  const password = process.env.DB_PASSWORD;
  if (password === undefined || password === '') {
    throw new Error('Missing required environment variable: DB_PASSWORD');
  }

  return {
    ...base,
    host: requireEnv('DB_HOST'),
    port: requirePositiveInt('DB_PORT'),
    database: requireEnv('DB_NAME'),
    user: requireEnv('DB_USER'),
    password,
  };
}

function parseTrustProxy(raw) {
  const val = String(raw ?? '').trim();
  if (!val || val.toLowerCase() === 'false' || val === '0') return false;
  if (val.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(val)) return Number(val);
  return val;
}

export function loadServerConfig() {
  loadEnv();
  return {
    host: requireEnv('HOST'),
    port: requirePositiveInt('PORT'),
    corsOrigin: requireEnv('CORS_ORIGIN'),
    uploadDir: path.resolve(ROOT_DIR, (process.env.UPLOAD_DIR || 'storage/uploads').trim()),
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    timezone: requireEnv('APP_TIMEZONE'),
    tokenTtlHours: requirePositiveInt('TOKEN_TTL_HOURS'),
    paymentExpireMinutes: requirePositiveInt('PAYMENT_EXPIRE_MINUTES'),
    midtransServerKey: (process.env.MIDTRANS_SERVER_KEY || '').trim(),
    midtransApiUrl: (process.env.MIDTRANS_API_URL || '').trim().replace(/\/$/, ''),
    staticQrisUrl: (process.env.STATIC_QRIS_URL || '').trim(),
    mapboxToken: (process.env.MAPBOX_TOKEN || '').trim(),
    waWebhookUrl: (process.env.WA_WEBHOOK_URL || '').trim(),
    waApiToken: (process.env.WA_API_TOKEN || '').trim(),
    waVerifyToken: (process.env.WA_VERIFY_TOKEN || '').trim(),
    waAdminPhone: (process.env.WA_ADMIN_PHONE || '').trim(),
    evolutionApiUrl: (process.env.EVOLUTION_API_URL || '').trim().replace(/\/$/, ''),
    evolutionApiKey: (process.env.EVOLUTION_API_KEY || '').trim(),
    evolutionInstance: (process.env.EVOLUTION_INSTANCE || '').trim(),
    evolutionWebhookSecret: (process.env.EVOLUTION_WEBHOOK_SECRET || '').trim(),
    shipping: {
      farmLat: requireNumber('FARM_LAT'),
      farmLng: requireNumber('FARM_LNG'),
      gratisKm: requireNumber('ONGKIR_GRATIS_KM'),
      batasMotorKg: requireNumber('ONGKIR_BATAS_MOTOR_KG'),
      tarifMotor: requireNumber('ONGKIR_TARIF_MOTOR'),
      tarifMobil: requireNumber('ONGKIR_TARIF_MOBIL'),
      jabodetabek: {
        latMin: requireNumber('JABODETABEK_LAT_MIN'),
        latMax: requireNumber('JABODETABEK_LAT_MAX'),
        lngMin: requireNumber('JABODETABEK_LNG_MIN'),
        lngMax: requireNumber('JABODETABEK_LNG_MAX'),
      },
    },
  };
}
