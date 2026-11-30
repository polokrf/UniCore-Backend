import 'dotenv/config';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';

const connectionString = process.env.DATABASE_URL?.trim();

if (!connectionString) {
  throw new Error(
    'Missing required environment variable DATABASE_URL. Set it in your environment or .env file before starting UniCore.',
  );
}

const adapter = new PrismaPg({ connectionString });
const prisma = new PrismaClient({ adapter });

export { prisma };
