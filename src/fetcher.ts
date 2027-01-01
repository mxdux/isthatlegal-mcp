import { UpstreamError } from './errors.js';

export interface FetchResult {
  text: string;
  url: string;
  fromCache: boolean;
}

interface CacheEntry {
  expiresAt: number;
  url: string;
  text: string;
}

interface AttemptOutcome {
  result?: { text: string; url: string };
  error?: UpstreamError;
  retryable?: boolean;
  retryAfter?: string | null;
}

export interface PoliteFetcherOptions {
  baseUrl: string;
  userAgent: string;
  timeoutMs: number;
  minIntervalMs: number;
  maxRetries: number;
  cacheMaxEntries: number;
  maxBytes?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const DEFAULT_MAX_BYTES = 6_000_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SITE_HOSTS = new Set(['isthatlegal.ca', 'www.isthatlegal.ca']);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(retryAfter: string | null, attempt: number, random: () => number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1_000, 15_000);
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) {
      return Math.min(Math.max(dateMs - Date.now(), 0), 15_000);
    }
  }
  const base = 500 * 2 ** attempt;
  return Math.min(base + Math.floor(random() * 250), 8_000);
}

async function readTextCapped(response: Response, maxBytes: number, url: string): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new UpstreamError(`IsThatLegal.ca response exceeds the ${maxBytes}-byte safety limit (${url}).`, url);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new UpstreamError(`IsThatLegal.ca response exceeds the ${maxBytes}-byte safety limit (${url}).`, url);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

/**
 * A deliberately conservative HTTP client for a small, hand-maintained site:
 * one request at a time, a minimum gap between requests, bounded retries,
 * timeouts, a response-size cap, same-site-only redirects, and an in-memory
 * LRU-style TTL cache with request coalescing.
 */
export class PoliteFetcher {
  private readonly base: URL;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly cacheMaxEntries: number;
  private readonly maxBytes: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<FetchResult>>();
  private queue: Promise<void> = Promise.resolve();
  private nextSlotAt = 0;

  constructor(options: PoliteFetcherOptions) {
    this.base = new URL(options.baseUrl);
    this.userAgent = options.userAgent;
    this.timeoutMs = options.timeoutMs;
    this.minIntervalMs = options.minIntervalMs;
    this.maxRetries = options.maxRetries;
    this.cacheMaxEntries = options.cacheMaxEntries;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  clearCache(): void {
    this.cache.clear();
  }

  buildUrl(pathAndQuery: string): string {
    return new URL(pathAndQuery.replace(/^\//, ''), `${this.base.origin}/`).toString();
  }

  /** True only for the configured origin (used for initial requests). */
  private isInitialUrl(url: URL): boolean {
    return url.origin === this.base.origin && (url.protocol === 'http:' || url.protocol === 'https:');
  }

  /**
   * Redirect targets are restricted to the configured origin and, when the
   * configured origin is the official site, its canonical apex/www hosts.
   */
  private isAllowedFetchUrl(url: URL): boolean {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    const baseHost = this.base.hostname.toLowerCase();
    if (SITE_HOSTS.has(baseHost)) {
      if (!SITE_HOSTS.has(host)) return false;
      return ['', '80', '443'].includes(url.port) || url.port === this.base.port;
    }
    return url.hostname.toLowerCase() === baseHost && url.port === this.base.port;
  }

  async fetchText(url: string, ttlMs: number): Promise<FetchResult> {
    const parsed = new URL(url);
    if (!this.isInitialUrl(parsed)) {
      throw new UpstreamError(`Refusing to fetch a URL outside the configured IsThatLegal.ca origin: ${url}`, url);
    }

    const now = Date.now();
    const cached = this.cache.get(url);
    if (cached) {
      if (cached.expiresAt > now) {
        this.cache.delete(url);
        this.cache.set(url, cached);
        return { text: cached.text, url: cached.url, fromCache: true };
      }
      this.cache.delete(url);
    }

    const pending = this.inflight.get(url);
    if (pending) {
      const result = await pending;
      // Coalesced with an in-flight request: no additional network fetch was made.
      return { ...result, fromCache: true };
    }

    const request = this.fetchWithRetries(url)
      .then((result) => {
        this.cacheSet(url, result, ttlMs);
        return { ...result, fromCache: false };
      })
      .finally(() => {
        this.inflight.delete(url);
      });

    this.inflight.set(url, request);
    return request;
  }

  private cacheSet(url: string, value: { text: string; url: string }, ttlMs: number): void {
    if (this.cache.has(url)) this.cache.delete(url);
    this.cache.set(url, { expiresAt: Date.now() + ttlMs, ...value });
    while (this.cache.size > this.cacheMaxEntries) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /**
   * Runs network attempts strictly one at a time (FIFO), preserving at least
   * `minIntervalMs` between the start of consecutive attempts. The slot is
   * held until the attempt (including reading its body) finishes.
   */
  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      await previous;
      try {
        const waitMs = Math.max(0, this.nextSlotAt - Date.now());
        if (waitMs > 0) await this.sleep(waitMs);
        this.nextSlotAt = Date.now() + this.minIntervalMs;
        return await task();
      } finally {
        release();
      }
    })();
  }

  /** Fetches one logical request, following only same-site redirects. */
  private async fetchOnce(url: string, signal: AbortSignal): Promise<{ response: Response; finalUrl: string }> {
    let currentUrl = url;
    for (let redirects = 0; ; redirects += 1) {
      const response = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'user-agent': this.userAgent,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9;text/plain;q=0.5',
          'accept-language': 'en-CA,en;q=0.9',
        },
      });

