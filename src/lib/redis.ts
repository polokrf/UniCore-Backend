import { createClient } from "redis";
import config from "../config";

const COMMAND_TIMEOUT_MS = 3_000;

const configuredHost = typeof config.redis_host === 'string' ? config.redis_host.trim() : '';
const configuredPort = Number(config.redis_port);
const configuredUsername = typeof config.redis_username === 'string' ? config.redis_username.trim() : '';
const configuredPassword = typeof config.redis_password === 'string' ? config.redis_password : '';

/**
 * Validate the Redis settings that are actually required.
 *
 * This is intentionally not called at import time: username/password are
 * optional (local Redis often has no auth), and module load must stay safe.
 */
export const assertRedisConfig = (): void => {
  const problems: string[] = [];

  if (!configuredHost) {
    problems.push('REDIS_HOST is missing');
  }
  if (
    !config.redis_port ||
    !Number.isInteger(configuredPort) ||
    configuredPort <= 0 ||
    configuredPort > 65535
  ) {
    problems.push(`REDIS_PORT is missing or invalid (${config.redis_port || 'empty'})`);
  }

  if (problems.length > 0) {
    throw new Error(`Invalid redis settings: ${problems.join('; ')}`);
  }
};

// Build auth options conditionally. Many local/dev Redis servers have no
// password, and newer servers allow an empty username with a password (ACL).
const authOptions: { username?: string; password?: string } = {};
if (configuredPassword) {
  if (configuredUsername) authOptions.username = configuredUsername;
  authOptions.password = configuredPassword;
}

const redisClient = createClient({
  ...authOptions,
  commandOptions: {
    timeout: COMMAND_TIMEOUT_MS,
  },
  disableOfflineQueue: true,
  socket: {
    host: configuredHost || '127.0.0.1',
    port:
      Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535
        ? configuredPort
        : 6379,
  },
});

type RedisLifecycleEvent = 'connect' | 'ready' | 'reconnecting' | 'end';

const logRedisState = (event: RedisLifecycleEvent): void => {
  console.log('[redis] connection state', {
    event,
    isOpen: redisClient.isOpen,
    isReady: redisClient.isReady,
  });
};

const sanitizeErrorMessage = (message: string): string =>
  message
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, '[redacted-url]')
    .slice(0, 500);

const readErrorCode = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
};

redisClient.on('error', (error: unknown): void => {
  console.error('[redis] connection error', {
    event: 'error',
    isOpen: redisClient.isOpen,
    isReady: redisClient.isReady,
    errorName: error instanceof Error ? error.name : 'UnknownError',
    errorMessage:
      error instanceof Error && error.message
        ? sanitizeErrorMessage(error.message)
        : undefined,
    errorCode: readErrorCode(error),
  });
});

redisClient.on('connect', () => logRedisState('connect'));
redisClient.on('ready', () => logRedisState('ready'));
redisClient.on('reconnecting', () => logRedisState('reconnecting'));
redisClient.on('end', () => logRedisState('end'));

export default redisClient;
