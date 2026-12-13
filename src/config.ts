export const DEFAULT_API_BASE_URL = 'https://api.locin.dev';
export const API_PREFIX = '/api/v1';
const DEFAULT_TIMEOUT_MS = 30_000;

export interface Config {
  apiKey: string;
  /** Origin plus /api/v1, without a trailing slash. */
  apiUrl: string;
  timeoutMs: number;
}

export class ConfigError extends Error {}

/** Reads the same variables as the LocIn CLI: LOCIN_API_KEY, LOCIN_API_BASE_URL, LOCIN_HTTP_TIMEOUT_MS. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = (env.LOCIN_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new ConfigError(
      'LOCIN_API_KEY is not set. Create an API key at https://app.locin.dev (Settings > Developer) ' +
        'and pass it to the server, for example: claude mcp add locin -e LOCIN_API_KEY=lk_... -- npx -y locin-mcp',
    );
  }
  if (!apiKey.startsWith('lk_')) {
    throw new ConfigError('LOCIN_API_KEY does not look like a LocIn API key. Keys start with "lk_".');
  }

  const rawBase = (env.LOCIN_API_BASE_URL ?? '').trim() || DEFAULT_API_BASE_URL;
  let base: URL;
  try {
    base = new URL(rawBase);
  } catch {
    throw new ConfigError(`LOCIN_API_BASE_URL is not a valid URL: ${rawBase}`);
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new ConfigError(`LOCIN_API_BASE_URL must use http or https: ${rawBase}`);
  }
  // Accept both https://api.locin.dev and https://api.locin.dev/api/v1.
  let path = base.pathname.replace(/\/+$/, '');
  if (!path.endsWith(API_PREFIX)) path += API_PREFIX;

  const rawTimeout = Number(env.LOCIN_HTTP_TIMEOUT_MS ?? '');
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS;

  return { apiKey, apiUrl: `${base.origin}${path}`, timeoutMs };
}
