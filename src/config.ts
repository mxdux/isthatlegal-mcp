import { REPOSITORY_URL, VERSION } from './version.js';

export interface AppConfig {
  /** Base URL used for HTTP requests. */
  fetchBaseUrl: string;
  /** Base URL shown to users in citations and links. */
  publicBaseUrl: string;
  userAgent: string;
  requestTimeoutMs: number;
  minRequestIntervalMs: number;
  maxRetries: number;
  pageCacheTtlMs: number;
  sitemapCacheTtlMs: number;
  cacheMaxEntries: number;
  httpHost: string;
  httpPort: number;
  mcpApiKey?: string;
}

const DEFAULT_FETCH_BASE_URL = 'http://www.isthatlegal.ca';
const DEFAULT_PUBLIC_BASE_URL = 'https://www.isthatlegal.ca';
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function parsePositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  opts: { min?: number; max?: number } = {},
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a positive integer (got "${raw}").`);
  }
  const value = Number(raw);
  const min = opts.min ?? 0;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max} (got "${raw}").`);
  }
  return value;
}

export function normalizeBaseUrl(raw: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid http(s) URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} must use http or https.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${name} must not contain credentials.`);
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(`${name} must be an origin with no path, query, or fragment.`);
  }
  return parsed.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const fetchBaseUrl = normalizeBaseUrl(
    env.ISTHATLEGAL_BASE_URL?.trim() || DEFAULT_FETCH_BASE_URL,
    'ISTHATLEGAL_BASE_URL',
  );
  const publicBaseUrl = normalizeBaseUrl(
    env.ISTHATLEGAL_PUBLIC_BASE_URL?.trim() || DEFAULT_PUBLIC_BASE_URL,
    'ISTHATLEGAL_PUBLIC_BASE_URL',
  );

  const contact = env.ISTHATLEGAL_USER_AGENT_CONTACT?.trim();
  const userAgent =
    env.ISTHATLEGAL_USER_AGENT?.trim() ||
    `IsThatLegalMCP/${VERSION} (polite legal-research MCP client; single-request cache${contact ? `; ${contact}` : ''}; ${REPOSITORY_URL})`;

  const httpPort = parsePositiveInt(env, 'PORT', 3000, { min: 0, max: 65535 });
  const mcpApiKey = env.MCP_API_KEY?.trim() || undefined;

  return {
    fetchBaseUrl,
    publicBaseUrl,
    userAgent,
    requestTimeoutMs: parsePositiveInt(env, 'ISTHATLEGAL_TIMEOUT_MS', 15_000, { min: 1_000, max: 120_000 }),
    minRequestIntervalMs: parsePositiveInt(env, 'ISTHATLEGAL_MIN_INTERVAL_MS', 750, { min: 0, max: 60_000 }),
    maxRetries: parsePositiveInt(env, 'ISTHATLEGAL_MAX_RETRIES', 3, { min: 0, max: 6 }),
    pageCacheTtlMs: parsePositiveInt(env, 'ISTHATLEGAL_PAGE_CACHE_TTL_MS', SIX_HOURS_MS, {
      min: 1_000,
      max: 7 * ONE_DAY_MS,
    }),
    sitemapCacheTtlMs: parsePositiveInt(env, 'ISTHATLEGAL_SITEMAP_CACHE_TTL_MS', ONE_DAY_MS, {
      min: 1_000,
      max: 7 * ONE_DAY_MS,
    }),
    cacheMaxEntries: parsePositiveInt(env, 'ISTHATLEGAL_CACHE_MAX_ENTRIES', 500, { min: 10, max: 10_000 }),
    httpHost: env.HOST?.trim() || '127.0.0.1',
    httpPort,
    mcpApiKey,
  };
}
