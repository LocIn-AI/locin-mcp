import { describe, expect, it, vi } from 'vitest';
import { LocinApiError, LocinClient, LocinNetworkError } from '../src/client.js';
import { config, mockFetch, noSleep, requestOf } from './helpers.js';

/** Resolves with the error a promise rejects with. */
const rejection = (p: Promise<unknown>): Promise<any> => p.then(() => { throw new Error('expected a rejection'); }, (e) => e);

const make = (fetchImpl: ReturnType<typeof mockFetch>, maxRetryWaitMs?: number) =>
  new LocinClient(config, { fetch: fetchImpl as unknown as typeof fetch, sleep: noSleep, maxRetryWaitMs });

describe('LocinClient', () => {
  it('sends the key, the user agent, the query and a JSON body', async () => {
    const f = mockFetch({ body: { ok: true } }, { status: 201, body: { jobId: 'a' } });
    const c = make(f);
    expect(await c.get('/projects/1/strings', { query: { page: 2, search: 'cart', status: undefined } })).toEqual({ ok: true });
    const r = requestOf(f);
    expect(r.url).toBe('https://api.test/api/v1/projects/1/strings?page=2&search=cart');
    expect(r.headers['X-API-Key']).toBe('lk_test');
    expect(r.headers['User-Agent']).toMatch(/^locin-mcp\/\d+\.\d+\.\d+$/);

    await c.post('/projects/1/translate/batch', { body: { languages: ['de'] } });
    const p = requestOf(f, 1);
    expect(p.method).toBe('POST');
    expect(p.headers['Content-Type']).toBe('application/json');
    expect(p.body).toEqual({ languages: ['de'] });
  });

  it('returns null for an empty body (204)', async () => {
    const f = mockFetch({ status: 204 });
    expect(await make(f).get('/x')).toBeNull();
  });

  it('turns an error body into LocinApiError, joining validation messages', async () => {
    const f = mockFetch({ status: 400, body: { message: ['name must be a string', 'name too short'], error: 'Bad Request', statusCode: 400 } });
    const err = await rejection(make(f).post('/projects', { body: {} }));
    expect(err).toBeInstanceOf(LocinApiError);
    expect(err.status).toBe(400);
    expect(err.serverMessage).toBe('name must be a string; name too short');
  });

  it('waits for Retry-After once on 429 and retries', async () => {
    const f = mockFetch(
      { status: 429, body: { statusCode: 429, message: 'Too many requests' }, headers: { 'Retry-After-short': '1', 'Retry-After-long': '3' } },
      { body: [] },
    );
    const before = noSleep.mock.calls.length;
    expect(await make(f).get('/projects')).toEqual([]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(noSleep.mock.calls.at(-1)).toEqual([3000]);
    expect(noSleep.mock.calls.length).toBe(before + 1);
  });

  it('cancels promptly during a rate-limit backoff without retrying', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const f = mockFetch({ status: 429, headers: { 'Retry-After': '30' } }, { body: [] });
      const client = new LocinClient(config, { fetch: f as unknown as typeof fetch });
      const pending = rejection(client.get('/projects', { signal: controller.signal }));
      await vi.advanceTimersByTimeAsync(0);
      expect(f).toHaveBeenCalledTimes(1);
      controller.abort();
      // Give the rejection handlers a chance to run without advancing the retry timer.
      await vi.advanceTimersByTimeAsync(0);
      const settled = await Promise.race([pending, Promise.resolve('still pending')]);
      expect(settled).toBeInstanceOf(LocinNetworkError);
      expect(settled.message).toBe('The request was cancelled.');
      expect(f).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still retries after the requested delay when the signal remains active', async () => {
    vi.useFakeTimers();
    try {
      const f = mockFetch({ status: 429, headers: { 'Retry-After': '2' } }, { body: [] });
      const client = new LocinClient(config, { fetch: f as unknown as typeof fetch });
      const pending = client.get('/projects', { signal: new AbortController().signal });
      await vi.advanceTimersByTimeAsync(1999);
      expect(f).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual([]);
      expect(f).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after the second 429 and reports the wait', async () => {
    const r429 = { status: 429, body: { statusCode: 429, message: 'Too many requests' }, headers: { 'Retry-After-short': '2' } };
    const f = mockFetch(r429, r429);
    const err = await rejection(make(f).get('/projects'));
    expect(f).toHaveBeenCalledTimes(2);
    expect(err).toBeInstanceOf(LocinApiError);
    expect(err.status).toBe(429);
    expect(err.retryAfterSeconds).toBe(2);
  });

  it('does not wait out a 429 longer than maxRetryWaitMs', async () => {
    const f = mockFetch({ status: 429, body: { statusCode: 429, message: 'slow down' }, headers: { 'Retry-After-long': '120' } });
    const err = await rejection(make(f, 60_000).get('/projects'));
    expect(f).toHaveBeenCalledTimes(1);
    expect(err.retryAfterSeconds).toBe(120);
  });

  it('wraps connection failures in LocinNetworkError', async () => {
    const f = (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    const err = await rejection(new LocinClient(config, { fetch: f }).get('/projects'));
    expect(err).toBeInstanceOf(LocinNetworkError);
    expect(err.message).toContain('ECONNREFUSED');
  });
});
