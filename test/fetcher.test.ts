import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '../src/errors.js';
import { PoliteFetcher, type PoliteFetcherOptions } from '../src/fetcher.js';

interface TestServer {
  origin: string;
  port: number;
  requests: string[];
  close: () => Promise<void>;
}

const openServers: TestServer[] = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
});

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    req.on('error', () => undefined);
    res.on('error', () => undefined);
    try {
      handler(req, res);
    } catch {
      res.destroy();
    }
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const testServer: TestServer = {
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  openServers.push(testServer);
  return testServer;
}

const TEST_UA = 'IsThatLegalMCP-Test/1.0 (polite test client; https://github.com/mdux/isthatlegal-mcp)';

function makeFetcher(
  origin: string,
  overrides: Partial<PoliteFetcherOptions> = {},
  sleeps: number[] = [],
): PoliteFetcher {
  return new PoliteFetcher({
    baseUrl: origin,
    userAgent: TEST_UA,
    timeoutMs: 2_000,
    minIntervalMs: 0,
    maxRetries: 0,
    cacheMaxEntries: 50,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    ...overrides,
  });
}

function html(res: ServerResponse, body: string, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
}

describe('PoliteFetcher caching and request coalescing', () => {
  it('sends an identifying User-Agent, returns text, and caches within the TTL', async () => {
    let seenHeaders: IncomingMessage['headers'] = {};
    const server = await startServer((req, res) => {
      seenHeaders = req.headers;
      html(res, '<p>cached body</p>');
    });
    const fetcher = makeFetcher(server.origin);
    const url = fetcher.buildUrl('/index.php?name=employment');
    expect(url).toBe(`${server.origin}/index.php?name=employment`);
    expect(fetcher.buildUrl('sitemap.xml')).toBe(`${server.origin}/sitemap.xml`);
    expect(fetcher.buildUrl('/')).toBe(`${server.origin}/`);

    const first = await fetcher.fetchText(url, 60_000);
    expect(first).toEqual({ text: '<p>cached body</p>', url, fromCache: false });
    expect(seenHeaders['user-agent']).toBe(TEST_UA);
    expect(seenHeaders.accept).toContain('text/html');
    expect(seenHeaders.accept).toContain('application/xml');
    expect(seenHeaders['accept-language']).toBe('en-CA,en;q=0.9');
    expect(server.requests).toEqual(['/index.php?name=employment']);

    const second = await fetcher.fetchText(url, 60_000);
    expect(second).toEqual({ text: '<p>cached body</p>', url, fromCache: true });
    expect(server.requests).toHaveLength(1);
    expect(fetcher.cacheSize).toBe(1);

    fetcher.clearCache();
    expect(fetcher.cacheSize).toBe(0);
    const third = await fetcher.fetchText(url, 60_000);
    expect(third.fromCache).toBe(false);
    expect(server.requests).toHaveLength(2);
  });

  it('refetches after the cache TTL expires', async () => {
    let counter = 0;
    const server = await startServer((_req, res) => {
      counter += 1;
      html(res, `response ${counter}`);
    });
    const fetcher = makeFetcher(server.origin);
    const url = fetcher.buildUrl('/ttl');

    expect((await fetcher.fetchText(url, 40)).text).toBe('response 1');
    expect((await fetcher.fetchText(url, 40)).fromCache).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 70));
    const refreshed = await fetcher.fetchText(url, 40);
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.text).toBe('response 2');
    expect(server.requests).toEqual(['/ttl', '/ttl']);
  });

  it('coalesces concurrent requests for the same URL into one network fetch', async () => {
    const server = await startServer((_req, res) => {
      setTimeout(() => html(res, 'slow response'), 40);
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 2 });
    const url = fetcher.buildUrl('/slow');

    const results = await Promise.all([
      fetcher.fetchText(url, 60_000),
      fetcher.fetchText(url, 60_000),
      fetcher.fetchText(url, 60_000),
    ]);
    expect(server.requests).toEqual(['/slow']);
    expect(results.map((result) => result.text)).toEqual(['slow response', 'slow response', 'slow response']);
    expect(results.filter((result) => !result.fromCache)).toHaveLength(1);
    expect(results.filter((result) => result.fromCache)).toHaveLength(2);

    // Once settled, the result is served from the cache.
    const later = await fetcher.fetchText(url, 60_000);
    expect(later.fromCache).toBe(true);
    expect(server.requests).toHaveLength(1);

    // A failed in-flight request is not cached; a later call may retry.
    const flakyServer = await startServer((_req, res) => html(res, 'down', 503));
    const flaky = makeFetcher(flakyServer.origin, { maxRetries: 0 });
    await expect(flaky.fetchText(flaky.buildUrl('/x'), 60_000)).rejects.toBeInstanceOf(UpstreamError);
    await expect(flaky.fetchText(flaky.buildUrl('/x'), 60_000)).rejects.toBeInstanceOf(UpstreamError);
    expect(flakyServer.requests).toHaveLength(2);
    expect(flaky.cacheSize).toBe(0);
  });

  it('evicts the least recently used entry when the cache is full', async () => {
    const server = await startServer((req, res) => html(res, `body:${req.url}`));
    const fetcher = makeFetcher(server.origin, { cacheMaxEntries: 2 });
    const base = server.origin;

    await fetcher.fetchText(`${base}/a`, 60_000);
    await fetcher.fetchText(`${base}/b`, 60_000);
    // Touch /a so /b becomes least recently used.
    expect((await fetcher.fetchText(`${base}/a`, 60_000)).fromCache).toBe(true);
    await fetcher.fetchText(`${base}/c`, 60_000);
    expect(fetcher.cacheSize).toBe(2);

    expect((await fetcher.fetchText(`${base}/a`, 60_000)).fromCache).toBe(true);
    expect((await fetcher.fetchText(`${base}/c`, 60_000)).fromCache).toBe(true);
    expect((await fetcher.fetchText(`${base}/b`, 60_000)).fromCache).toBe(false);
    expect(server.requests).toEqual(['/a', '/b', '/c', '/b']);
  });
});

