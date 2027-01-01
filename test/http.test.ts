import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import type { AppConfig } from '../src/config.js';
import { startHttpServer, type RunningHttpServer } from '../src/http-server.js';
import type { IsThatLegalService } from '../src/service.js';
import { miniRoutes, serviceWith, testConfig, type StubRoute } from './helpers.js';

interface HttpTestContext extends RunningHttpServer {
  fetcher: ReturnType<typeof serviceWith>['fetcher'];
  errors: Array<{ error: unknown; context: string }>;
}

const runningServers: RunningHttpServer[] = [];
const openClients: Client[] = [];

afterEach(async () => {
  await Promise.all(
    openClients.splice(0).map(async (client) => {
      await client.close().catch(() => undefined);
    }),
  );
  await Promise.all(runningServers.splice(0).map(async (server) => server.close().catch(() => undefined)));
});

async function startHttp(
  routes: Record<string, StubRoute> = miniRoutes(),
  configOverrides: Partial<AppConfig> = {},
  serviceOverride?: IsThatLegalService,
): Promise<HttpTestContext> {
  const { service, fetcher } = serviceWith(routes);
  const config = testConfig({ httpHost: '127.0.0.1', httpPort: 0, ...configOverrides });
  const errors: Array<{ error: unknown; context: string }> = [];
  const running = await startHttpServer({
    config,
    service: serviceOverride ?? service,
    silent: true,
    onError: (error, context) => {
      errors.push({ error, context });
    },
  });
  runningServers.push(running);
  return { ...running, fetcher, errors };
}

async function connectClient(
  baseUrl: string,
  headers?: Record<string, string>,
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    ...(headers ? { requestInit: { headers } } : {}),
  });
  const client = new Client({ name: 'isthatlegal-mcp-tests', version: '0.0.1' });
  await client.connect(transport);
  openClients.push(client);
  return client;
}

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

function initializeBody(): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'raw-http-test', version: '1.0.0' },
    },
  });
}

const JSON_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

