import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from './config.js';
import { InputError, PageNotFoundError, UpstreamError } from './errors.js';
import { PoliteFetcher } from './fetcher.js';
import {
  cleanText,
  extractMarkdownSection,
  extractSidebar,
  findTocSection,
  normalizeForMatch,
  parsePageHtml,
  publicPageUrl,
  renderTocSection,
  type PageKind,
  type ParsedPage,
  type SidebarCategory,
  type SidebarEntry,
  type TocSection,
} from './html.js';

const PAGE_SLUG_RE = /^[A-Za-z0-9._-]+$/;
const SITE_HOSTS = new Set(['isthatlegal.ca', 'www.isthatlegal.ca']);
const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'into',
  'is',
  'it',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
]);
const SMALL_WORDS = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'or', 'the', 'to', 'v', 'vs', 'with']);
const DEFAULT_PARSED_CACHE_ENTRIES = 200;
const TITLE_CACHE_ENTRIES = 300;
const BUNDLED_CATALOG_TTL_MS = 5 * 60 * 1000;

export type TopicCategoryFilter = 'all' | SidebarCategory;

export interface ListTopicsOptions {
  query?: string;
  category?: TopicCategoryFilter;
  limit?: number;
  offset?: number;
}

export interface ListTopicsResult {
  entries: SidebarEntry[];
  totalMatching: number;
  totalAll: number;
  offset: number;
  limit: number;
  category: TopicCategoryFilter;
  query?: string;
}

export interface ReadPageOptions {
  section?: string;
  offset?: number;
  maxChars?: number;
}

export interface ReadPageResult {
  page: ParsedPage;
  body: string;
  offset: number;
  totalChars: number;
  nextOffset?: number;
  selectedSection?: string;
  tocPages?: string[];
}

export interface GetTocOptions {
  section?: string;
  maxChars?: number;
}

export interface GetTocResult {
  page: ParsedPage;
  body: string;
  totalChars: number;
  truncated: boolean;
  selectedSections: string[];
  totalSections: number;
}

export type SearchResultKind = 'topic' | 'tribunal' | 'toc' | 'page';

export interface SearchOptions {
  limit?: number;
  preview?: boolean;
}

export interface SearchResult {
  name: string;
  title: string;
  url: string;
  kind: SearchResultKind;
  verified: boolean;
  snippet?: string;
}

export interface SearchResponse {
  query: string;
  results: SearchResult[];
  totalMatches: number;
  indexSource: 'live sitemap' | 'bundled snapshot';
  indexCount: number;
  bundledGeneratedAt?: string;
  relaxed: boolean;
  previewFailures: number;
}

export interface ParsedPageInput {
  name: string;
  anchor?: string;
}

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

interface LiveTitle {
  name: string;
  title: string;
  kind: PageKind;
  plainText: string;
  lastModified?: string;
}

interface SitemapIndex {
  expiresAt: number;
  names: string[];
  source: 'live sitemap' | 'bundled snapshot';
  generatedAt?: string;
}

interface BundledCatalog {
  generatedAt: string;
  pages: string[];
}

interface SearchCandidate {
  name: string;
  title: string;
  kind: SearchResultKind;
  sidebar: boolean;
  liveTitle: boolean;
  plainText?: string;
  score: number;
  unavailable?: boolean;
  previewError?: boolean;
}

let bundledCatalogMemo: BundledCatalog | undefined;

function loadBundledCatalog(): BundledCatalog {
  if (bundledCatalogMemo) return bundledCatalogMemo;
  try {
    const path = fileURLToPath(new URL('../data/catalog.json', import.meta.url));
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<BundledCatalog>;
    bundledCatalogMemo = {
      generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : '',
      pages: Array.isArray(raw.pages) ? raw.pages.filter((page): page is string => typeof page === 'string') : [],
    };
  } catch {
    bundledCatalogMemo = { generatedAt: '', pages: [] };
  }
  return bundledCatalogMemo;
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#0?39;/gi, "'");
}

