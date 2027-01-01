import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AppConfig } from './config.js';
import { createMcpServer } from './mcp-server.js';
import type { IsThatLegalService } from './service.js';
import { REPOSITORY_URL, SERVER_NAME, VERSION } from './version.js';

export interface HttpAppOptions {
  service: IsThatLegalService;
  config: AppConfig;
  onError?: (error: unknown, context: string) => void;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function isAuthorized(req: Request, expectedKey: string): boolean {
  const header = req.headers.authorization;
  if (!header || Array.isArray(header)) return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  return timingSafeEqual(digest(match[1]), digest(expectedKey));
}

function rpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/**
 * Streamable HTTP MCP endpoint in stateless JSON-response mode. Every POST gets
 * a fresh MCP server/transport pair, while all requests share one service
 * instance so the upstream cache and polite rate limiter are process-wide.
 */
export function createHttpApp(options: HttpAppOptions): express.Express {
  const { service, config, onError } = options;
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', name: SERVER_NAME, version: VERSION });
  });

  app.get('/', (_req, res) => {
    res.json({
      name: SERVER_NAME,
      version: VERSION,
      description: 'Read-only MCP server for IsThatLegal.ca (independent; not affiliated with or endorsed by the site).',
      mcpEndpoint: '/mcp',
      transport: 'Streamable HTTP (stateless JSON responses; POST only)',
      health: '/healthz',
      repository: REPOSITORY_URL,
    });
  });

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!config.mcpApiKey || isAuthorized(req, config.mcpApiKey)) {
      next();
      return;
    }
    res.setHeader('WWW-Authenticate', 'Bearer realm="isthatlegal-mcp"');
    rpcError(res, 401, -32001, 'Unauthorized: send Authorization: Bearer <MCP_API_KEY>.');
  };

  const rejectMethod = (req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    rpcError(res, 405, -32000, `Method ${req.method} is not allowed on the stateless /mcp endpoint. Use POST.`);
  };

  app.post('/mcp', requireAuth, async (req: Request, res: Response) => {
    const server = createMcpServer(service, {
      onError: (error, context) => onError?.(error, context),
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      onError?.(error, 'POST /mcp');
      if (!res.headersSent) {
        rpcError(res, 500, -32603, 'Internal server error.');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  app.get('/mcp', requireAuth, rejectMethod);
  app.delete('/mcp', requireAuth, rejectMethod);

  app.use((_req, res) => {
    rpcError(res, 404, -32004, 'Not found. The MCP endpoint is POST /mcp.');
  });

  // Express error handler (malformed JSON, payload too large, etc.).
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status =
      typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
        ? error.status
        : 400;
    if (status === 413) {
      rpcError(res, 413, -32600, 'Request body is too large.');
      return;
    }
    const exposed = typeof error === 'object' && error !== null && 'expose' in error && error.expose === true;
    const message = exposed && error instanceof Error ? error.message : 'Invalid JSON request body.';
    rpcError(res, status >= 400 && status < 600 ? status : 400, -32700, message);
  });

  return app;
}
