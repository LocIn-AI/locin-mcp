import { vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { LocinClient } from '../src/client.js';
import type { Config } from '../src/config.js';
import { createServer } from '../src/server.js';

export const config: Config = { apiKey: 'lk_test', apiUrl: 'https://api.test/api/v1', timeoutMs: 5000 };

export interface MockReply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A fetch that answers from a queue, keyed by nothing: replies are used in call order. */
export function mockFetch(...replies: MockReply[]) {
  const queue = [...replies];
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const r = queue.shift();
    if (!r) throw new Error('mockFetch: no reply left');
    const status = r.status ?? 200;
    const body =
      r.body === undefined || status === 204
        ? null
        : typeof r.body === 'string' || r.body instanceof Uint8Array
          ? r.body
          : JSON.stringify(r.body);
    return new Response(body as ConstructorParameters<typeof Response>[0], {
      status,
      headers: { 'content-type': 'application/json', ...r.headers },
    });
  });
}

export const noSleep = vi.fn(async () => undefined);

/** Connects an MCP client to the server in memory, with the given mocked fetch behind the LocIn client. */
export async function connect(fetchImpl: ReturnType<typeof mockFetch>) {
  const api = new LocinClient(config, { fetch: fetchImpl as unknown as typeof fetch, sleep: noSleep });
  const server = createServer(api, { sleep: noSleep });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = res.content[0];
    return { isError: !!res.isError, text: first?.type === 'text' ? first.text : '' };
  };
  return { client, call };
}

export function requestOf(fetchImpl: ReturnType<typeof mockFetch>, index = 0) {
  const [url, init] = fetchImpl.mock.calls[index]!;
  return {
    url: String(url),
    method: init?.method,
    headers: init?.headers as Record<string, string>,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  };
}
