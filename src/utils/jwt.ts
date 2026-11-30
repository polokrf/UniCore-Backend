import jwt, { JwtPayload, SignOptions } from "jsonwebtoken";
import redisClient from "../lib/redis";

const TOKEN_DENYLIST_PREFIX = "token-denylist:";
const FALLBACK_COOKIE_MAX_AGE_MS = 5 * 60 * 1000;

// Only structured diagnostics are logged. Free-form Redis/jwt messages can
// contain keys or token material, so redact anything token-shaped first.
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

const decodePayload = (token: string): JwtPayload | undefined => {
  if (!token) return undefined;
  try {
    const decoded = jwt.decode(token);
    if (!decoded || typeof decoded === "string") return undefined;
    return decoded as JwtPayload;
  } catch {
    return undefined;
  }
};

const singToken = (
  payload: JwtPayload,
  secret: string,
  options: SignOptions,
): string => jwt.sign(payload, secret, options);

const verifyToken = (token: string, secret: string) => {
  try {
    const verify = jwt.verify(token, secret);

    return {
      success: true as const,
      status: 200,
      data: verify,
    };
  } catch {
    return {
      success: false as const,
      status: 403,
    };
  }
};

// Decode (never verify) the exp claim so auth cookies can use the real token
// lifetime. Expired/malformed tokens get a short conservative lifetime.
const getTokenMaxAgeMs = (
  token: string,
  fallbackMs: number = FALLBACK_COOKIE_MAX_AGE_MS,
): number => {
  const payload = decodePayload(token);
  const exp = payload?.exp;

  if (typeof exp !== "number" || !Number.isFinite(exp)) return fallbackMs;

  const remainingMs = Math.floor(exp * 1000 - Date.now());
  return remainingMs > 0 ? remainingMs : fallbackMs;
};

// Redis failures fail open: an outage must not brick login/auth checks.
const revokeToken = async (token: string): Promise<void> => {
  const payload = decodePayload(token);
  const jti = payload?.jti;
  const exp = payload?.exp;

  if (
    typeof jti !== "string" ||
    jti.length === 0 ||
    typeof exp !== "number" ||
    !Number.isFinite(exp)
  ) {
    return;
  }

  const ttlSeconds = Math.floor(exp - Date.now() / 1000);
  if (ttlSeconds <= 0) return;

  try {
    await redisClient.set(`${TOKEN_DENYLIST_PREFIX}${jti}`, "revoked", {
      expiration: { type: "EX", value: ttlSeconds },
    });
  } catch (error) {
    logRedisFailure("[token] revoke failed (fail open)", error);
  }
};

const isTokenRevoked = async (token: string): Promise<boolean> => {
  const jti = decodePayload(token)?.jti;
  if (typeof jti !== "string" || jti.length === 0) return false;

  try {
    const revoked = await redisClient.get(`${TOKEN_DENYLIST_PREFIX}${jti}`);
    return revoked !== null;
  } catch (error) {
    logRedisFailure("[token] denylist check failed (fail open)", error);
    return false;
  }
};

export const jwtToken = {
  singToken,
  verifyToken,
  getTokenMaxAgeMs,
  revokeToken,
  isTokenRevoked,
};

export { getTokenMaxAgeMs, revokeToken, isTokenRevoked };
