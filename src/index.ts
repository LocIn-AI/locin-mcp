import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { LocinClient } from './client.js';
import { ConfigError, loadConfig } from './config.js';
import { createServer } from './server.js';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      // stdout carries the MCP protocol, so diagnostics go to stderr.
      console.error(`locin-mcp: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const server = createServer(new LocinClient(config));
  await server.connect(new StdioServerTransport());
  console.error(`locin-mcp: connected, using ${config.apiUrl}`);
}

main().catch((err: unknown) => {
  console.error(`locin-mcp: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
