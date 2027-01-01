import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { miniRoutes } from './helpers.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup().catch(() => undefined)));
});

interface ToolCallOutcome {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}

function textOf(result: unknown): string {
  const content = (result as ToolCallOutcome).content ?? [];
  return content
    .filter((item) => item.type === 'text')
    .map((item) => item.text ?? '')
    .join('\n');
}

function processEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  return { ...env, ...overrides };
}

describe('stdio entrypoint (src/index.ts via tsx)', () => {
  it('serves MCP over stdio against a local upstream and exits cleanly when stdin closes', async () => {
    const routes = miniRoutes();
    const upstreamRequests: string[] = [];
    const server = createServer((req, res) => {
      const key = req.url ?? '/';
      upstreamRequests.push(key);
      const route = routes[key];
      if (typeof route !== 'string') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const contentType = key === '/sitemap.xml' ? 'application/xml' : 'text/html';
      res.writeHead(200, { 'content-type': `${contentType}; charset=utf-8` });
      res.end(route);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts'],
      cwd: REPO_ROOT,
      stderr: 'pipe',
      env: processEnv({
        ISTHATLEGAL_BASE_URL: origin,
        ISTHATLEGAL_MIN_INTERVAL_MS: '0',
        ISTHATLEGAL_MAX_RETRIES: '0',
        ISTHATLEGAL_TIMEOUT_MS: '5000',
      }),
    });
    let stderr = '';
    const stderrStream = transport.stderr;
    stderrStream?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    const client = new Client({ name: 'isthatlegal-stdio-test', version: '0.0.1' });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close().catch(() => undefined);
    });

    expect(client.getServerVersion()).toEqual({ name: 'isthatlegal-mcp', version: '0.1.0' });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'isthatlegal_get_toc',
      'isthatlegal_get_topic',
      'isthatlegal_list_topics',
      'isthatlegal_read_page',
      'isthatlegal_search',
    ]);

    const topics = (await client.callTool({
      name: 'isthatlegal_list_topics',
      arguments: { query: 'employ' },
    })) as ToolCallOutcome;
    expect(topics.isError).toBeFalsy();
    expect(textOf(topics)).toContain('- **Employment** — `employment`');
    expect(textOf(topics)).toContain('Showing 1–1 of 1 matching');
    expect(stderr).toContain('[isthatlegal-mcp] v0.1.0 ready on stdio');

    const page = (await client.callTool({
      name: 'isthatlegal_read_page',
      arguments: { page: 'https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal#just%20cause' },
    })) as ToolCallOutcome;
    expect(page.isError).toBeFalsy();
    const pageText = textOf(page);
    expect(pageText).toContain('# Employment - Wrongful Dismissal');
    expect(pageText).toContain('Source: https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal');
    expect(pageText).toContain('Section: Just Cause');
    expect(pageText).toContain('Just cause requires misconduct.');
    expect(pageText).not.toContain('Remedies include notice and severance.');
    // Internal links inside the page still point at the public HTTPS site.
    expect(pageText).toContain('https://www.isthatlegal.ca/');

    const toc = (await client.callTool({
      name: 'isthatlegal_get_toc',
      arguments: { page: 'employment-A', section: 'overview' },
    })) as ToolCallOutcome;
    expect(toc.isError).toBeFalsy();
    expect(textOf(toc)).toContain('Sections: 1 of 2 selected');
    expect(textOf(toc)).toContain('## OVERVIEW');

    const search = (await client.callTool({
      name: 'isthatlegal_search',
      arguments: { query: 'wrongful dismissal', preview: false, limit: 2 },
    })) as ToolCallOutcome;
    expect(search.isError).toBeFalsy();
    expect(textOf(search)).toContain('Index: live sitemap');
    expect(textOf(search)).toContain('employment.wrongful-dismissal');

    const badToc = (await client.callTool({
      name: 'isthatlegal_get_toc',
      arguments: { page: 'employment' },
    })) as ToolCallOutcome;
    expect(badToc.isError).toBe(true);
    expect(textOf(badToc)).toMatch(/not a subject table of contents/);

    // The child fetched each page once and reused its caches across tool calls.
    expect(upstreamRequests.filter((request) => request === '/index.php?name=employment')).toHaveLength(1);
    expect(upstreamRequests).toContain('/index.php?name=employment.wrongful-dismissal');
    expect(upstreamRequests).toContain('/index.php?name=employment-A');
    expect(upstreamRequests).toContain('/sitemap.xml');

    // Closing the client closes the child's stdin; the server must exit on its
    // own rather than lingering until the SDK's 2-second SIGTERM fallback.
    const pid = transport.pid;
    expect(pid).toBeTypeOf('number');
    const started = Date.now();
    await client.close();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1_800);
    expect(stderr).not.toContain('fatal');
    expect(() => process.kill(pid as number, 0)).toThrow();
  }, 20_000);
});
