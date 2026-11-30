
import dotenv, { DotenvConfigOptions } from 'dotenv'
import path from 'path';

dotenv.config(path.join(process.cwd(), '.env') as DotenvConfigOptions);

/**
 * Fail fast on missing/invalid critical configuration. Only variable NAMES are
 * reported; values (secrets, credentials, URLs) are never logged.
 */
const requiredEnv = [
  'DATABASE_URL',
  'PORT',
  'MODE',
  'PASSWORD_SALT',
  'ACCESS_SECRET',
  'ACCESS_EXPIRED',
  'REFRESH_SECRET',
  'REFRESH_EXPIRED',
  'REDIS_HOST',
  'REDIS_PORT',
  'APP_URL',
] as const;

const missingEnv = requiredEnv.filter(
  (name) => !process.env[name] || process.env[name]!.trim().length === 0,
);
if (missingEnv.length > 0) {
  throw new Error(`Missing required environment variables: ${missingEnv.join(', ')}`);
}

const secretEnv = ['ACCESS_SECRET', 'REFRESH_SECRET'] as const;
const weakSecretEnv = secretEnv.filter((name) => {
  const value = process.env[name]!;
  return value.length < 16 || /^(change-me|secret|password)/i.test(value);
});
if (weakSecretEnv.length > 0) {
  throw new Error(
    `Weak or placeholder values are not allowed for: ${weakSecretEnv.join(', ')}`,
  );
}

const saltRounds = Number(process.env.PASSWORD_SALT);
if (!Number.isInteger(saltRounds) || saltRounds < 4 || saltRounds > 31) {
  throw new Error('PASSWORD_SALT must be an integer between 4 and 31');
}

const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

const parsePositiveInteger = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const parseNonNegativeInteger = (
  value: string | undefined,
  fallback: number,
): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
};


export default {
  database_url:process.env.DATABASE_URL!,
  port,
  mode: process.env.MODE!,
  password_salt: process.env.PASSWORD_SALT!,
  access_secret: process.env.ACCESS_SECRET!,
  access_expired: process.env.ACCESS_EXPIRED!,
  refresh_secret: process.env.REFRESH_SECRET!,
  refresh_expired: process.env.REFRESH_EXPIRED!,
  smtp_user: process.env.SMTP_USER!,
  smtp_password: process.env.SMTP_PASSWORD!,
  sender_email: process.env.SENDER_EMAIL!,
  redis_username: process.env.REDIS_USERNAME!,
  redis_password: process.env.REDIS_PASSWORD!,
  redis_host: process.env.REDIS_HOST!,
  redis_port: process.env.REDIS_PORT!,
  redis_startup_timeout_ms: parsePositiveInteger(
    process.env.REDIS_STARTUP_TIMEOUT_MS,
    10_000,
  ),
  cloud_name: process.env.CLOUD_NAME!,
  cloudinary_api_key: process.env.CLOUDINARY_API_KEY!,
  cloudinary_api_secret: process.env.CLOUDINARY_API_SECRET!,
  bkash_userName: process.env.BKASH_USERNAME!,
  bkash_password: process.env.BKASH_PASSWORD!,
  bkash_api_key: process.env.BKASH_API_KEY!,
  bkash_api_secret: process.env.BKASH_API_SECRET!,
  bkash_base_url: process.env.BKASH_BASE_URL!,
  call_back_url: process.env.CALLBACK_URL!,
  app_url: process.env.APP_URL!,
  // Number of trusted proxy hops for Express. 0 means do not trust
  // X-Forwarded-For from arbitrary clients.
  trust_proxy: parseNonNegativeInteger(process.env.TRUST_PROXY, 0),
  openRouter_api_key: process.env.OPEN_API_KEY!,
  openRouter_chat_model: process.env.OPENROUTER_CHAT_MODEL!,
  openRouter_fallback_chat_models: process.env.OPENROUTER_FALLBACK_CHAT_MODELS!,
  openRouter_embedding_chat_model: process.env.OPENROUTER_EMBEDDING_MODEL!,
};
