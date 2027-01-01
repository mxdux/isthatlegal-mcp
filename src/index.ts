#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { createMcpServer } from './mcp-server.js';
import { IsThatLegalService } from './service.js';
import { SERVER_NAME, VERSION } from './version.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const service = new IsThatLegalService(config);
  const server = createMcpServer(service, {
    onError: (error, context) => {
      console.error(`[${SERVER_NAME}] ${context}:`, error);
    },
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[${SERVER_NAME}] v${VERSION} ready on stdio (upstream ${config.fetchBaseUrl}, citations ${config.publicBaseUrl})`,
  );
  // The MCP client owns this process's lifetime. When it closes stdin, exit
  // cleanly; no state needs flushing because caches are in-memory only.
  process.stdin.once('end', () => process.exit(0));
  process.stdin.once('close', () => process.exit(0));
}

main().catch((error) => {
  console.error(`[${SERVER_NAME}] fatal startup error:`, error instanceof Error ? error.message : error);
  process.exit(1);
});
