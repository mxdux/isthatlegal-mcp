import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AppConfig } from './config.js';
import { createHttpApp } from './http-app.js';
import { IsThatLegalService } from './service.js';
import { SERVER_NAME } from './version.js';

export interface StartHttpServerOptions {
  config: AppConfig;
  service?: IsThatLegalService;
  onError?: (error: unknown, context: string) => void;
  silent?: boolean;
}

export interface RunningHttpServer {
  server: Server;
  service: IsThatLegalService;
  url: string;
  port: number;
  close: () => Promise<void>;
}

export async function startHttpServer(options: StartHttpServerOptions): Promise<RunningHttpServer> {
  const { config, silent = false } = options;
  const service = options.service ?? new IsThatLegalService(config);
  const onError =
    options.onError ??
    ((error, context) => {
      console.error(`[${SERVER_NAME}] ${context}:`, error);
    });
  const app = createHttpApp({ service, config, onError });
  const server = createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.httpPort, config.httpHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | string | null;
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('HTTP server did not bind to a TCP port.');
  }
  const urlHost = config.httpHost === '0.0.0.0' || config.httpHost === '::' ? '127.0.0.1' : config.httpHost;
  const url = `http://${urlHost.includes(':') ? `[${urlHost}]` : urlHost}:${address.port}`;
  if (!silent) {
    console.log(
      `[${SERVER_NAME}] Streamable HTTP MCP server listening at ${url}/mcp (health: ${url}/healthz; auth: ${config.mcpApiKey ? 'bearer token required' : 'disabled'})`,
    );
  }

  return {
    server,
    service,
    url,
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        // Close idle keep-alive sockets so shutdown completes promptly.
        server.closeIdleConnections?.();
      }),
  };
}