describe('PoliteFetcher retries and error handling', () => {
  it('retries 5xx responses with exponential backoff and then succeeds', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const server = await startServer((_req, res) => {
      attempt += 1;
      if (attempt === 1) html(res, 'busy', 503);
      else if (attempt === 2) html(res, 'still busy', 500);
      else html(res, 'ok');
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 2 }, sleeps);
    const result = await fetcher.fetchText(fetcher.buildUrl('/retry'), 60_000);
    expect(result.text).toBe('ok');
    expect(server.requests).toHaveLength(3);
    expect(sleeps).toEqual([500, 1_000]);
  });

  it('stops after maxRetries and reports the last HTTP status', async () => {
    const sleeps: number[] = [];
    const server = await startServer((_req, res) => html(res, 'unavailable', 502));
    const fetcher = makeFetcher(server.origin, { maxRetries: 2, random: () => 0.5 }, sleeps);
    const error = await fetcher.fetchText(fetcher.buildUrl('/down'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).status).toBe(502);
    expect((error as Error).message).toMatch(/HTTP 502/);
    expect(server.requests).toHaveLength(3);
    expect(sleeps).toEqual([625, 1_125]);
  });

  it('honors Retry-After seconds on 429 responses', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const server = await startServer((_req, res) => {
      attempt += 1;
      if (attempt === 1) html(res, 'slow down', 429, { 'retry-after': '2' });
      else html(res, 'after waiting');
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 1 }, sleeps);
    const result = await fetcher.fetchText(fetcher.buildUrl('/limited'), 60_000);
    expect(result.text).toBe('after waiting');
    expect(sleeps).toEqual([2_000]);
    expect(server.requests).toHaveLength(2);

    const alwaysLimited = await startServer((_req, res) => html(res, 'slow down', 429, { 'retry-after': '1' }));
    const sleeps2: number[] = [];
    const fetcher2 = makeFetcher(alwaysLimited.origin, { maxRetries: 1 }, sleeps2);
    const error = await fetcher2.fetchText(fetcher2.buildUrl('/limited'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).status).toBe(429);
    expect(sleeps2).toEqual([1_000]);
    expect(alwaysLimited.requests).toHaveLength(2);
  });

  it('caps Retry-After delays and falls back to backoff for invalid values', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const server = await startServer((_req, res) => {
      attempt += 1;
      if (attempt <= 2) html(res, 'busy', 503, { 'retry-after': '999' });
      else if (attempt === 3) html(res, 'busy', 503, { 'retry-after': 'not-a-delay' });
      else html(res, 'done');
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 3 }, sleeps);

    const result = await fetcher.fetchText(fetcher.buildUrl('/delays'), 60_000);
    expect(result.text).toBe('done');
    // First two waits are capped at 15 s; the invalid header falls back to 500 * 2^2 = 2000 ms.
    expect(sleeps).toEqual([15_000, 15_000, 2_000]);
  });

  it('does not retry non-retryable HTTP errors such as 404', async () => {
    const sleeps: number[] = [];
    const server = await startServer((_req, res) => html(res, 'missing', 404));
    const fetcher = makeFetcher(server.origin, { maxRetries: 3 }, sleeps);
    const error = await fetcher.fetchText(fetcher.buildUrl('/missing'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).status).toBe(404);
    expect((error as UpstreamError).message).toMatch(/HTTP 404/);
    expect(server.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('rejects unsupported content types without retrying', async () => {
    const sleeps: number[] = [];
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end('%PDF-1.7 not a web page');
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 3 }, sleeps);
    const error = await fetcher.fetchText(fetcher.buildUrl('/doc.pdf'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toMatch(/unsupported content-type "application\/pdf"/);
    expect(server.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('accepts text/plain, XML, and responses without a content-type', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/xml') {
        res.writeHead(200, { 'content-type': 'application/xml; charset=UTF-8' });
        res.end('<urlset/>');
      } else if (req.url === '/plain') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('plain text');
      } else {
        res.writeHead(200);
        res.end('untyped');
      }
    });
    const fetcher = makeFetcher(server.origin);
    const base = server.origin;
    expect((await fetcher.fetchText(`${base}/xml`, 60_000)).text).toBe('<urlset/>');
    expect((await fetcher.fetchText(`${base}/plain`, 60_000)).text).toBe('plain text');
    expect((await fetcher.fetchText(`${base}/none`, 60_000)).text).toBe('untyped');
  });

  it('rejects responses whose declared Content-Length exceeds the limit', async () => {
    const sleeps: number[] = [];
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '5000' });
      res.end('x'.repeat(5000));
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 2, maxBytes: 2500 }, sleeps);
    const error = await fetcher.fetchText(fetcher.buildUrl('/large'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toMatch(/exceeds the 2500-byte safety limit/);
    expect(server.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('aborts an oversized streamed body that has no Content-Length', async () => {
    const sleeps: number[] = [];
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      for (let index = 0; index < 30; index += 1) {
        if (!res.destroyed) res.write('y'.repeat(1_000));
      }
      if (!res.destroyed) res.end();
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 2, maxBytes: 2500 }, sleeps);
    const error = await fetcher.fetchText(fetcher.buildUrl('/stream'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toMatch(/exceeds the 2500-byte safety limit/);
    expect(server.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('times out stalled requests and retries them as transient failures', async () => {
    let calls = 0;
    const server = await startServer((_req, res) => {
      calls += 1;
      if (calls === 1) return; // Never respond to the first attempt.
      html(res, 'recovered');
    });
    const sleeps: number[] = [];
    const fetcher = makeFetcher(server.origin, { timeoutMs: 70, maxRetries: 1 }, sleeps);
    const result = await fetcher.fetchText(fetcher.buildUrl('/flaky'), 60_000);
    expect(result.text).toBe('recovered');
    expect(server.requests).toHaveLength(2);
    expect(sleeps).toEqual([500]);

    // With retries exhausted, the timeout is surfaced as an UpstreamError.
    const stalled = await startServer(() => undefined);
    const fetcher2 = makeFetcher(stalled.origin, { timeoutMs: 60, maxRetries: 0 });
    const error = await fetcher2.fetchText(fetcher2.buildUrl('/stalled'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toMatch(/timed out after 60 ms/);
    expect(stalled.requests).toHaveLength(1);
  });

  it('treats connection failures as retryable network errors', async () => {
    const server = await startServer((_req, res) => html(res, 'never reached'));
    const origin = server.origin;
    await server.close();
    openServers.splice(openServers.indexOf(server), 1);

    const sleeps: number[] = [];
    const fetcher = makeFetcher(origin, { maxRetries: 1, timeoutMs: 2_000 }, sleeps);
    const error = await fetcher.fetchText(fetcher.buildUrl('/unreachable'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toMatch(/Network error while contacting IsThatLegal\.ca/);
    expect(sleeps).toEqual([500]);
  });
});

describe('PoliteFetcher redirects', () => {
  it('follows same-origin redirects manually and caches the final result under the original URL', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/old') {
        res.writeHead(301, { location: '/new' });
        res.end();
      } else if (req.url === '/new') {
        res.writeHead(302, { location: `${server.origin}/final?x=1` });
        res.end();
      } else {
        html(res, 'arrived');
      }
    });
    const fetcher = makeFetcher(server.origin);
    const original = fetcher.buildUrl('/old');
    const finalUrl = `${server.origin}/final?x=1`;

    const first = await fetcher.fetchText(original, 60_000);
    expect(first).toEqual({ text: 'arrived', url: finalUrl, fromCache: false });
    expect(server.requests).toEqual(['/old', '/new', '/final?x=1']);

    const cached = await fetcher.fetchText(original, 60_000);
    expect(cached).toEqual({ text: 'arrived', url: finalUrl, fromCache: true });
    expect(server.requests).toHaveLength(3);
  });

  it('refuses cross-origin redirects without contacting the target', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/jump') {
        res.writeHead(302, { location: `http://localhost:${server.port}/secret` });
        res.end();
      } else if (req.url === '/creds') {
        res.writeHead(302, { location: `http://user:pass@127.0.0.1:${server.port}/secret` });
        res.end();
      } else {
        html(res, 'secret data');
      }
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 2 });

    const error = await fetcher.fetchText(fetcher.buildUrl('/jump'), 60_000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toMatch(/disallowed location/);
    expect(server.requests).toEqual(['/jump']);

    const credsError = await fetcher.fetchText(fetcher.buildUrl('/creds'), 60_000).catch((caught: unknown) => caught);
    expect(credsError).toBeInstanceOf(UpstreamError);
    expect((credsError as Error).message).toMatch(/disallowed location/);
    expect(server.requests).toEqual(['/jump', '/creds']);
  });

  it('stops after too many redirects and handles redirects without a Location header', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/loop') {
        res.writeHead(302, { location: '/loop' });
        res.end();
      } else {
        res.writeHead(302);
        res.end();
      }
    });
    const fetcher = makeFetcher(server.origin, { maxRetries: 2 });

    const loopError = await fetcher.fetchText(fetcher.buildUrl('/loop'), 60_000).catch((caught: unknown) => caught);
    expect(loopError).toBeInstanceOf(UpstreamError);
    expect((loopError as Error).message).toMatch(/Too many redirects/);
    expect(server.requests).toHaveLength(6);

    server.requests.length = 0;
    const noLocation = await fetcher.fetchText(fetcher.buildUrl('/nowhere'), 60_000).catch((caught: unknown) => caught);
    expect(noLocation).toBeInstanceOf(UpstreamError);
    expect((noLocation as Error).message).toMatch(/without a Location header/);
    expect(server.requests).toEqual(['/nowhere']);
  });
});

