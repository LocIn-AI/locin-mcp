import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { connect, mockFetch, requestOf } from './helpers.js';

const scope403 = {
  status: 403,
  body: { message: 'API key missing required scopes: projects:write', error: 'Forbidden', statusCode: 403 },
};
const r429 = {
  status: 429,
  body: { statusCode: 429, message: 'Too many requests, slow down and retry.' },
  headers: { 'Retry-After-short': '1' },
};

describe('tool list', () => {
  it('marks read-only and destructive tools', async () => {
    const { client } = await connect(mockFetch());
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.list_projects?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_string?.annotations?.readOnlyHint).toBe(true);
    expect(byName.delete_strings?.annotations?.destructiveHint).toBe(true);
    expect(byName.upsert_strings?.annotations?.readOnlyHint).toBe(false);
    for (const t of tools) expect(t.description).toMatch(/Scopes?: /);
  });
});

describe('list_projects', () => {
  it('returns a compact project list', async () => {
    const f = mockFetch({
      body: [
        { id: 1, userId: 7, name: 'storefront', files: ['common'], toneProfile: { big: true }, _count: { strings: 248 }, isOwner: true, accessScope: 'EDIT', canEdit: true },
      ],
    });
    const { call } = await connect(f);
    const res = await call('list_projects');
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toEqual({
      projects: [{ id: 1, name: 'storefront', files: ['common'], strings: 248, isOwner: true, accessScope: 'EDIT', canEdit: true }],
    });
    expect(requestOf(f).url).toBe('https://api.test/api/v1/projects');
  });
});

