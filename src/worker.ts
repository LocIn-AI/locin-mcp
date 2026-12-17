import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { LocinClient } from './client.js';
import { loadConfig } from './config.js';
import { createServer } from './server.js';
import { VERSION } from './version.js';

function failure(status: number, message: string, headers: Record<string, string> = {}) {
  return Response.json(
    { jsonrpc: '2.0', error: { code: -32000, message }, id: null },
    { status, headers: { 'Cache-Control': 'no-store', ...headers } },
  );
}

function unauthorized() {
  return failure(401, 'Use a LocIn API key as a Bearer token.', { 'WWW-Authenticate': 'Bearer realm="LocIn"' });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') {
      return Response.json({
        name: 'LocIn', version: VERSION, transport: 'streamable-http',
        endpoint: 'https://mcp.locin.dev/mcp', documentation: 'https://locin.dev/guides/mcp-server',
        authentication: 'Authorization: Bearer <LocIn API key> (requires projects:read)',
      });
    }
    if (url.pathname !== '/mcp') return new Response(null, { status: 404 });
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin) return failure(403, 'Origin not allowed.');
    if (request.method !== 'POST') return failure(405, 'Use POST for stateless MCP.', { Allow: 'POST' });
    const key = /^Bearer (lk_[A-Za-z0-9_-]{40})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
    if (!key) return unauthorized();

    // Validate even discovery requests. Never reuse a key, server or transport across requests.
    const config = loadConfig({ LOCIN_API_KEY: key });
    const check = await fetch(`${config.apiUrl}/projects`, {
      method: 'HEAD', headers: { 'X-API-Key': key }, redirect: 'error', signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (check?.status === 401) return unauthorized();
    if (check?.status === 403) return failure(403, 'This key needs projects:read.');
    if (check?.status === 429) return failure(429, 'LocIn rate limit reached.', {
      'Retry-After': check.headers.get('Retry-After') ?? '1',
    });
    if (!check?.ok) return failure(502, 'Could not verify the key with LocIn.');

    const client = new LocinClient(config, { fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }) });
    const server = createServer(client, { localFiles: false });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 12 * 1024 * 1024,
    });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request);
      response.headers.set('Cache-Control', 'no-store');
      return response;
    } finally {
      await server.close();
    }
  },
};