describe('PoliteFetcher origin and concurrency controls', () => {
  it('refuses to fetch URLs outside the configured origin', async () => {
    const server = await startServer((_req, res) => html(res, 'should not be reached'));
    const fetcher = makeFetcher(server.origin);

    await expect(fetcher.fetchText('http://example.com/index.php?name=employment', 60_000)).rejects.toThrow(
      /Refusing to fetch a URL outside the configured IsThatLegal\.ca origin/,
    );
    await expect(fetcher.fetchText(`https://127.0.0.1:${server.port}/x`, 60_000)).rejects.toThrow(
      /Refusing to fetch/,
    );
    await expect(fetcher.fetchText('http://localhost:1/x', 60_000)).rejects.toThrow(/Refusing to fetch/);
    expect(server.requests).toEqual([]);
  });

  it('serializes concurrent network attempts and preserves the minimum interval', async () => {
    let active = 0;
    let maxActive = 0;
    const server = await startServer((_req, res) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active -= 1;
        html(res, 'serialized');
      }, 10);
    });
    const sleeps: number[] = [];
    const fetcher = makeFetcher(server.origin, { minIntervalMs: 200, maxRetries: 0 }, sleeps);

    const results = await Promise.all([
      fetcher.fetchText(fetcher.buildUrl('/one'), 60_000),
      fetcher.fetchText(fetcher.buildUrl('/two'), 60_000),
      fetcher.fetchText(fetcher.buildUrl('/three'), 60_000),
    ]);

    expect(results.map((result) => result.text)).toEqual(['serialized', 'serialized', 'serialized']);
    expect(maxActive).toBe(1);
    expect(server.requests).toEqual(['/one', '/two', '/three']);
    // Two of the three attempts had to wait for the minimum interval to elapse.
    expect(sleeps).toHaveLength(2);
    expect(sleeps.every((ms) => ms > 0 && ms <= 200)).toBe(true);
  });
});
