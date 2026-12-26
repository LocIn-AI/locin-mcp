import type { Config } from './config.js';
import { VERSION } from './version.js';

export type QueryValue = string | number | boolean | undefined | null;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** Sent as multipart/form-data in place of a JSON body. */
  form?: FormData;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface BinaryResponse {
  data: Uint8Array;
  contentType: string;
  filename: string | null;
}

/** An HTTP error answered by the LocIn API. */
export class LocinApiError extends Error {
  constructor(
    readonly status: number,
    /** The API's own message; validation errors are joined with "; ". */
    readonly serverMessage: string,
    readonly method: string,
    readonly path: string,
    /** Seconds to wait, from the Retry-After-short/long headers of a 429. */
    readonly retryAfterSeconds?: number,
  ) {
    super(`${method} ${path} failed with ${status}: ${serverMessage}`);
    this.name = 'LocinApiError';
  }
}

/** The request never got an HTTP answer: DNS, refused connection, timeout. */
export class LocinNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocinNetworkError';
  }
}

export interface ClientDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A 429 asking to wait longer than this is returned as an error, not waited out. */
  maxRetryWaitMs?: number;
}

const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const cancelled = () => new LocinNetworkError('The request was cancelled.');
  if (signal?.aborted) {
    reject(cancelled());
    return;
  }
  const onAbort = () => {
    clearTimeout(timer);
    reject(cancelled());
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

export class LocinClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly maxRetryWaitMs: number;

  constructor(
    private readonly config: Config,
    deps: ClientDeps = {},
  ) {
    this.fetchImpl = deps.fetch ?? globalThis.fetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.maxRetryWaitMs = deps.maxRetryWaitMs ?? 60_000;
  }

  get apiUrl(): string {
    return this.config.apiUrl;
  }

  get<T>(path: string, opts?: RequestOptions) {
    return this.json<T>('GET', path, opts);
  }
  post<T>(path: string, opts?: RequestOptions) {
    return this.json<T>('POST', path, opts);
  }
  put<T>(path: string, opts?: RequestOptions) {
    return this.json<T>('PUT', path, opts);
  }
  patch<T>(path: string, opts?: RequestOptions) {
    return this.json<T>('PATCH', path, opts);
  }

  async json<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await this.send(method, path, opts);
    const text = await res.text();
    if (!text) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  async binary(method: string, path: string, opts: RequestOptions = {}): Promise<BinaryResponse> {
    const res = await this.send(method, path, opts);
    const data = new Uint8Array(await res.arrayBuffer());
    const disposition = res.headers.get('content-disposition') ?? '';
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    return {
      data,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      filename: match?.[1] ?? null,
    };
  }

  /** Sends the request; on 429 waits for Retry-After once and tries again. Throws on any non-2xx. */
  private async send(method: string, path: string, opts: RequestOptions): Promise<Response> {
    const url = this.buildUrl(path, opts.query);
    let res = await this.fetchOnce(method, url, opts);
    if (res.status === 429) {
      const wait = retryAfterSeconds(res.headers);
      if (wait * 1000 <= this.maxRetryWaitMs) {
        await res.body?.cancel().catch(() => undefined);
        if (opts.signal) {
          await this.sleep(wait * 1000, opts.signal);
          if (opts.signal.aborted) throw new LocinNetworkError('The request was cancelled.');
        } else {
          await this.sleep(wait * 1000);
        }
        res = await this.fetchOnce(method, url, opts);
      }
    }
    if (!res.ok) {
      const message = await readErrorMessage(res);
      throw new LocinApiError(
        res.status,
        message,
        method,
        path,
        res.status === 429 ? retryAfterSeconds(res.headers) : undefined,
      );
    }
    return res;
  }

  private async fetchOnce(method: string, url: string, opts: RequestOptions): Promise<Response> {
    const headers: Record<string, string> = {
      'X-API-Key': this.config.apiKey,
      'User-Agent': `locin-mcp/${VERSION}`,
      Accept: 'application/json, */*',
    };
    let body: string | FormData | undefined = opts.form;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.config.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    try {
      return await this.fetchImpl(url, { method, headers, body, signal });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      if (e.name === 'TimeoutError') {
        throw new LocinNetworkError(
          `LocIn did not answer within ${Math.round((opts.timeoutMs ?? this.config.timeoutMs) / 1000)} seconds (${method} ${url}).`,
        );
      }
      if (e.name === 'AbortError') throw new LocinNetworkError('The request was cancelled.');
      const code = e.cause?.code ? ` (${e.cause.code})` : '';
      throw new LocinNetworkError(`Could not reach the LocIn API at ${this.config.apiUrl}${code}.`);
    }
  }

  private buildUrl(path: string, query?: Record<string, QueryValue>): string {
    const url = new URL(this.config.apiUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }
}

/** The throttler sends Retry-After-short and/or Retry-After-long (seconds); plain Retry-After is a fallback. */
export function retryAfterSeconds(headers: Headers): number {
  const values = ['retry-after-short', 'retry-after-long', 'retry-after']
    .map((name) => Number(headers.get(name)))
    .filter((n) => Number.isFinite(n) && n > 0);
  return values.length ? Math.ceil(Math.max(...values)) : 1;
}

async function readErrorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  if (!text) return res.statusText || `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    const msg = parsed.message;
    if (Array.isArray(msg)) return msg.map(String).join('; ');
    if (typeof msg === 'string' && msg) return msg;
    if (typeof parsed.error === 'string') return parsed.error;
  } catch {
    // not JSON
  }
  return text.slice(0, 500);
}
