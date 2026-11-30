import fs from 'node:fs';
import path from 'node:path';

type Runtime = {
  databaseUrl: string;
  redisHost: string;
  redisPort: number;
  postgresPort: number;
};

const runtimePath = path.join(process.cwd(), 'tests', '.tmp', 'runtime.json');
if (!fs.existsSync(runtimePath)) {
  throw new Error(
    'Test runtime file is missing. Vitest globalSetup must start the isolated services first.',
  );
}

const runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as Runtime;

// This must happen before any src module is imported: src/config validates
// these values at module load and src/lib/prisma reads DATABASE_URL at import.
const testEnv: Record<string, string> = {
  NODE_ENV: 'test',
  MODE: 'test',
  DATABASE_URL: runtime.databaseUrl,
  PORT: '3999',
  PASSWORD_SALT: '4',
  ACCESS_SECRET: 'test-access-secret-unicore-0123456789',
  ACCESS_EXPIRED: '15m',
  REFRESH_SECRET: 'test-refresh-secret-unicore-0123456789',
  REFRESH_EXPIRED: '7d',
  REDIS_HOST: runtime.redisHost,
  REDIS_PORT: String(runtime.redisPort),
  REDIS_STARTUP_TIMEOUT_MS: '5000',
  APP_URL: 'http://localhost:3000',
  SMTP_USER: 'test-smtp-user@example.invalid',
  SMTP_PASSWORD: 'test-smtp-password',
  SENDER_EMAIL: 'noreply@example.invalid',
  CLOUD_NAME: 'test-cloud',
  CLOUDINARY_API_KEY: 'test-cloudinary-key',
  CLOUDINARY_API_SECRET: 'test-cloudinary-secret',
  BKASH_BASE_URL: 'http://bkash.invalid',
  BKASH_USERNAME: 'test-bkash-user',
  BKASH_PASSWORD: 'test-bkash-password',
  BKASH_API_KEY: 'test-bkash-api-key',
  BKASH_API_SECRET: 'test-bkash-api-secret',
  CALLBACK_URL: 'http://localhost:3999/api/payment',
  OPEN_API_KEY: 'test-openrouter-key',
  OPENROUTER_CHAT_MODEL: 'test/chat-model',
  OPENROUTER_FALLBACK_CHAT_MODELS: '',
  OPENROUTER_EMBEDDING_MODEL: 'test/embedding-model',
  TRUST_PROXY: '0',
};

for (const [key, value] of Object.entries(testEnv)) {
  process.env[key] = value;
}

// Safety guard: never run against the developer's normal PostgreSQL port.
if (!runtime.databaseUrl.includes('unicore_test') || runtime.databaseUrl.includes(':5432/')) {
  throw new Error('Refusing to run tests against an unsafe database URL');
}

const { default: redisClient } = await import('../src/lib/redis');

// A stray dotenv load must never redirect the suite to another database.
if (process.env.DATABASE_URL !== runtime.databaseUrl) {
  throw new Error(
    'DATABASE_URL was overridden after test bootstrap; refusing to run against an unknown database',
  );
}

if (!redisClient.isOpen) {
  await redisClient.connect();
}
await redisClient.ping();
await redisClient.flushDb();

export {};