export function parseSitemapNames(xml: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of xml.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)) {
    const loc = decodeXml(match[1].trim());
    let url: URL;
    try {
      url = new URL(loc);
    } catch {
      continue;
    }
    if (!SITE_HOSTS.has(url.hostname.toLowerCase())) continue;
    const name = url.searchParams.get('name')?.trim();
    if (!name || !PAGE_SLUG_RE.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

function safeDecodeHash(hash: string): string {
  const raw = hash.replace(/^#/, '');
  try {
    return decodeURIComponent(raw.replace(/\+/g, '%20'));
  } catch {
    return raw;
  }
}

function nameFromSiteUrl(url: URL): ParsedPageInput {
  if (url.username || url.password) {
    throw new InputError('IsThatLegal.ca URLs must not contain credentials.');
  }
  if (!SITE_HOSTS.has(url.hostname.toLowerCase())) {
    throw new InputError('Only IsThatLegal.ca URLs are supported. Pass a page slug or an isthatlegal.ca URL.');
  }
  const anchor = url.hash ? safeDecodeHash(url.hash) : undefined;
  if (url.pathname === '/' || url.pathname === '') {
    if (!url.search) return { name: 'homepage', ...(anchor ? { anchor } : {}) };
    const rootName = url.searchParams.get('name')?.trim();
    if (!rootName) {
      throw new InputError('The IsThatLegal.ca URL must include a non-empty name=... parameter.');
    }
    if (!PAGE_SLUG_RE.test(rootName)) {
      throw new InputError(`"${rootName}" is not a valid IsThatLegal.ca page name.`);
    }
    return { name: rootName, ...(anchor ? { anchor } : {}) };
  }
  if (url.pathname !== '/index.php') {
    throw new InputError('Only IsThatLegal.ca homepage and index.php page URLs are supported.');
  }
  const name = url.searchParams.get('name')?.trim();
  if (!name) {
    if (!url.search) return { name: 'homepage', ...(anchor ? { anchor } : {}) };
    throw new InputError('The IsThatLegal.ca URL must include a non-empty name=... parameter.');
  }
  if (!PAGE_SLUG_RE.test(name)) {
    throw new InputError(`"${name}" is not a valid IsThatLegal.ca page name.`);
  }
  return { name, ...(anchor ? { anchor } : {}) };
}

/** Accepts a page slug, an IsThatLegal.ca page URL, or an `index.php?name=...` fragment. */
export function parsePageInput(input: string): ParsedPageInput {
  const raw = input.trim();
  if (!raw) throw new InputError('Provide a page slug, an IsThatLegal.ca page URL, or an index.php?name=... value.');
  if (raw.length > 2048) throw new InputError('The page identifier is too long.');

  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new InputError(`"${input}" is not a valid URL.`);
    }
    return nameFromSiteUrl(url);
  }

  if (/^(\/|index\.php\b|\?name=|name=)/i.test(raw)) {
    let normalized = raw;
    if (/^name=/i.test(normalized)) normalized = `/index.php?${normalized}`;
    else if (normalized.startsWith('?')) normalized = `/${normalized}`;
    try {
      return nameFromSiteUrl(new URL(normalized, 'https://www.isthatlegal.ca/'));
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError(`"${input}" is not a valid IsThatLegal.ca page reference.`);
    }
  }

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Keep the raw value; validation below will reject invalid characters.
  }
  if (!PAGE_SLUG_RE.test(decoded)) {
    throw new InputError(
      `"${input}" is not a valid page slug. Pass a page slug such as "employment" or "torts.defamation", an IsThatLegal.ca URL, or use isthatlegal_search / isthatlegal_list_topics first.`,
    );
  }
  return { name: decoded.toLowerCase() === 'home' ? 'homepage' : decoded };
}