      if (!REDIRECT_STATUSES.has(response.status)) {
        return { response, finalUrl: currentUrl };
      }

      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new UpstreamError(
          `IsThatLegal.ca returned HTTP ${response.status} without a Location header for ${currentUrl}.`,
          currentUrl,
          { status: response.status },
        );
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new UpstreamError(`Too many redirects while fetching ${url}.`, url);
      }

      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        throw new UpstreamError(`IsThatLegal.ca returned an invalid redirect Location for ${currentUrl}.`, currentUrl);
      }
      if (!this.isAllowedFetchUrl(next)) {
        throw new UpstreamError(
          `IsThatLegal.ca redirected to a disallowed location (${next.origin}); refusing to follow.`,
          currentUrl,
        );
      }
      currentUrl = next.toString();
    }
  }

  private async attemptOnce(url: string): Promise<AttemptOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    try {
      const { response, finalUrl } = await this.fetchOnce(url, controller.signal);

      if (response.status === 429 || response.status >= 500) {
        const retryAfter = response.headers.get('retry-after');
        await response.body?.cancel().catch(() => undefined);
        return {
          retryable: true,
          retryAfter,
          error: new UpstreamError(
            `IsThatLegal.ca returned HTTP ${response.status} for ${finalUrl}.`,
            finalUrl,
            { status: response.status },
          ),
        };
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return {
          error: new UpstreamError(
            `IsThatLegal.ca returned HTTP ${response.status} for ${finalUrl}.`,
            finalUrl,
            { status: response.status },
          ),
        };
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (
        contentType &&
        !contentType.includes('text/html') &&
        !contentType.includes('xml') &&
        !contentType.includes('text/plain')
      ) {
        await response.body?.cancel().catch(() => undefined);
        return {
          error: new UpstreamError(
            `IsThatLegal.ca returned unsupported content-type "${contentType}" for ${finalUrl}.`,
            finalUrl,
          ),
        };
      }

      const text = await readTextCapped(response, this.maxBytes, finalUrl);
      return { result: { text, url: finalUrl } };
    } catch (error) {
      if (error instanceof UpstreamError) return { error };
      const aborted =
        error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
      return {
        retryable: true,
        error: new UpstreamError(
          aborted
            ? `Request to IsThatLegal.ca timed out after ${this.timeoutMs} ms (${url}). Try again shortly.`
            : `Network error while contacting IsThatLegal.ca (${url}): ${error instanceof Error ? error.message : String(error)}`,
          url,
          { cause: error },
        ),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchWithRetries(url: string): Promise<{ text: string; url: string }> {
    let lastError: UpstreamError | undefined;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      // The concurrency slot is released before any retry backoff sleep.
      const outcome = await this.runSerialized(() => this.attemptOnce(url));
      if (outcome.result) return outcome.result;

      const error = outcome.error ?? new UpstreamError(`Unable to fetch ${url}`, url);
      lastError = error;
      if (outcome.retryable && attempt < this.maxRetries) {
        await this.sleep(retryDelayMs(outcome.retryAfter ?? null, attempt, this.random));
        continue;
      }
      throw error;
    }

    throw lastError ?? new UpstreamError(`Unable to fetch ${url}`, url);
  }
}
