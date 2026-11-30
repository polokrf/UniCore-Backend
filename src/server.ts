import type { Server } from "node:http";
import app from "./app"
import config from "./config"
import { getGrantToken } from "./lib/bkash"
import { deleteUnActiveCourseOfferingAndTeacher, reindexCourseOfferingEmbedding, stopCronTasks } from "./lib/cron"

import transporter from "./lib/nodemialer"
import { prisma } from "./lib/prisma"
import redisClient, * as redisModule from "./lib/redis"
import { seedDatabase } from "./lib/seed"
import { closeVectorStore } from "./lib/vectoreStore"
import { reindexAllCourseOffering } from "./modules/chat/chat.indexing"
import { closePaymentLockPools } from "./modules/payment/payment.service"


class RedisStartupTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super('redis startup timeout');
    this.name = 'RedisStartupTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

const connectRedisWithStartupTimeout = async (): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (redisClient.isOpen) {
        try {
          redisClient.destroy();
        } catch {
          // The client may have closed during startup; no attempt remains.
        }
      }
      reject(new RedisStartupTimeoutError(config.redis_startup_timeout_ms));
    }, config.redis_startup_timeout_ms);
  });

  try {
    await Promise.race([redisClient.connect(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const logStartupFailure = (error: unknown): void => {
  const details: Record<string, string | number> = {
    errorName: error instanceof Error ? error.name : 'UnknownError',
  };

  if (error instanceof RedisStartupTimeoutError) {
    details.timeoutMs = error.timeoutMs;
  }

  console.error('startup failed', details);
};

const logShutdownFailure = (context: string, error: unknown): void => {
  console.error(context, {
    errorName: error instanceof Error ? error.name : 'UnknownError',
    errorMessage: error instanceof Error ? String(error.message).slice(0, 200) : 'unknown',
  });
};

let httpServer: Server | undefined;
let shuttingDown = false;

const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`shutting down (${signal})`);

  // Stop accepting new requests before tearing down dependencies.
  if (httpServer) {
    await new Promise<void>((resolve) => {
      httpServer!.close(() => resolve());
    });
  }

  try {
    await stopCronTasks();
  } catch (error) {
    logShutdownFailure('cron shutdown failed', error);
  }

  if (typeof closeVectorStore === 'function') {
    try {
      await closeVectorStore();
    } catch (error) {
      logShutdownFailure('vector store shutdown failed', error);
    }
  }

  try {
    await closePaymentLockPools();
  } catch (error) {
    logShutdownFailure('payment lock pool shutdown failed', error);
  }

  if (redisClient.isOpen) {
    try {
      await redisClient.quit();
    } catch (error) {
      logShutdownFailure('redis shutdown failed', error);
    }
  }

  try {
    await prisma.$disconnect();
  } catch (error) {
    logShutdownFailure('prisma shutdown failed', error);
  }

  process.exit(0);
};

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

const server = async () => {
  try {
    const assertRedisConfig = (
      redisModule as {
        assertRedisConfig?: () => void | Promise<void>;
      }
    ).assertRedisConfig;

    if (typeof assertRedisConfig === 'function') {
      await assertRedisConfig();
    }

    await prisma.$connect()
    console.log('db is connect')
    await connectRedisWithStartupTimeout()
    console.log('redis is connect')
   
   if(process.env.RUN_SEED === 'true'){
    await seedDatabase()
    console.log('seedData is crate')
   }

    // await deleteUnActiveCourseOfferingAndTeacher()
    await reindexCourseOfferingEmbedding()
    
    // await transporter.verify();
    // console.log('gmail nodemailer  connect success');
    
    httpServer = app.listen(config.port, () => {
      console.log(`server is run port ${config.port}`);
    })
  } catch (error) {
    await prisma.$disconnect()
    logStartupFailure(error)
    process.exit(1)
  }
}

server()