describe('upsert_strings', () => {
  it('posts the strings to the bulk route', async () => {
    const f = mockFetch({ status: 201, body: { total: 1, created: 1, updated: 0 } });
    const { call } = await connect(f);
    const res = await call('upsert_strings', { projectId: 3, sourceLanguage: 'en', strings: [{ key: 'nav.home', text: 'Home', fileName: 'common' }] });
    expect(res.isError).toBe(false);
    const r = requestOf(f);
    expect(r.method).toBe('POST');
    expect(r.url).toBe('https://api.test/api/v1/projects/3/strings/bulk');
    expect(r.body).toEqual({ sourceLanguage: 'en', strings: [{ key: 'nav.home', text: 'Home', fileName: 'common' }] });
  });

  it('explains a missing scope (403) without a stack trace', async () => {
    const { call } = await connect(mockFetch(scope403));
    const res = await call('upsert_strings', { projectId: 3, strings: [{ key: 'a', text: 'b' }] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('does not have the scope this tool needs (projects:write)');
    expect(res.text).toContain('Settings > Developer');
    expect(res.text).not.toMatch(/\bat .+\.(ts|js):\d+/);
  });
});

describe('list_strings', () => {
  it('retries once on 429 and then succeeds', async () => {
    const f = mockFetch(r429, {
      body: {
        data: [{ id: 42, projectId: 1, parentId: 9, key: 'nav.home', sourceText: 'Home', sourceLanguage: 'en', fileName: 'common', context: null, translations: [{ id: 1, stringId: 42, language: 'es', translatedText: 'Inicio', verified: false, verificationStatus: 'UNCHECKED' }] }],
        meta: { total: 1, page: 1, limit: 25, totalPages: 1 },
      },
    });
    const { call } = await connect(f);
    const res = await call('list_strings', { projectId: 1, status: 'untranslated' });
    expect(res.isError).toBe(false);
    expect(f).toHaveBeenCalledTimes(2);
    expect(requestOf(f, 1).url).toBe('https://api.test/api/v1/projects/1/strings?status=untranslated&page=1&limit=25');
    const out = JSON.parse(res.text);
    expect(out.strings[0]).toEqual({
      id: 42, key: 'nav.home', fileName: 'common', sourceLanguage: 'en', sourceText: 'Home',
      translations: { es: { text: 'Inicio', verified: false, verificationStatus: 'UNCHECKED' } },
    });
    expect(out.total).toBe(1);
  });

  it('reports a 429 that persists after the retry', async () => {
    const { call } = await connect(mockFetch(r429, r429));
    const res = await call('list_strings', { projectId: 1 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('rate limit');
    expect(res.text).toContain('Wait 1 second');
  });
});

describe('get_project', () => {
  it('maps 404 to a hint about ids and access', async () => {
    const nf = { status: 404, body: { message: 'Project not found', error: 'Not Found', statusCode: 404 } };
    const { call } = await connect(mockFetch(nf, nf));
    const res = await call('get_project', { projectId: 999 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Not found (404): Project not found');
    expect(res.text).toContain('list_projects');
  });
});

describe('translate_strings', () => {
  const job = (status: string, current: number) => ({
    body: { id: '3f2b8c1e-7a4d-4e5f-9b6a-1c2d3e4f5a6b', projectId: 1, status, progress: { current, total: 2 }, scope: 'STRING_SELECTIVE', languages: ['de'], translationsCount: current },
  });

  it('starts a job and polls it until completed', async () => {
    const f = mockFetch({ status: 201, body: { jobId: '3f2b8c1e-7a4d-4e5f-9b6a-1c2d3e4f5a6b' } }, job('processing', 1), job('completed', 2));
    const { call } = await connect(f);
    const res = await call('translate_strings', { projectId: 1, languages: ['de'], stringIds: [42, 43] });
    expect(res.isError).toBe(false);
    expect(requestOf(f).body).toEqual({ languages: ['de'], stringIds: [42, 43] });
    expect(requestOf(f, 2).url).toBe('https://api.test/api/v1/jobs/3f2b8c1e-7a4d-4e5f-9b6a-1c2d3e4f5a6b');
    const out = JSON.parse(res.text);
    expect(out.status).toBe('completed');
    expect(out.translationsCount).toBe(2);
  });

  it('asks for exactly one of stringIds or fileNames before calling the API', async () => {
    const f = mockFetch();
    const { call } = await connect(f);
    const res = await call('translate_strings', { projectId: 1, languages: ['de'] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('exactly one of stringIds or fileNames');
    expect(f).not.toHaveBeenCalled();
  });

  it('passes a plan limit (403) through as a non-retryable error', async () => {
    const { call } = await connect(
      mockFetch({ status: 403, body: { message: 'Translation limit reached (200). Upgrade your plan for unlimited translations.', error: 'Forbidden', statusCode: 403 } }),
    );
    const res = await call('translate_strings', { projectId: 1, languages: ['de'], fileNames: ['common'] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Translation limit reached (200)');
    expect(res.text).toContain('Do not retry unchanged');
  });
});

describe('export_project', () => {
  it('unzips the export and returns the files inline', async () => {
    const zip = zipSync({ 'es/common.json': strToU8('{"nav.home":"Inicio"}'), 'de/common.json': strToU8('{"nav.home":"Startseite"}') });
    const f = mockFetch({ body: zip, headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="export_app.zip"' } });
    const { call } = await connect(f);
    const res = await call('export_project', { projectId: 1, languages: ['es', 'de'] });
    expect(res.isError).toBe(false);
    expect(requestOf(f).body).toEqual({ format: 'json', languages: ['es', 'de'] });
    const out = JSON.parse(res.text);
    expect(out.files.map((x: { path: string }) => x.path).sort()).toEqual(['de/common.json', 'es/common.json']);
    expect(out.files.find((x: { path: string }) => x.path === 'es/common.json').content).toBe('{"nav.home":"Inicio"}');
  });
});

const unknownParam = (name: string) => ({
  status: 400,
  body: { message: [`property ${name} should not exist`], error: 'Bad Request', statusCode: 400 },
});
const nestedRow = (id: number, key: string, fullKey: string | undefined, translations: unknown[] = []) => ({
  id, key, ...(fullKey ? { fullKey } : {}), sourceText: 'Cart', sourceLanguage: 'en', fileName: 'common', context: null, translations,
});
const page = (data: unknown[], totalPages = 1) => ({ body: { data, meta: { total: data.length, page: 1, limit: 100, totalPages } } });

describe('list_strings filters and full keys', () => {
  it('passes missingLanguage and verification filters to the API and shows full keys', async () => {
    const f = mockFetch(page([nestedRow(42, 'title', 'checkout.cart.title')]));
    const { call } = await connect(f);
    const res = await call('list_strings', { projectId: 1, missingLanguage: 'de', verificationStatus: 'FAILED', verificationLanguage: 'fr' });
    expect(res.isError).toBe(false);
    expect(requestOf(f).url).toBe(
      'https://api.test/api/v1/projects/1/strings?missingLanguage=de&verificationStatus=FAILED&verificationLanguage=fr&page=1&limit=25',
    );
    const out = JSON.parse(res.text);
    expect(out.strings[0].key).toBe('checkout.cart.title');
    expect(out.keyNote).toBeUndefined();
  });

  it('filters locally on an older API that rejects missingLanguage, and remembers it', async () => {
    const de = { language: 'de', translatedText: 'Warenkorb', verificationStatus: 'PASSED' };
    const blank = { language: 'de', translatedText: '  ', verificationStatus: 'UNCHECKED' };
    const rows = [
      nestedRow(1, 'title', undefined, [de]),
      nestedRow(2, 'empty', undefined, [blank]),
      nestedRow(3, 'nav.home', undefined, []),
      { ...nestedRow(4, 'source.de', undefined, []), sourceLanguage: 'de' },
    ];
    const f = mockFetch(unknownParam('missingLanguage'), page(rows), page(rows));
    const { call } = await connect(f);
    const res = await call('list_strings', { projectId: 1, fileName: 'common', missingLanguage: 'de' });
    expect(res.isError).toBe(false);
    expect(requestOf(f, 1).url).toBe('https://api.test/api/v1/projects/1/strings?fileName=common&page=1&limit=100');
    const out = JSON.parse(res.text);
    expect(out.strings.map((s: { id: number }) => s.id)).toEqual([2, 3]);
    expect(out.total).toBe(2);
    expect(out.note).toContain('filtered here');
    expect(out.keyNote).toContain('last segment');

    // The second call goes straight to the local filter.
    await call('list_strings', { projectId: 1, missingLanguage: 'de' });
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('says when the local filter only saw part of the project', async () => {
    const full = Array.from({ length: 100 }, (_, i) => nestedRow(i + 1, `k${i}`, undefined, []));
    const replies = [unknownParam('missingLanguage'), ...Array.from({ length: 10 }, () => ({ body: { data: full, meta: { total: 5000, page: 1, limit: 100, totalPages: 50 } } }))];
    const { call } = await connect(mockFetch(...replies));
    const out = JSON.parse((await call('list_strings', { projectId: 1, missingLanguage: 'de', limit: 10 })).text);
    expect(out.note).toContain('only the newest 1000 of 5000');
    expect(out.strings).toHaveLength(10);
  });
});

describe('get_string', () => {
  it('looks a nested key up by its full key in one request', async () => {
    const f = mockFetch(page([nestedRow(42, 'title', 'checkout.cart.title')]));
    const { call } = await connect(f);
    const res = await call('get_string', { projectId: 1, key: 'checkout.cart.title', fileName: 'common' });
    expect(res.isError).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
    expect(requestOf(f).url).toBe('https://api.test/api/v1/projects/1/strings?key=checkout.cart.title&fileName=common&limit=100');
    const out = JSON.parse(res.text);
    expect(out.matchedOn).toBe('checkout.cart.title');
    expect(out.strings[0]).toMatchObject({ id: 42, key: 'checkout.cart.title' });
  });

  it('says so when no string has the key', async () => {
    const { call } = await connect(mockFetch(page([])));
    const res = await call('get_string', { projectId: 1, key: 'missing.key' });
    expect(res.text).toContain('No string with key "missing.key"');
  });

  it('falls back to keyPrefix and the last segment on an older API', async () => {
    const f = mockFetch(unknownParam('key'), page([]), page([nestedRow(42, 'title', undefined)]));
    const { call } = await connect(f);
    const res = await call('get_string', { projectId: 1, key: 'checkout.cart.title' });
    expect(res.isError).toBe(false);
    expect(requestOf(f, 1).url).toContain('keyPrefix=checkout.cart.title');
    expect(requestOf(f, 2).url).toContain('keyPrefix=title');
    const out = JSON.parse(res.text);
    expect(out.matchedOn).toBe('title');
    expect(out.note).toContain('last segment');
  });

  it('does not hide other 400s behind the fallback', async () => {
    const bad = { status: 400, body: { message: ['fileName must be a string'], error: 'Bad Request', statusCode: 400 } };
    const { call } = await connect(mockFetch(bad));
    const res = await call('get_string', { projectId: 1, key: 'a' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('fileName must be a string');
  });
});

describe('upsert_strings description', () => {
  it('no longer warns about flat copies of nested keys', async () => {
    const { client } = await connect(mockFetch());
    const { tools } = await client.listTools();
    const upsert = tools.find((t) => t.name === 'upsert_strings');
    expect(upsert?.description).toContain('nested');
    expect(upsert?.description).not.toContain('flat copy');
  });
});
