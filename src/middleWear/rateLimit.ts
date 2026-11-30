import { RequestHandler, Response } from "express";
import redisClient from "../lib/redis";
import response from "../utils/clientResponse";

interface LimitResult {
  allowed: boolean;
  retryAfter: number;
}

const AUTH_WINDOW_SECONDS = 15 * 60;
const AUTH_IDENTITY_MAX = 10;
const AUTH_IP_MAX = 60;
const PUBLIC_WINDOW_SECONDS = 60;
const PUBLIC_MAX = 60;

// Redis diagnostics must never include IPs, emails, cookies, tokens or keys.
const sanitizeErrorMessage = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : "unknown error";
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
    .replace(/[^\x20-\x7E]/g, "")
    .slice(0, 200);
};

const logRedisFailure = (context: string, error: unknown): void => {
  console.error(context, {
    errorName: error instanceof Error ? error.name : "UnknownError",
    errorMessage: sanitizeErrorMessage(error),
  });
};

const requestIdentity = (req: Parameters<RequestHandler>[0]): string => {
  const ip = req.ip || "unknown";
  const route = (req as { route?: { path?: string } }).route?.path || req.path;
  return `${ip}:${route || "unknown"}`;
};

// Fixed-window INCR + EXPIRE limiter. Any Redis failure fails open so an
// outage cannot take the API down.
const consumeCounter = async (
  key: string,
  max: number,
  windowSeconds: number,
): Promise<LimitResult> => {
  if (!redisClient.isReady) return { allowed: true, retryAfter: 0 };

  const count = await redisClient.incr(key);
  if (count === 1) {
    await redisClient.expire(key, windowSeconds, "NX");
  }

  const ttl = await redisClient.ttl(key);
  const retryAfter = ttl > 0 ? ttl : windowSeconds;

  return { allowed: count <= max, retryAfter };
};

const getLockRemaining = async (key: string): Promise<number> => {
  if (!redisClient.isReady) return 0;
  const ttl = await redisClient.ttl(key);
  return ttl > 0 ? ttl : 0;
};

const setLock = async (key: string, seconds: number): Promise<void> => {
  await redisClient.set(key, "locked", {
    expiration: { type: "EX", value: seconds },
  });
};

const reject = (res: Response, retryAfter: number, message: string): void => {
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfter))));
  response(res, { status: 429, success: false, message });
};

export const publicApiRateLimit: RequestHandler = async (req, res, next) => {
  try {
    const result = await consumeCounter(
      `public-api:${requestIdentity(req)}`,
      PUBLIC_MAX,
      PUBLIC_WINDOW_SECONDS,
    );

    if (!result.allowed) {
      return reject(res, result.retryAfter, "too many requests, try again later");
    }

    next();
  } catch (error) {
    logRedisFailure("[rateLimit] public limiter failed (fail open)", error);
    next();
  }
};

export const authRateLimit: RequestHandler = async (req, res, next) => {
  try {
    if (!redisClient.isReady) {
      next();
      return;
    }

    const rawEmail = (req.body as { email?: unknown } | undefined)?.email;
    const email =
      typeof rawEmail === "string"
        ? rawEmail.trim().toLowerCase().slice(0, 254)
        : "unknown";

    const identityKey = `auth:${requestIdentity(req)}:${email}`;
    const ipKey = `auth:ip:${req.ip || "unknown"}`;
    const identityLockKey = `${identityKey}:lock`;
    const ipLockKey = `${ipKey}:lock`;

    const identityLock = await getLockRemaining(identityLockKey);
    if (identityLock > 0) {
      return reject(res, identityLock, "too many attempts, try again later");
    }

    const ipLock = await getLockRemaining(ipLockKey);
    if (ipLock > 0) {
      return reject(res, ipLock, "too many attempts, try again later");
    }

    const identityResult = await consumeCounter(
      identityKey,
      AUTH_IDENTITY_MAX,
      AUTH_WINDOW_SECONDS,
    );
    if (!identityResult.allowed) {
      await setLock(identityLockKey, AUTH_WINDOW_SECONDS);
      return reject(
        res,
        identityResult.retryAfter,
        "too many attempts, try again later",
      );
    }

    const ipResult = await consumeCounter(ipKey, AUTH_IP_MAX, AUTH_WINDOW_SECONDS);
    if (!ipResult.allowed) {
      await setLock(ipLockKey, AUTH_WINDOW_SECONDS);
      return reject(res, ipResult.retryAfter, "too many attempts, try again later");
    }

    next();
  } catch (error) {
    logRedisFailure("[rateLimit] auth limiter failed (fail open)", error);
    next();
  }
};
