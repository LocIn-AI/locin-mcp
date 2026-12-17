import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src/worker.js';

const key = 'lk_' + 'a'.repeat(40);
function rpc(method: string, params = {}, token = key, origin?: string) {
  return worker.fetch(new Request('https://mcp.locin.dev/mcp', {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }), ...(origin && { Origin: origin }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
}

afterEach(() => vi.unstubAllGlobals());

it('rejects missing credentials, cross-origin requests and revoked keys before discovery', async () => {
  const api = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', api);
  expect((await rpc('tools/list', {}, '')).status).toBe(401);
  expect((await rpc('tools/list', {}, key, 'https://untrusted.example')).status).toBe(403);
  expect(api).not.toHaveBeenCalled();
  expect((await rpc('tools/list')).status).toBe(401);
  expect(api).toHaveBeenCalledOnce();
});

it('keeps concurrent calls isolated and forwards credentials only to the LocIn API', async () => {
  const other = 'lk_' + 'b'.repeat(40);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url).toBe('https://api.locin.dev/api/v1/projects');
    expect(init.redirect).toBe('error');
    const auth = new Headers(init.headers).get('X-API-Key');
    if (init.method === 'HEAD') return new Response(null);
    return Response.json([{ id: 1, name: auth === key ? 'First' : 'Second' }]);
  });
  const results = await Promise.all([key, other].map(async token => {
    const res = await rpc('tools/call', { name: 'list_projects', arguments: {} }, token);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.has('Mcp-Session-Id')).toBe(false);
    return JSON.parse(JSON.parse(await res.text()).result.content[0].text).projects[0].name;
  }));
  expect(results).toEqual(['First', 'Second']);
});

it('allows inline transfers but rejects all local file arguments before executing a tool', async () => {
  const api = vi.fn().mockResolvedValue(new Response(null));
  vi.stubGlobal('fetch', api);
  const { result } = JSON.parse(await (await rpc('tools/list')).text());
  const schemas = Object.fromEntries(result.tools.map((t: { name: string; inputSchema: unknown }) => [t.name, t.inputSchema]));
  expect(schemas.upload_file.required).toContain('content');
  expect(schemas.translate_document.required).toContain('contentBase64');
  const cases = {
    upload_file: { path: '/tmp/test', content: '{}', format: 'json' },
    translate_document: { path: '/tmp/test', filename: 'x.txt', contentBase64: 'YQ==', languages: ['tr'] },
    export_project: { outputDir: '/tmp', overwrite: true },
    download_document: { outputDir: '/tmp', language: 'de', documentId: 'b7655432-dead-4eef-8bad-facadaaaabbb' },
  };
  for (const [name, args] of Object.entries(cases)) {
    for (const field of ['path', 'outputDir', 'overwrite']) expect(schemas[name].properties).not.toHaveProperty(field);
    const res = await rpc('tools/call', { name, arguments: { projectId: 1, ...args } });
    expect(await res.json()).toMatchObject({ result: { isError: true } });
  }
  expect(api.mock.calls.every(([, init]) => init.method === 'HEAD')).toBe(true);
});
