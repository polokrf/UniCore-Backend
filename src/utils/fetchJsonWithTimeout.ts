/**
 * Safe fetch wrapper for external JSON calls.
 *
 * This utility deliberately does not log anything: it receives `init`, which
 * may contain credentials, and returns raw response data. Call sites should
 * log structured outcomes only (`operation`, kind, status, durationMs) and
 * must never log headers, request bodies or response bodies.
 */
export const DEFAULT_BKASH_TIMEOUT_MS = 30_000;

type FetchJsonMeta = {
  operation: string;
  durationMs: number;
};

export type FetchJsonOutcome<T> =
  | (FetchJsonMeta & { kind: 'ok'; status: number; data: T })
  | (FetchJsonMeta & {
      kind: 'http';
      status: number;
      data: unknown | null;
      invalidJson: boolean;
    })
  | (FetchJsonMeta & { kind: 'invalid_json'; status: number })
  | (FetchJsonMeta & { kind: 'timeout'; timeoutMs: number })
  | (FetchJsonMeta & { kind: 'network' });

export interface FetchJsonWithTimeoutOptions {
  timeoutMs?: number;
  operation?: string;
  signal?: AbortSignal;
}

type AbortReason = 'timeout' | 'external';

const resolveTimeoutMs = (value?: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_BKASH_TIMEOUT_MS;

export const fetchJsonWithTimeout = async <T = unknown>(
  url: string | URL,
  init: RequestInit,
  options: FetchJsonWithTimeoutOptions = {},
): Promise<FetchJsonOutcome<T>> => {
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const operation = options.operation?.trim() || 'bkash_request';
  const startedAt = Date.now();

  const meta = (): FetchJsonMeta => ({
    operation,
    durationMs: Date.now() - startedAt,
  });

  const externalSignals = Array.from(
    new Set([init.signal, options.signal].filter(Boolean)),
  ) as AbortSignal[];

  if (externalSignals.some((signal) => signal.aborted)) {
    return { ...meta(), kind: 'network' };
  }

  const controller = new AbortController();
  let abortReason: AbortReason | null = null;

  const abort = (reason: AbortReason) => {
    if (!abortReason) abortReason = reason;
    controller.abort();
  };

  const timer = setTimeout(() => abort('timeout'), timeoutMs);

  const abortListeners: Array<{
    signal: AbortSignal;
    listener: () => void;
  }> = [];

  const abortedOutcome = (): FetchJsonOutcome<T> =>
    abortReason === 'timeout'
      ? { ...meta(), kind: 'timeout', timeoutMs }
      : { ...meta(), kind: 'network' };

  try {
    for (const signal of externalSignals) {
      const listener = () => abort('external');
      signal.addEventListener('abort', listener, { once: true });
      abortListeners.push({ signal, listener });

      // Covers an abort between the pre-check above and listener registration.
      if (signal.aborted) abort('external');
    }

    if (abortReason) return abortedOutcome();

    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });

    const text = await response.text();

    let data: unknown = null;
    let invalidJson = text.length === 0;

    if (!invalidJson) {
      try {
        data = JSON.parse(text);
        invalidJson = data === null;
      } catch {
        invalidJson = true;
      }
    }

    // The timer stays active through body read and JSON parsing. If it fired
    // at any point during that work, do not return an ok/http outcome.
    if (abortReason) return abortedOutcome();

    if (!response.ok) {
      return {
        ...meta(),
        kind: 'http',
        status: response.status,
        data,
        invalidJson,
      };
    }

    if (invalidJson) {
      return {
        ...meta(),
        kind: 'invalid_json',
        status: response.status,
      };
    }

    return {
      ...meta(),
      kind: 'ok',
      status: response.status,
      data: data as T,
    };
  } catch {
    return abortedOutcome();
  } finally {
    for (const { signal, listener } of abortListeners) {
      signal.removeEventListener('abort', listener);
    }
    clearTimeout(timer);
  }
};
