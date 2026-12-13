import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('requires LOCIN_API_KEY with a clear message', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/LOCIN_API_KEY is not set/);
    expect(() => loadConfig({})).toThrow(/Settings > Developer/);
  });

  it('rejects a value that is not a LocIn key', () => {
    expect(() => loadConfig({ LOCIN_API_KEY: 'sk-123' })).toThrow(/start with "lk_"/);
  });

  it('defaults to the production API', () => {
    expect(loadConfig({ LOCIN_API_KEY: 'lk_x' }).apiUrl).toBe('https://api.locin.dev/api/v1');
  });

  it('accepts a base URL with or without /api/v1', () => {
    expect(loadConfig({ LOCIN_API_KEY: 'lk_x', LOCIN_API_BASE_URL: 'http://localhost:5050/' }).apiUrl).toBe(
      'http://localhost:5050/api/v1',
    );
    expect(loadConfig({ LOCIN_API_KEY: 'lk_x', LOCIN_API_BASE_URL: 'https://api.locin.dev/api/v1' }).apiUrl).toBe(
      'https://api.locin.dev/api/v1',
    );
  });

  it('rejects an invalid base URL', () => {
    expect(() => loadConfig({ LOCIN_API_KEY: 'lk_x', LOCIN_API_BASE_URL: 'not a url' })).toThrow(/not a valid URL/);
  });
});