describe('HTTP app: plain HTTP endpoints and protocol guards', () => {
  it('serves health, service info, and JSON-RPC 404s with hardened headers', async () => {
    const ctx = await startHttp();

    const health = await fetch(`${ctx.url}/healthz`);
    expect(health.status).toBe(200);
    expect(health.headers.get('content-type')).toMatch(/^application\/json/);
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('referrer-policy')).toBe('no-referrer');
    expect(health.headers.get('x-powered-by')).toBeNull();
    expect(await health.json()).toEqual({
      status: 'ok',
      name: 'isthatlegal-mcp',
      version: '0.1.0',
    });

    const root = await fetch(`${ctx.url}/`);
    expect(root.status).toBe(200);
    const info = (await root.json()) as Record<string, unknown>;
    expect(info).toMatchObject({
      name: 'isthatlegal-mcp',
      version: '0.1.0',
      mcpEndpoint: '/mcp',
      health: '/healthz',
      repository: 'https://github.com/mxdux/isthatlegal-mcp',
    });
    expect(String(info.description)).toMatch(/not affiliated with or endorsed by the site/);

    const missing = await fetch(`${ctx.url}/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32004 },
      id: null,
    });

    expect(ctx.fetcher.requests).toEqual([]);
  });

  it('rejects GET and DELETE on /mcp with 405 and Allow: POST', async () => {
    const ctx = await startHttp();
    for (const method of ['GET', 'DELETE']) {
      const response = await fetch(`${ctx.url}/mcp`, { method });
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
      const body = (await response.json()) as { error?: { code?: number; message?: string } };
      expect(body.error?.code).toBe(-32000);
      expect(body.error?.message).toMatch(/POST/);
    }
    expect(ctx.fetcher.requests).toEqual([]);
  });

  it('returns a JSON response (not SSE) for a raw initialize POST and is stateless', async () => {
    const ctx = await startHttp();
    const response = await fetch(`${ctx.url}/mcp`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: initializeBody(),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('mcp-session-id')).toBeNull();
    const payload = (await response.json()) as {
      jsonrpc: string;
      id: number;
      result?: {
        serverInfo?: { name?: string; version?: string };
        protocolVersion?: string;
        instructions?: string;
        capabilities?: { tools?: unknown };
      };
    };
    expect(payload.jsonrpc).toBe('2.0');
    expect(payload.id).toBe(1);
    expect(payload.result?.serverInfo).toEqual({ name: 'isthatlegal-mcp', version: '0.1.0' });
    expect(payload.result?.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
    expect(payload.result?.instructions).toContain('IsThatLegal.ca');
    expect(payload.result?.capabilities?.tools).toBeDefined();
    expect(ctx.fetcher.requests).toEqual([]);
  });

  it('enforces MCP transport headers and reports malformed JSON as a parse error', async () => {
    const ctx = await startHttp();

    const notAcceptable = await fetch(`${ctx.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: initializeBody(),
    });
    expect(notAcceptable.status).toBe(406);
    expect(await notAcceptable.json()).toMatchObject({ error: { code: -32000 } });

    const unsupportedType = await fetch(`${ctx.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', accept: 'application/json, text/event-stream' },
      body: initializeBody(),
    });
    expect(unsupportedType.status).toBe(415);
    expect(await unsupportedType.json()).toMatchObject({ error: { code: -32000 } });

    const malformed = await fetch(`${ctx.url}/mcp`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{"jsonrpc": "2.0", ',
    });
    expect(malformed.status).toBe(400);
    const malformedBody = (await malformed.json()) as { error?: { code?: number; message?: string } };
    expect(malformedBody.error?.code).toBe(-32700);
    expect(malformedBody.error?.message).toMatch(/Parse error/);

    expect(ctx.fetcher.requests).toEqual([]);
  });
});

describe('HTTP app: MCP protocol through the official SDK client', () => {
  it('lists all five read-only tools with schemas and annotations', async () => {
    const ctx = await startHttp();
    const client = await connectClient(ctx.url);

    expect(client.getServerVersion()).toEqual({ name: 'isthatlegal-mcp', version: '0.1.0' });
    expect(client.getInstructions()).toContain('IsThatLegal.ca');
    expect(client.getInstructions()).toContain('isthatlegal_search');

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'isthatlegal_get_toc',
      'isthatlegal_get_topic',
      'isthatlegal_list_topics',
      'isthatlegal_read_page',
      'isthatlegal_search',
    ]);
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
      expect(tool.annotations?.idempotentHint, tool.name).toBe(true);
    }
    // Listing tools and connecting do not touch the upstream site.
    expect(ctx.fetcher.requests).toEqual([]);
  });

  it('calls isthatlegal_list_topics and formats both the default and grouped views', async () => {
    const ctx = await startHttp();
    const client = await connectClient(ctx.url);

    const topics = (await client.callTool({
      name: 'isthatlegal_list_topics',
      arguments: {},
    })) as ToolCallOutcome;
    expect(topics.isError).toBeFalsy();
    const topicsText = textOf(topics);
    expect(topicsText).toContain('# IsThatLegal.ca legal topics');
    expect(topicsText).toContain('- **Employment** — `employment`');
    expect(topicsText).toContain('- **Torts** — `torts` _(with Guide)_');
    expect(topicsText).toContain('- **ADMINISTRATIVE** — `ADMINISTRATIVE`');
    expect(topicsText).toContain('Showing 1–3 of 3 matching (3 total in this view).');
    expect(topicsText).toContain('not legal advice');
    expect(topicsText).toContain('not affiliated with or endorsed by IsThatLegal.ca');

    const grouped = (await client.callTool({
      name: 'isthatlegal_list_topics',
      arguments: { category: 'all', limit: 2 },
    })) as ToolCallOutcome;
    const groupedText = textOf(grouped);
    expect(groupedText).toContain('IsThatLegal.ca topics and tribunals');
    expect(groupedText).toContain('## Legal topics');
    expect(groupedText).toContain('Showing 1–2 of 6 matching (6 total in this view).');
    expect(groupedText).toContain('call isthatlegal_list_topics again with offset=2');
    // The sidebar snapshot came from the first call's shared cache.
    expect(ctx.fetcher.requests).toEqual(['/']);

    const filtered = (await client.callTool({
      name: 'isthatlegal_list_topics',
      arguments: { category: 'all', query: 'tribunal' },
    })) as ToolCallOutcome;
    const filteredText = textOf(filtered);
    expect(filteredText).toContain('# IsThatLegal.ca topics and tribunals matching "tribunal"');
    expect(filteredText).toContain('**Human Rights Tribunal of Ontario** — `HRTO`');
    expect(filteredText).toContain('Filter applied: "tribunal".');
    expect(filteredText).not.toContain('Ontario Labour Relations Board');
  });

  it('reads topics, pages, sections, and tables of contents', async () => {
    const ctx = await startHttp();
    const client = await connectClient(ctx.url);

    const topic = (await client.callTool({
      name: 'isthatlegal_get_topic',
      arguments: { topic: 'employment', maxChars: 50_000 },
    })) as ToolCallOutcome;
    expect(topic.isError).toBeFalsy();
    const topicText = textOf(topic);
    expect(topicText).toContain('# Employment');
    expect(topicText).toContain('Source: https://www.isthatlegal.ca/index.php?name=employment');
    expect(topicText).toContain('Last modified: 01-01-26');
    expect(topicText).toContain('Page type: topic');
    expect(topicText).toContain('## OVERVIEW');
    expect(topicText).toContain('Linked subject tables of contents: employment-A');
    expect(topicText).toContain('not legal advice');

    const partial = (await client.callTool({
      name: 'isthatlegal_get_topic',
      arguments: { topic: 'employment', maxChars: 30 },
    })) as ToolCallOutcome;
    const partialText = textOf(partial);
    expect(partialText).toContain('Partial content: showing characters 1–30 of');
    expect(partialText).toContain('call isthatlegal_get_topic again with offset=30');

    const page = (await client.callTool({
      name: 'isthatlegal_read_page',
      arguments: {
        page: 'https://www.isthatlegal.ca/index.php?name=employment-A#WRONGFUL%20DISMISSAL',
      },
    })) as ToolCallOutcome;
    expect(page.isError).toBeFalsy();
    const pageText = textOf(page);
    expect(pageText).toContain('# Employment - Subject Table of Contents (A)');
    expect(pageText).toContain('Section: WRONGFUL DISMISSAL');
    expect(pageText).toContain('## WRONGFUL DISMISSAL');
    expect(pageText).toContain('This page is a subject table of contents.');
    expect(pageText).not.toContain('## OVERVIEW');

    const articleSection = (await client.callTool({
      name: 'isthatlegal_read_page',
      arguments: { page: 'employment.wrongful-dismissal', section: 'just cause', maxChars: 50_000 },
    })) as ToolCallOutcome;
    const sectionText = textOf(articleSection);
    expect(sectionText).toContain('# Employment - Wrongful Dismissal');
    expect(sectionText).toContain('Page type: article');
    expect(sectionText).toContain('Section: Just Cause');
    expect(sectionText).toContain('Just cause requires misconduct.');
    expect(sectionText).not.toContain('Remedies include notice and severance.');

    const toc = (await client.callTool({
      name: 'isthatlegal_get_toc',
      arguments: { page: 'employment-A' },
    })) as ToolCallOutcome;
    expect(toc.isError).toBeFalsy();
    const tocText = textOf(toc);
    expect(tocText).toContain('Sections: 2 of 2 selected');
    expect(tocText).toContain('## OVERVIEW');
    expect(tocText).toContain('## WRONGFUL DISMISSAL');
    expect(tocText).toContain('Next: call isthatlegal_read_page with this page and section=');

    const oneToc = (await client.callTool({
      name: 'isthatlegal_get_toc',
      arguments: { page: 'employment-A', section: 'wrongful dismissal' },
    })) as ToolCallOutcome;
    const oneTocText = textOf(oneToc);
    expect(oneTocText).toContain('Sections: 1 of 2 selected');
    expect(oneTocText).toContain('## WRONGFUL DISMISSAL');
    expect(oneTocText).not.toContain('## OVERVIEW');

    const truncatedToc = (await client.callTool({
      name: 'isthatlegal_get_toc',
      arguments: { page: 'employment-A', maxChars: 20 },
    })) as ToolCallOutcome;
    expect(textOf(truncatedToc)).toContain('Partial content: the selected sections total');
    expect(textOf(truncatedToc)).toContain('maxChars (up to 50000)');

    // Pages, sidebar, and TOCs are shared through the service cache.
    expect(ctx.fetcher.requests).toEqual([
      '/',
      '/index.php?name=employment',
      '/index.php?name=employment-A',
      '/index.php?name=employment.wrongful-dismissal',
    ]);
    expect(ctx.errors).toEqual([]);
  });

  it('calls isthatlegal_search and labels verified and index-only results', async () => {
    const ctx = await startHttp();
    const client = await connectClient(ctx.url);

    const previewed = (await client.callTool({
      name: 'isthatlegal_search',
      arguments: { query: 'wrongful dismissal', preview: true, limit: 5 },
    })) as ToolCallOutcome;
    expect(previewed.isError).toBeFalsy();
    const previewedText = textOf(previewed);
    expect(previewedText).toContain('# Search IsThatLegal.ca: "wrongful dismissal"');
    expect(previewedText).toContain('Index: live sitemap (112 pages)');
    expect(previewedText).toContain('Matches: 3; showing 1.');
    expect(previewedText).toContain('**Employment - Wrongful Dismissal** — `employment.wrongful-dismissal` (page, verified live)');
    expect(previewedText).toContain('URL: https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal');
    expect(previewedText).toContain('Snippet:');
    expect(previewedText).toContain('Boyer v. Callidus Capital Corporation');

    const indexOnly = (await client.callTool({
      name: 'isthatlegal_search',
      arguments: { query: 'defamation', preview: false, limit: 3 },
    })) as ToolCallOutcome;
    const indexOnlyText = textOf(indexOnly);
    // preview=false never fetches the page, so the title is inferred from the slug and marked unverified.
    expect(indexOnlyText).toContain('Index: live sitemap (110 pages)');
    expect(indexOnlyText).toContain('**Torts — Defamation** — `torts.defamation` (page, from index)');
    expect(indexOnlyText).not.toContain('Snippet:');

    const relaxed = (await client.callTool({
      name: 'isthatlegal_search',
      arguments: { query: 'wrongful zebra', preview: false, limit: 2 },
    })) as ToolCallOutcome;
    expect(textOf(relaxed)).toContain('no page matched every term, so any-term results are shown');
  });

  it('shares one cached service across separate stateless client sessions', async () => {
    const ctx = await startHttp();

    const first = await connectClient(ctx.url);
    await first.callTool({ name: 'isthatlegal_get_topic', arguments: { topic: 'employment' } });
    await first.close();
    openClients.splice(openClients.indexOf(first), 1);
    expect(ctx.fetcher.requests).toEqual(['/', '/index.php?name=employment']);

    const second = await connectClient(ctx.url);
    const result = (await second.callTool({
      name: 'isthatlegal_read_page',
      arguments: { page: 'employment' },
    })) as ToolCallOutcome;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('# Employment');
    // No additional upstream requests: the parsed page came from the shared cache.
    expect(ctx.fetcher.requests).toEqual(['/', '/index.php?name=employment']);
  });

  it('returns MCP tool errors (isError) for invalid input, missing pages, and upstream failures', async () => {
    const ctx = await startHttp();
    const client = await connectClient(ctx.url);

    const notToc = (await client.callTool({
      name: 'isthatlegal_get_toc',
      arguments: { page: 'employment' },
    })) as ToolCallOutcome;
    expect(notToc.isError).toBe(true);
    expect(textOf(notToc)).toMatch(/not a subject table of contents/);

    const unknownTopic = (await client.callTool({
      name: 'isthatlegal_get_topic',
      arguments: { topic: 'zzz-unknown' },
    })) as ToolCallOutcome;
    expect(unknownTopic.isError).toBe(true);
    expect(textOf(unknownTopic)).toMatch(/No topic or tribunal page matches "zzz-unknown"/);

    const external = (await client.callTool({
      name: 'isthatlegal_read_page',
      arguments: { page: 'https://example.com/index.php?name=employment' },
    })) as ToolCallOutcome;
    expect(external.isError).toBe(true);
    expect(textOf(external)).toMatch(/Only IsThatLegal\.ca URLs are supported/);

    const missing = (await client.callTool({
      name: 'isthatlegal_read_page',
      arguments: { page: 'no-such-page' },
    })) as ToolCallOutcome;
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain('IsThatLegal.ca has no page named "no-such-page"');

    expect(ctx.errors).toEqual([]);
  });

  it('reports upstream failures as tool errors without invoking the internal error hook', async () => {
    const ctx = await startHttp({});
    const client = await connectClient(ctx.url);
    const result = (await client.callTool({
      name: 'isthatlegal_list_topics',
      arguments: {},
    })) as ToolCallOutcome;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Could not retrieve content from IsThatLegal.ca:');
    expect(textOf(result)).toContain('stub: no route for /');
    expect(ctx.errors).toEqual([]);
  });

  it('routes unexpected exceptions to the error hook and returns a generic tool error', async () => {
    const fakeService = {
      listTopics: async () => {
        throw new Error('boom');
      },
    } as unknown as IsThatLegalService;
    const ctx = await startHttp(miniRoutes(), {}, fakeService);
    const client = await connectClient(ctx.url);
    const result = (await client.callTool({
      name: 'isthatlegal_list_topics',
      arguments: {},
    })) as ToolCallOutcome;
    expect(result.isError).toBe(true);
    const message = textOf(result);
    expect(message).toContain('Unexpected error in isthatlegal_list_topics: boom');
    expect(message).toContain('https://github.com/mxdux/isthatlegal-mcp/issues');
    expect(ctx.errors).toHaveLength(1);
    expect(ctx.errors[0].context).toBe('isthatlegal_list_topics');
    expect((ctx.errors[0].error as Error).message).toBe('boom');
  });
});

describe('HTTP app: optional bearer authentication', () => {
  const API_KEY = 'test-secret-key-0123456789';

  it('protects /mcp with a constant-time bearer check while keeping health public', async () => {
    const ctx = await startHttp(miniRoutes(), { mcpApiKey: API_KEY });

    const health = await fetch(`${ctx.url}/healthz`);
    expect(health.status).toBe(200);

    // Missing, malformed, and wrong credentials are rejected before MCP parsing.
    const attempts: Array<Record<string, string>> = [
      {},
      { authorization: 'Bearer wrong-key' },
      { authorization: `Basic ${API_KEY}` },
      { authorization: `Bearer ${API_KEY}-suffix` },
    ];
    for (const headers of attempts) {
      const response = await fetch(`${ctx.url}/mcp`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, ...headers },
        body: initializeBody(),
      });
      expect(response.status, JSON.stringify(headers)).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer realm="isthatlegal-mcp"');
      expect(await response.json()).toMatchObject({
        jsonrpc: '2.0',
        error: { code: -32001 },
        id: null,
      });
    }

    // Protected methods check authorization before the method guard.
    const getWithoutAuth = await fetch(`${ctx.url}/mcp`, { method: 'GET' });
    expect(getWithoutAuth.status).toBe(401);

    // The scheme is case-insensitive and surrounding whitespace is tolerated.
    const accepted = await fetch(`${ctx.url}/mcp`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, authorization: `  bearer   ${API_KEY}  ` },
      body: initializeBody(),
    });
    expect(accepted.status).toBe(200);

    const getWithAuth = await fetch(`${ctx.url}/mcp`, {
      method: 'GET',
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(getWithAuth.status).toBe(405);

    expect(ctx.fetcher.requests).toEqual([]);
  });

  it('works end-to-end with an MCP SDK client sending the Authorization header', async () => {
    const ctx = await startHttp(miniRoutes(), { mcpApiKey: API_KEY });

    const unauthorizedClient = new Client({ name: 'unauthorized-test', version: '0.0.1' });
    const unauthorizedTransport = new StreamableHTTPClientTransport(new URL(`${ctx.url}/mcp`));
    await expect(unauthorizedClient.connect(unauthorizedTransport)).rejects.toThrow();
    await unauthorizedClient.close().catch(() => undefined);

    const client = await connectClient(ctx.url, { Authorization: `Bearer ${API_KEY}` });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(5);

    const result = (await client.callTool({
      name: 'isthatlegal_get_topic',
      arguments: { topic: 'torts' },
    })) as ToolCallOutcome;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('# Torts');
    expect(ctx.errors).toEqual([]);
  });
});
