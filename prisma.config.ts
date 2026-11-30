import 'dotenv/config';
import { defineConfig } from 'prisma/config';

const databaseUrl = process.env['DATABASE_URL']?.trim();

if (!databaseUrl) {
  throw new Error(
    'Missing required environment variable DATABASE_URL. Set it in your environment or .env file before running Prisma commands.',
  );
}

export default defineConfig({
  schema: 'prisma/schema',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: databaseUrl,
  },
});
