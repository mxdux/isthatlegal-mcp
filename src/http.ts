#!/usr/bin/env node
import { loadConfig } from './config.js';
import { startHttpServer } from './http-server.js';
import { SERVER_NAME } from './version.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const running = await startHttpServer({ config });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[${SERVER_NAME}] ${signal} received; shutting down`);
    try {
      await running.close();
      process.exit(0);
    } catch (error) {
      console.error(`[${SERVER_NAME}] shutdown error:`, error);
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`[${SERVER_NAME}] fatal startup error:`, error instanceof Error ? error.message : error);
  process.exit(1);
});
