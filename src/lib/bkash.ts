import crypto from 'crypto';
import config from '../config';
import { AppError } from '../utils/AppError';
import {
  fetchJsonWithTimeout,
  type FetchJsonOutcome,
} from '../utils/fetchJsonWithTimeout';
import redisClient from './redis';

const ID_TOKEN_KEY = 'bkash:id_token';
const REFRESH_TOKEN_KEY = 'bkash:refresh_token';
const TOKEN_LOCK_KEY = 'bkash:token:lock';

const ID_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 28;
const TOKEN_REFRESH_THRESHOLD_SECONDS = 600;

// Longer than the worst case of three bounded fetch attempts.
const TOKEN_LOCK_TTL_SECONDS = 120;
const TOKEN_LOCK_WAIT_MS = 10_000;
const TOKEN_LOCK_POLL_MS = 100;
const MAX_TOKEN_FETCH_ATTEMPTS = 3;

const RELEASE_LOCK_SCRIPT = `
  if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
  end
  return 0
`;

type BkashTokenPair = {
  idToken: string;
  /** Present when bKash granted/rotated a refresh token. */
  refreshToken?: string;
};

type TokenOutcome = FetchJsonOutcome<unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const delay = (durationMs: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, durationMs));

/**
 * Legacy token responses document `statusCode: "0000"`, but the official
 * samples omit it. Accept a response only when it has no explicit error and
 * contains the documented token fields actually required for this integration.
 */
const readTokenPair = (
  result: unknown,
  requireRefreshToken = true,
): BkashTokenPair | null => {
  if (!isRecord(result)) return null;
  if (result.statusCode !== undefined && result.statusCode !== '0000') {
    return null;
  }
  if (result.errorCode !== undefined || isNonEmptyString(result.errorMessage)) {
    return null;
  }
  if (!isNonEmptyString(result.id_token)) return null;

  const refreshToken = isNonEmptyString(result.refresh_token)
    ? result.refresh_token
    : undefined;
  if (requireRefreshToken && !refreshToken) return null;

  return { idToken: result.id_token, refreshToken };
};

/**
 * Structured, secret-free logging: operation, outcome kind, status and timing
 * only. Never log the URL init object, headers or response body.
 */
const logTokenOutcome = (outcome: TokenOutcome): void => {
  const details = {
    operation: outcome.operation,
    outcome: outcome.kind,
    status: 'status' in outcome ? outcome.status : undefined,
    durationMs: outcome.durationMs,
  };

  if (outcome.kind === 'ok') {
    console.info('[bkash] token request', details);
    return;
  }
  console.warn('[bkash] token request', details);
};

const requestToken = async (
  url: string,
  init: RequestInit,
  operation: string,
): Promise<TokenOutcome> => {
  let lastOutcome: TokenOutcome | null = null;

  for (let attempt = 1; attempt <= MAX_TOKEN_FETCH_ATTEMPTS; attempt += 1) {
    const outcome = await fetchJsonWithTimeout<unknown>(url, init, { operation });
    logTokenOutcome(outcome);

    // Only timeout/network outcomes are safe to retry. HTTP and invalid-JSON
    // outcomes are deterministic and must fail immediately.
    if (outcome.kind === 'timeout' || outcome.kind === 'network') {
      lastOutcome = outcome;
      if (attempt < MAX_TOKEN_FETCH_ATTEMPTS) continue;

      throw new AppError(
        500,
        outcome.kind === 'timeout'
          ? 'bkash token request timed out'
          : 'bkash token request failed',
      );
    }

    return outcome;
  }

  if (lastOutcome?.kind === 'timeout') {
    throw new AppError(500, 'bkash token request timed out');
  }
  throw new AppError(500, 'bkash token request failed');
};

const requireTokenData = (
  outcome: TokenOutcome,
  failureMessage: string,
  invalidMessage: string,
): unknown => {
  if (outcome.kind === 'http') {
    throw new AppError(500, failureMessage);
  }
  if (outcome.kind === 'invalid_json') {
    throw new AppError(500, invalidMessage);
  }
  if (outcome.kind === 'timeout') {
    throw new AppError(500, 'bkash token request timed out');
  }
  if (outcome.kind === 'network') {
    throw new AppError(500, 'bkash token request failed');
  }
  return outcome.data;
};

// Per-process single-flight: every concurrent request in this process shares
// one in-flight grant/refresh fetch.
const inFlightTokens = new Map<string, Promise<string>>();

const withSingleFlight = (
  key: string,
  work: () => Promise<string>,
): Promise<string> => {
  const existing = inFlightTokens.get(key);
  if (existing) return existing;

  let promise: Promise<string>;
  promise = work().finally(() => {
    if (inFlightTokens.get(key) === promise) inFlightTokens.delete(key);
  });
  inFlightTokens.set(key, promise);
  return promise;
};