export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function sliceText(
  text: string,
  offset: number,
  maxChars: number,
): { text: string; offset: number; totalChars: number; nextOffset?: number } {
  // Array.from keeps surrogate pairs (e.g. rare CJK extension characters) intact.
  const chars = Array.from(text);
  const totalChars = chars.length;
  const start = clampInt(offset, 0, 0, totalChars);
  const count = clampInt(maxChars, 16_000, 1, 50_000);
  const end = Math.min(totalChars, start + count);
  const slice = chars.slice(start, end).join('');
  return {
    text: slice,
    offset: start,
    totalChars,
    ...(end < totalChars ? { nextOffset: end } : {}),
  };
}

function humanizeSegment(segment: string): string {
  return segment
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word, index) => {
      const lower = word.toLowerCase();
      // Preserve short all-caps tokens used as table-of-contents suffixes or
      // acronyms in slugs (e.g. "administrative-A", "SPPA.abuse", "JR").
      if (/^[A-Z0-9]{1,5}$/.test(word) && /[A-Z]/.test(word)) return word;
      if (index > 0 && SMALL_WORDS.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

export function inferTitleFromSlug(name: string): string {
  if (name.toLowerCase() === 'homepage') return 'IsThatLegal.ca Home';
  const dot = name.indexOf('.');
  if (dot < 0) return humanizeSegment(name);
  const group = humanizeSegment(name.slice(0, dot));
  const rest = humanizeSegment(name.slice(dot + 1));
  return rest ? `${group} — ${rest}` : group;
}

function tokenizeQuery(query: string): string[] {
  const words = normalizeForMatch(query).split(' ').filter(Boolean);
  return words.filter((word) => !STOP_WORDS.has(word));
}

function makeSnippet(text: string, tokens: string[]): string | undefined {
  const cleaned = cleanText(text);
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  let firstIndex = Number.POSITIVE_INFINITY;
  for (const token of tokens) {
    const index = lower.indexOf(token);
    if (index >= 0 && index < firstIndex) firstIndex = index;
  }
  if (!Number.isFinite(firstIndex)) {
    const short = cleaned.length > 280 ? `${cleaned.slice(0, 280).trimEnd()}…` : cleaned;
    return short;
  }
  let start = Math.max(0, firstIndex - 110);
  if (start > 0) {
    const nextSpace = cleaned.indexOf(' ', start);
    if (nextSpace >= 0 && nextSpace < firstIndex) start = nextSpace + 1;
  }
  let end = Math.min(cleaned.length, start + 310);
  if (end < cleaned.length) {
    const previousSpace = cleaned.lastIndexOf(' ', end);
    if (previousSpace > firstIndex) end = previousSpace;
  }
  const snippet = cleaned.slice(start, end).trim();
  return `${start > 0 ? '…' : ''}${snippet}${end < cleaned.length ? '…' : ''}`;
}

export class IsThatLegalService {
  readonly config: AppConfig;
  readonly fetcher: PoliteFetcher;

  private readonly parsedCache = new Map<string, CacheEntry<ParsedPage>>();
  private readonly titleCache = new Map<string, LiveTitle>();
  private sidebarCache?: CacheEntry<SidebarEntry[]>;
  private sitemapCache?: SitemapIndex;

  constructor(config: AppConfig, fetcher?: PoliteFetcher) {
    this.config = config;
    this.fetcher =
      fetcher ??
      new PoliteFetcher({
        baseUrl: config.fetchBaseUrl,
        userAgent: config.userAgent,
        timeoutMs: config.requestTimeoutMs,
        minIntervalMs: config.minRequestIntervalMs,
        maxRetries: config.maxRetries,
        cacheMaxEntries: config.cacheMaxEntries,
      });
  }

  clearCaches(): void {
    this.parsedCache.clear();
    this.titleCache.clear();
    this.sidebarCache = undefined;
    this.sitemapCache = undefined;
    this.fetcher.clearCache();
  }

  private rememberPage(page: ParsedPage): void {
    const key = page.name.toLowerCase();
    this.titleCache.delete(key);
    this.titleCache.set(key, {
      name: page.name,
      title: page.title,
      kind: page.kind,
      plainText: page.plainText,
      ...(page.lastModified ? { lastModified: page.lastModified } : {}),
    });
    while (this.titleCache.size > TITLE_CACHE_ENTRIES) {
      const oldest = this.titleCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.titleCache.delete(oldest);
    }
  }

  async getSidebar(): Promise<SidebarEntry[]> {
    if (this.sidebarCache && this.sidebarCache.expiresAt > Date.now()) {
      return this.sidebarCache.value;
    }
    const fetched = await this.fetcher.fetchText(this.fetcher.buildUrl('/'), this.config.pageCacheTtlMs);
    const entries = extractSidebar(fetched.text);
    if (entries.length === 0) {
      throw new UpstreamError(
        'Could not find the topic index on IsThatLegal.ca’s homepage. The site layout may have changed.',
        fetched.url,
      );
    }
    this.sidebarCache = { expiresAt: Date.now() + this.config.pageCacheTtlMs, value: entries };
    return entries;
  }

  async listTopics(options: ListTopicsOptions = {}): Promise<ListTopicsResult> {
    const category: TopicCategoryFilter = options.category ?? 'topics';
    const limit = clampInt(options.limit, 100, 1, 400);
    const offset = clampInt(options.offset, 0, 0, 100_000);
    const query = options.query?.trim() || undefined;
    const tokens = query ? tokenizeQuery(query) : [];
    if (query && tokens.length === 0) {
      throw new InputError(
        'Filter query must contain at least one meaningful word; common words such as "the", "of", and "and" are ignored.',
      );
    }
    const entries = await this.getSidebar();

    const filtered = entries.filter((entry) => {
      if (category !== 'all' && entry.category !== category) return false;
      if (!query) return true;
      const haystack = normalizeForMatch(`${entry.name} ${entry.slug} ${entry.note ?? ''}`);
      return tokens.every((token) => haystack.includes(token));
    });

    const matchingCategory = entries.filter((entry) => category === 'all' || entry.category === category);
    return {
      entries: filtered.slice(offset, offset + limit),
      totalMatching: filtered.length,
      totalAll: matchingCategory.length,
      offset,
      limit,
      category,
      ...(query ? { query } : {}),
    };
  }

  async fetchParsedPage(input: string): Promise<ParsedPage> {
    const { name } = parsePageInput(input);
    const key = name.toLowerCase();
    const cached = this.parsedCache.get(key);
    if (cached) {
      if (cached.expiresAt > Date.now()) return cached.value;
      this.parsedCache.delete(key);
    }

    const fetchUrl = this.fetcher.buildUrl(`index.php?name=${encodeURIComponent(name)}`);
    let html: string;
    try {
      const result = await this.fetcher.fetchText(fetchUrl, this.config.pageCacheTtlMs);
      html = result.text;
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) {
        throw new PageNotFoundError(name);
      }
      throw error;
    }

    const parsed = parsePageHtml(html, {
      name,
      publicBaseUrl: this.config.publicBaseUrl,
      sourceUrl: publicPageUrl(this.config.publicBaseUrl, name),
    });
    if (parsed.isNotFound) throw new PageNotFoundError(name);

    this.parsedCache.delete(key);
    this.parsedCache.set(key, { expiresAt: Date.now() + this.config.pageCacheTtlMs, value: parsed });
    while (this.parsedCache.size > DEFAULT_PARSED_CACHE_ENTRIES) {
      const oldest = this.parsedCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.parsedCache.delete(oldest);
    }

    if (parsed.sidebar.length > 0) {
      this.sidebarCache = { expiresAt: Date.now() + this.config.pageCacheTtlMs, value: parsed.sidebar };
    }
    this.rememberPage(parsed);
    return parsed;
  }

  private async resolveTopicInput(input: string): Promise<{ name: string; entry?: SidebarEntry }> {
    const trimmed = input.trim();
    if (!trimmed) throw new InputError('Provide a topic name or slug (for example, "employment" or "ADMINISTRATIVE").');

    let sidebar: SidebarEntry[] = [];
    try {
      sidebar = await this.getSidebar();
    } catch {
      sidebar = [];
    }

    const wantedNorm = normalizeForMatch(trimmed);
    const wantedLower = trimmed.toLowerCase();
    let matches = sidebar.filter(
      (entry) =>
        entry.slug.toLowerCase() === wantedLower ||
        entry.name.toLowerCase() === wantedLower ||
        (wantedNorm !== '' && normalizeForMatch(entry.name) === wantedNorm),
    );

    if (matches.length === 0) {
      try {
        const parsed = parsePageInput(trimmed);
        matches = sidebar.filter((entry) => entry.slug.toLowerCase() === parsed.name.toLowerCase());
      } catch {
        // Not a slug/URL; fall through to title matching.
      }
    }

    if (matches.length === 0 && wantedNorm) {
      const partial = sidebar.filter((entry) => {
        const entryNorm = normalizeForMatch(entry.name);
        // Only match when the query is contained in the sidebar name, never
        // the reverse: "tort" may suggest "Torts", but "employment-A" must not
        // collapse to "Employment".
        return entryNorm && entryNorm.includes(wantedNorm);
      });
      if (partial.length === 1) matches = partial;
      else if (partial.length > 1) {
        throw new InputError(
          `Topic "${input}" is ambiguous. Matches: ${partial
            .slice(0, 8)
            .map((entry) => `${entry.name} (${entry.slug})`)
            .join(', ')}. Call isthatlegal_list_topics to see the full list.`,
        );
      }
    }

    if (matches.length > 0) return { name: matches[0].slug, entry: matches[0] };

    // If the sidebar was unavailable, a plain slug may still resolve.
    if (sidebar.length === 0) {
      const { name } = parsePageInput(trimmed);
      return { name };
    }

    const names = sidebar
      .slice(0, 10)
      .map((entry) => `${entry.name} (${entry.slug})`)
      .join(', ');
    throw new InputError(
      `No topic or tribunal page matches "${input}". Try isthatlegal_list_topics, isthatlegal_search, or isthatlegal_read_page. Examples: ${names}.`,
    );
  }

  private collectLinkedPages(page: ParsedPage): string[] {
    const seen = new Set<string>([page.name.toLowerCase()]);
    const targets: string[] = [];
    for (const match of page.markdown.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) {
      let url: URL;
      try {
        url = new URL(match[1]);
      } catch {
        continue;
      }
      if (!SITE_HOSTS.has(url.hostname.toLowerCase())) continue;
      if (url.pathname !== '/index.php') continue;
      const target = url.searchParams.get('name')?.trim();
      if (!target) continue;
      const key = target.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(target);
      if (targets.length >= 30) break;
    }
    return targets;
  }

  async getTopic(
    topicInput: string,
    options: { offset?: number; maxChars?: number } = {},
  ): Promise<ReadPageResult> {
    const { name, entry } = await this.resolveTopicInput(topicInput);
    const page = await this.fetchParsedPage(name);
    if (page.kind === 'toc') {
      throw new InputError(
        `"${name}" is a subject table of contents, not a topic overview. Call isthatlegal_get_toc with page "${name}" and optionally a section heading or anchor.`,
      );
    }
    if (page.kind !== 'topic' && !entry) {
      throw new InputError(
        `"${name}" is not listed as a legal topic or tribunal overview. Use isthatlegal_read_page for individual pages, or isthatlegal_list_topics / isthatlegal_search to find the right page.`,
      );
    }

    const sliced = sliceText(page.markdown, options.offset ?? 0, options.maxChars ?? 16_000);
    return {
      page,
      body: sliced.text,
      offset: sliced.offset,
      totalChars: sliced.totalChars,
      ...(sliced.nextOffset !== undefined ? { nextOffset: sliced.nextOffset } : {}),
      tocPages: this.collectLinkedPages(page),
    };
  }

  async readPage(input: string, options: ReadPageOptions = {}): Promise<ReadPageResult> {
    const { name, anchor } = parsePageInput(input);
    const page = await this.fetchParsedPage(name);
    const sectionQuery = (options.section ?? anchor ?? '').trim();
    let body = page.markdown;
    let selectedSection: string | undefined;

    if (sectionQuery) {
      if (page.toc && page.toc.sections.length > 0) {
        const match = findTocSection(page.toc.sections, sectionQuery);
        if (match.match) {
          body = renderTocSection(match.match);
          selectedSection = match.match.heading;
        } else if (match.ambiguous) {
          throw new InputError(
            `Section "${sectionQuery}" is ambiguous in "${page.title}". Matches: ${match.ambiguous
              .map((section) => section.heading)
              .join('; ')}.`,
          );
        } else {
          const markdownMatch = extractMarkdownSection(page.markdown, sectionQuery);
          if (markdownMatch.markdown) {
            body = markdownMatch.markdown;
            selectedSection = markdownMatch.heading;
          } else {
            throw new InputError(
              `No section matches "${sectionQuery}" in "${page.title}". Call isthatlegal_get_toc with page "${page.name}" to list available sections.`,
            );
          }
        }
      } else {
        const markdownMatch = extractMarkdownSection(page.markdown, sectionQuery);
        if (markdownMatch.markdown) {
          body = markdownMatch.markdown;
          selectedSection = markdownMatch.heading;
        } else if (markdownMatch.ambiguous) {
          throw new InputError(
            `Section "${sectionQuery}" is ambiguous in "${page.title}". Matches: ${markdownMatch.ambiguous.join('; ')}.`,
          );
        } else {
          const available = page.markdown
            .split('\n')
            .map((line) => /^#{1,6}\s+(.+?)\s*$/.exec(line)?.[1])
            .filter((heading): heading is string => Boolean(heading))
            .slice(0, 12);
          throw new InputError(
            `No heading or section matches "${sectionQuery}" in "${page.title}".${
              available.length ? ` Headings include: ${available.join('; ')}.` : ''
            }`,
          );
        }
      }
    }

    const sliced = sliceText(body, options.offset ?? 0, options.maxChars ?? 16_000);
    return {
      page,
      body: sliced.text,
      offset: sliced.offset,
      totalChars: sliced.totalChars,
      ...(sliced.nextOffset !== undefined ? { nextOffset: sliced.nextOffset } : {}),
      ...(selectedSection ? { selectedSection } : {}),
    };
  }

  async getToc(pageInput: string, options: GetTocOptions = {}): Promise<GetTocResult> {
    const { name } = parsePageInput(pageInput);
    const page = await this.fetchParsedPage(name);
    if (!page.toc || page.toc.sections.length === 0) {
      throw new InputError(
        `"${name}" is not a subject table of contents with named sections. Use isthatlegal_get_topic for a topic overview, or isthatlegal_read_page for an individual page.`,
      );
    }

    let selected: TocSection[] = page.toc.sections;
    const sectionQuery = options.section?.trim();
    if (sectionQuery) {
      const match = findTocSection(page.toc.sections, sectionQuery);
      if (match.match) {
        selected = [match.match];
      } else if (match.ambiguous) {
        throw new InputError(
          `Section "${sectionQuery}" is ambiguous in "${page.title}". Matches: ${match.ambiguous
            .map((section) => section.heading)
            .join('; ')}.`,
        );
      } else {
        const firstFew = page.toc.sections.slice(0, 10).map((section) => section.heading).join('; ');
        throw new InputError(
          `No section matches "${sectionQuery}" in "${page.title}". Call isthatlegal_get_toc without a section to see all ${page.toc.sections.length} sections. Examples: ${firstFew}.`,
        );
      }
    }

    const full = selected.map(renderTocSection).join('\n\n');
    const sliced = sliceText(full, 0, options.maxChars ?? 24_000);
    return {
      page,
      body: sliced.text,
      totalChars: sliced.totalChars,
      truncated: sliced.nextOffset !== undefined,
      selectedSections: selected.map((section) => section.heading),
      totalSections: page.toc.sections.length,
    };
  }

  private async getSitemapIndex(): Promise<SitemapIndex> {
    if (this.sitemapCache && this.sitemapCache.expiresAt > Date.now()) return this.sitemapCache;

    try {
      const fetched = await this.fetcher.fetchText(this.fetcher.buildUrl('sitemap.xml'), this.config.sitemapCacheTtlMs);
      const names = parseSitemapNames(fetched.text);
      if (names.length < 100) {
        throw new UpstreamError('IsThatLegal.ca returned an unexpectedly small sitemap.', fetched.url);
      }
      this.sitemapCache = {
        expiresAt: Date.now() + this.config.sitemapCacheTtlMs,
        names,
        source: 'live sitemap',
      };
    } catch (error) {
      const catalog = loadBundledCatalog();
      this.sitemapCache = {
        expiresAt: Date.now() + Math.min(this.config.sitemapCacheTtlMs, BUNDLED_CATALOG_TTL_MS),
        names: catalog.pages,
        source: 'bundled snapshot',
        ...(catalog.generatedAt ? { generatedAt: catalog.generatedAt } : {}),
      };
      if (catalog.pages.length === 0) throw error;
    }
    return this.sitemapCache;
  }

  private buildCandidates(sidebar: SidebarEntry[], sitemap: SitemapIndex): SearchCandidate[] {
    const byKey = new Map<string, SearchCandidate>();

    for (const entry of sidebar) {
      const key = entry.slug.toLowerCase();
      const live = this.titleCache.get(key);
      byKey.set(key, {
        name: entry.slug,
        title: entry.name,
        kind: entry.category === 'topics' ? 'topic' : 'tribunal',
        sidebar: true,
        liveTitle: Boolean(live),
        ...(live ? { plainText: live.plainText } : {}),
        score: 0,
      });
    }

    for (const name of sitemap.names) {
      const key = name.toLowerCase();
      if (byKey.has(key)) continue;
      const live = this.titleCache.get(key);
      let kind: SearchResultKind = 'page';
      if (live) {
        if (live.kind === 'toc') kind = 'toc';
        else if (live.kind === 'topic') kind = 'topic';
        else if (live.kind === 'home') kind = 'page';
      }
      byKey.set(key, {
        name,
        title: live?.title || inferTitleFromSlug(name),
        kind,
        sidebar: false,
        liveTitle: Boolean(live),
        ...(live ? { plainText: live.plainText } : {}),
        score: 0,
      });
    }

    // Include pages discovered from live requests that may be newer than the fallback snapshot.
    for (const [key, live] of this.titleCache) {
      if (byKey.has(key)) continue;
      const kind: SearchResultKind = live.kind === 'toc' ? 'toc' : live.kind === 'topic' ? 'topic' : 'page';
      byKey.set(key, {
        name: live.name,
        title: live.title,
        kind,
        sidebar: false,
        liveTitle: true,
        plainText: live.plainText,
        score: 0,
      });
    }

    return [...byKey.values()];
  }

  private scoreCandidates(
    candidates: SearchCandidate[],
    query: string,
    tokens: string[],
    requireAll: boolean,
  ): SearchCandidate[] {
    const fullQuery = normalizeForMatch(query);
    const phrase = tokens.join(' ');
    const scored: SearchCandidate[] = [];

    for (const candidate of candidates) {
      const slugNorm = normalizeForMatch(candidate.name);
      const titleNorm = normalizeForMatch(candidate.title);
      const slugWords = slugNorm.split(' ').filter((word) => word && !STOP_WORDS.has(word));
      const titleWords = titleNorm.split(' ').filter((word) => word && !STOP_WORDS.has(word));
      const compactSlug = slugWords.join(' ');
      const compactTitle = titleWords.join(' ');
      const haystack = `${slugNorm} ${titleNorm}`;

      let matched = 0;
      for (const token of tokens) {
        if (haystack.includes(token)) matched += 1;
      }
      if (requireAll && matched < tokens.length) continue;
      if (!requireAll && matched === 0) continue;

      let score = 0;
      if (slugNorm === fullQuery || titleNorm === fullQuery || compactSlug === phrase) score += 100;
      else if (compactSlug.includes(phrase)) score += 55;
      if (compactTitle.includes(phrase)) score += 45;
      if (compactSlug.startsWith(phrase) || compactTitle.startsWith(phrase)) score += 20;
      if (compactSlug.endsWith(` ${phrase}`)) score += 12;

      const slugWordSet = new Set(slugWords);
      const titleWordSet = new Set(titleWords);
      for (const token of tokens) {
        if (slugWordSet.has(token)) score += 6;
        else if (titleWordSet.has(token)) score += 4;
        else score += 2;
      }
      if (!requireAll) score += matched * 15;
      if (candidate.sidebar) score += 18;
      if (candidate.kind === 'topic') score += 8;
      if (candidate.name.includes('.')) score += 3;
      if (/-\d+$/.test(candidate.name)) score -= 7;
      if (/^zzz/i.test(candidate.name)) score -= 60;

      scored.push({ ...candidate, score });
    }

    scored.sort(
      (left, right) =>
        right.score - left.score ||
        left.name.length - right.name.length ||
        left.name.localeCompare(right.name),
    );
    return scored;
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
    const trimmed = query.trim();
    if (!normalizeForMatch(trimmed)) throw new InputError('Search query must contain letters or numbers.');
    const tokens = tokenizeQuery(trimmed);
    if (tokens.length === 0) {
      throw new InputError(
        'Search query must contain at least one meaningful word; common words such as "the", "of", and "and" are ignored.',
      );
    }
    const limit = clampInt(options.limit, 10, 1, 25);
    const preview = options.preview ?? true;

    const [sitemap, sidebar] = await Promise.all([
      this.getSitemapIndex(),
      this.getSidebar().catch(() => [] as SidebarEntry[]),
    ]);
    const candidates = this.buildCandidates(sidebar, sitemap);

    let relaxed = false;
    let ranked = this.scoreCandidates(candidates, trimmed, tokens, true);
    if (ranked.length === 0 && tokens.length > 1) {
      relaxed = true;
      ranked = this.scoreCandidates(candidates, trimmed, tokens, false);
    }
    const totalMatches = ranked.length;
    const pool = ranked.slice(0, Math.min(ranked.length, limit + 4));

    let previewFailures = 0;
    if (preview) {
      const previewTargets = pool.filter((candidate) => !candidate.liveTitle && !candidate.sidebar).slice(0, Math.min(limit, 3));
      const fetched = await Promise.allSettled(previewTargets.map((candidate) => this.fetchParsedPage(candidate.name)));
      fetched.forEach((outcome, index) => {
        const candidate = previewTargets[index];
        if (outcome.status === 'fulfilled') {
          const page = outcome.value;
          candidate.title = page.title;
          candidate.kind =
            page.kind === 'toc' ? 'toc' : page.kind === 'topic' ? (candidate.kind === 'tribunal' ? 'tribunal' : 'topic') : 'page';
          candidate.liveTitle = true;
          candidate.plainText = page.plainText;
        } else if (outcome.reason instanceof PageNotFoundError) {
          candidate.unavailable = true;
        } else {
          candidate.previewError = true;
          previewFailures += 1;
        }
      });
    }

    const results: SearchResult[] = [];
    for (const candidate of pool) {
      if (candidate.unavailable) continue;
      const verified = candidate.sidebar || candidate.liveTitle;
      const snippet = preview && candidate.plainText ? makeSnippet(candidate.plainText, tokens) : undefined;
      results.push({
        name: candidate.name,
        title: candidate.title,
        url: publicPageUrl(this.config.publicBaseUrl, candidate.name),
        kind: candidate.kind,
        verified,
        ...(snippet ? { snippet } : {}),
      });
      if (results.length >= limit) break;
    }

    return {
      query: trimmed,
      results,
      totalMatches,
      indexSource: sitemap.source,
      indexCount: candidates.length,
      ...(sitemap.source === 'bundled snapshot' && sitemap.generatedAt
        ? { bundledGeneratedAt: sitemap.generatedAt }
        : {}),
      relaxed,
      previewFailures,
    };
  }
}
