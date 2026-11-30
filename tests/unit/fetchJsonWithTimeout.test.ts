import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchJsonWithTimeout } from '../../src/utils/fetchJsonWithTimeout';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchJsonWithTimeout', () => {
  it('returns parsed JSON for a successful response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchJsonWithTimeout<{ ok: boolean }>(
      'http://example.test/data',
      { method: 'GET' },
      { operation: 'unit.success', timeoutMs: 500 },
    );

    expect(result).toMatchObject({
      kind: 'ok',
      status: 200,
      data: { ok: true },
      operation: 'unit.success',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('returns the HTTP status and body for non-2xx responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ message: 'nope' }, 502)),
    );

    const result = await fetchJsonWithTimeout(
      'http://example.test/data',
      {},
      { operation: 'unit.http' },
    );

    expect(result).toMatchObject({
      kind: 'http',
      status: 502,
      data: { message: 'nope' },
      invalidJson: false,
    });
  });

  it('reports invalid JSON separately from a valid JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('not-json', { status: 200 })),
    );

    const result = await fetchJsonWithTimeout(
      'http://example.test/data',
      {},
      { operation: 'unit.invalid-json' },
    );

    expect(result).toMatchObject({ kind: 'invalid_json', status: 200 });
  });

  it('reports a network failure when fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));

    const result = await fetchJsonWithTimeout(
      'http://example.test/data',
      {},
      { operation: 'unit.network' },
    );

    expect(result.kind).toBe('network');
  });

  it('aborts a slow request and reports a timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string | URL, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(new Error('aborted')),
            );
          }),
      ),
    );

    const result = await fetchJsonWithTimeout(
      'http://example.test/data',
      {},
      { operation: 'unit.timeout', timeoutMs: 10 },
    );

    expect(result).toMatchObject({
      kind: 'timeout',
      timeoutMs: 10,
      operation: 'unit.timeout',
    });
  });

  it('honours an externally aborted signal without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();

    const result = await fetchJsonWithTimeout(
      'http://example.test/data',
      { signal: controller.signal },
      { operation: 'unit.external-abort' },
    );

    expect(result.kind).toBe('network');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