const releaseTokenLock = async (owner: string): Promise<void> => {
  try {
    await redisClient.eval(RELEASE_LOCK_SCRIPT, {
      keys: [TOKEN_LOCK_KEY],
      arguments: [owner],
    });
  } catch {
    // A stale lock expires on its own; cleanup failure must not break token use.
  }
};

/**
 * Advisory cross-process lock. Returns null when Redis is unavailable or the
 * lock stayed contended; callers then verify the cache before proceeding.
 */
const acquireTokenLock = async (): Promise<{ release: () => Promise<void> } | null> => {
  const owner = crypto.randomUUID();
  const deadline = Date.now() + TOKEN_LOCK_WAIT_MS;

  while (Date.now() < deadline) {
    try {
      const acquired = await redisClient.set(TOKEN_LOCK_KEY, owner, {
        NX: true,
        EX: TOKEN_LOCK_TTL_SECONDS,
      });
      if (acquired === 'OK') {
        return { release: () => releaseTokenLock(owner) };
      }
    } catch {
      return null;
    }
    await delay(TOKEN_LOCK_POLL_MS);
  }

  return null;
};

const readCachedIdToken = async (): Promise<string | null> => {
  try {
    const [token, ttl] = await Promise.all([
      redisClient.get(ID_TOKEN_KEY),
      redisClient.ttl(ID_TOKEN_KEY),
    ]);
    return token && ttl > TOKEN_REFRESH_THRESHOLD_SECONDS ? token : null;
  } catch {
    return null;
  }
};

const resolveToken = async (): Promise<string> => {
  const [redisIdToken, redisIdTokenTtl, redisRefreshToken, redisRefreshTokenTtl] =
    await Promise.all([
      redisClient.get(ID_TOKEN_KEY),
      redisClient.ttl(ID_TOKEN_KEY),
      redisClient.get(REFRESH_TOKEN_KEY),
      redisClient.ttl(REFRESH_TOKEN_KEY),
    ]);

  if (
    (redisIdTokenTtl <= TOKEN_REFRESH_THRESHOLD_SECONDS || !redisIdToken) &&
    redisRefreshToken &&
    redisRefreshTokenTtl >= TOKEN_REFRESH_THRESHOLD_SECONDS
  ) {
    const outcome = await requestToken(
      `${config.bkash_base_url}/tokenized/checkout/token/refresh`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          username: config.bkash_userName,
          password: config.bkash_password,
        },
        body: JSON.stringify({
          app_key: config.bkash_api_key,
          app_secret: config.bkash_api_secret,
          refresh_token: redisRefreshToken,
        }),
      },
      'bkash.token.refresh',
    );

    const responseData = requireTokenData(
      outcome,
      'bkash refresh token not generate',
      'bkash refresh token response is invalid',
    );

    const tokens = readTokenPair(responseData, false);
    if (!tokens) {
      throw new AppError(500, 'bkash refresh token response is invalid');
    }

    await redisClient.set(ID_TOKEN_KEY, tokens.idToken, {
      expiration: { type: 'EX', value: ID_TOKEN_TTL_SECONDS },
    });

    // bKash may rotate the refresh token. Persist the new one under the same
    // key with the original long TTL; keep the old token when it is omitted.
    if (tokens.refreshToken) {
      await redisClient.set(REFRESH_TOKEN_KEY, tokens.refreshToken, {
        expiration: { type: 'EX', value: REFRESH_TOKEN_TTL_SECONDS },
      });
    }

    return tokens.idToken;
  }

  if (redisIdToken && redisIdTokenTtl > TOKEN_REFRESH_THRESHOLD_SECONDS) {
    return redisIdToken;
  }

  const outcome = await requestToken(
    `${config.bkash_base_url}/tokenized/checkout/token/grant`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        username: config.bkash_userName,
        password: config.bkash_password,
      },
      body: JSON.stringify({
        app_key: config.bkash_api_key,
        app_secret: config.bkash_api_secret,
      }),
    },
    'bkash.token.grant',
  );

  const responseData = requireTokenData(
    outcome,
    'bkash grant token not generate',
    'bkash grant token response is invalid',
  );

  const tokens = readTokenPair(responseData);
  if (!tokens?.refreshToken) {
    throw new AppError(500, 'bkash grant token response is invalid');
  }

  await redisClient.set(ID_TOKEN_KEY, tokens.idToken, {
    expiration: { type: 'EX', value: ID_TOKEN_TTL_SECONDS },
  });

  await redisClient.set(REFRESH_TOKEN_KEY, tokens.refreshToken, {
    expiration: { type: 'EX', value: REFRESH_TOKEN_TTL_SECONDS },
  });

  return tokens.idToken;
};

export const getGrantToken = async (): Promise<string> =>
  withSingleFlight('bkash:token', async () => {
    const lock = await acquireTokenLock();

    if (!lock) {
      const cachedToken = await readCachedIdToken();
      if (cachedToken) return cachedToken;
      throw new AppError(503, 'bkash token refresh is busy');
    }

    try {
      return await resolveToken();
    } finally {
      await lock.release();
    }
  });
