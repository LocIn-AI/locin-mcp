// End-to-end smoke test: starts the built server over stdio, lists its tools and calls list_projects.
//
//   npm run build
//   LOCIN_API_KEY=lk_... [LOCIN_API_BASE_URL=http://localhost:5050] npm run smoke
//
// Only read-only calls are made. Exit code 0 means the server answered and list_projects succeeded.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

if (!process.env.LOCIN_API_KEY) {
  console.error('Set LOCIN_API_KEY (and optionally LOCIN_API_BASE_URL) first.');
  process.exit(2);
}

const serverPath = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const env = { ...getDefaultEnvironment(), LOCIN_API_KEY: process.env.LOCIN_API_KEY };
if (process.env.LOCIN_API_BASE_URL) env.LOCIN_API_BASE_URL = process.env.LOCIN_API_BASE_URL;

const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env, stderr: 'inherit' });
const client = new Client({ name: 'locin-mcp-smoke', version: '0.0.0' });

try {
  await client.connect(transport);
  const info = client.getServerVersion();
  console.log(`server: ${info?.name} ${info?.version}`);

  const { tools } = await client.listTools();
  console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(', ')}`);

  const result = await client.callTool({ name: 'list_projects', arguments: {} });
  const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '';
  if (result.isError) {
    console.error(`list_projects returned an error: ${text}`);
    process.exitCode = 1;
  } else {
    const { projects } = JSON.parse(text);
    console.log(`list_projects: ${projects.length} project(s)`);
    for (const p of projects.slice(0, 10)) console.log(`  ${p.id}  ${p.name}  (${p.strings ?? '?'} strings)`);
  }
} catch (err) {
  console.error(`smoke test failed: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => undefined);
}
