import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, type AppConfig } from '../src/config.js';
import { UpstreamError } from '../src/errors.js';
import type { PoliteFetcher } from '../src/fetcher.js';
import { IsThatLegalService } from '../src/service.js';

export const PUBLIC_BASE = 'https://www.isthatlegal.ca';

export function fixture(name: string): string {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  return readFileSync(path, 'utf8');
}

export type StubRoute = string | Error | (() => string | Error);

/**
 * In-memory stand-in for PoliteFetcher for offline service tests. Routes are
 * keyed by URL pathname + search, e.g. "/" or "/index.php?name=employment".
 */
export class StubFetcher {
  readonly requests: string[] = [];
  readonly cacheSize = 0;
  readonly base = 'http://upstream.test';

  constructor(private readonly routes: Record<string, StubRoute>) {}

  buildUrl(pathAndQuery: string): string {
    return new URL(pathAndQuery.replace(/^\//, ''), `${this.base}/`).toString();
  }

  clearCache(): void {
    this.requests.length = 0;
  }

  async fetchText(url: string): Promise<{ text: string; url: string; fromCache: boolean }> {
    const parsed = new URL(url);
    const key = `${parsed.pathname}${parsed.search}`;
    this.requests.push(key);
    if (!(key in this.routes)) {
      throw new UpstreamError(`stub: no route for ${key}`, url, { status: 404 });
    }
    const route = this.routes[key];
    const value = typeof route === 'function' ? route() : route;
    if (value instanceof Error) throw value;
    return { text: value, url, fromCache: false };
  }
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({}),
    minRequestIntervalMs: 0,
    ...overrides,
  };
}

export function serviceWith(
  routes: Record<string, StubRoute>,
  overrides: Partial<AppConfig> = {},
): { service: IsThatLegalService; fetcher: StubFetcher; config: AppConfig } {
  const config = testConfig(overrides);
  const fetcher = new StubFetcher(routes);
  const service = new IsThatLegalService(config, fetcher as unknown as PoliteFetcher);
  return { service, fetcher, config };
}

export function articleHtml(title: string, body: string): string {
  return `<!DOCTYPE html><html><head><title>${title}</title></head><body>
    <table><tr><td width="15%" valign="top"><h3><i>TOPICS</i></h3><ul><li><a href="index.php?name=employment">Employment</a></li><li><a href="index.php?name=torts">Torts</a></li></ul><font>TRIBUNALS</font><b>ONTARIO</b><ul><li><a href="index.php?name=OLRB">OLRB</a></li></ul><b>FEDERAL</b><ul><li><a href="index.php?name=FPSLREB">FPSLREB</a></li></ul></td>
    <td width="69%" valign="top"><span class="text1"><blockquote>${body}</blockquote></span></td></tr></table>
    <div class="text3">Last modified: 01-01-26</div></body></html>`;
}

export const MINI_HOMEPAGE = `<!DOCTYPE html><html><head><title>Home</title></head><body>
<table><tr><td width="15%" valign="top"><h3><i>TOPICS</i></h3><ul>
<li><a href="index.php?name=employment"><i>Employment</i></a><br />
<li><a href="index.php?name=torts"><i>Torts</i></a> [with Guide]<br />
<li><a href="index.php?name=ADMINISTRATIVE"><i>ADMINISTRATIVE</i></a><br />
</ul><font face="stencil">TRIBUNALS</a></font><br /><b>ONTARIO</b><br />
<li><a href="index.php?name=OLRB">Ontario Labour Relations Board</a><br />
<li><a href="index.php?name=HRTO">Human Rights Tribunal of Ontario</a><br />
<b>FEDERAL</b><br />
<li><a href="index.php?name=FPSLREB">Federal Public Sector Labour Relations and Employment Board</a><br />
</td><td width="69%" valign="top"><span class="text1"><blockquote><h1>Home</h1><p>Welcome.</p></blockquote></span></td></tr></table></body></html>`;

export const MINI_EMPLOYMENT = articleHtml(
  'Employment',
  `<h1>Employment</h1><h2>OVERVIEW</h2><p>Overview of employment law.</p><h2>SUBJECTS</h2><p><a href="index.php?name=employment-A#WRONGFUL%20DISMISSAL">WRONGFUL DISMISSAL</a></p>`,
);

export const MINI_TORTS = articleHtml(
  'Torts',
  `<h1>Torts</h1><h2>OVERVIEW</h2><p>Overview of tort law.</p><h2>SUBJECTS</h2><p><a href="index.php?name=torts.defamation">Defamation</a></p>`,
);

export const MINI_TOC = articleHtml(
  'Employment - Subject Table of Contents (A)',
  `<h2>Employment - Subject Table of Contents (A)</h2>
   <hr><a name="OVERVIEW"><b>OVERVIEW</b></a><br />
   <a href="index.php?name=employment.wrongful-dismissal">Employment Cases - Wrongful Dismissal</a><br />
   <hr><a name="WRONGFUL DISMISSAL"><b>WRONGFUL DISMISSAL</b></a> <u>[with Guide]</u><br />
   <a href="index.php?name=employment.wrongful-dismissal">Employment Cases - Wrongful Dismissal</a> [#EMP]<br />
   |||Cases on dismissal [<a href="https://www.canlii.org/en/ca/scc/doc/2020/2020scc1/2020scc1.html">CanLII</a>]<br />`,
);

export const MINI_ARTICLE = articleHtml(
  'Employment - Wrongful Dismissal',
  `<h2><a href="index.php?name=employment">Employment</a> - Wrongful Dismissal</h2>
   <p><b>Boyer v. Callidus Capital Corporation</b> (Ont CA, 2025) discusses wrongful dismissal and reasonable notice.</p>
   <p>See also <a href="https://www.canlii.org/en/on/onca/doc/2025/2025onca1/2025onca1.html">2025 ONCA 1</a>.</p>
   <h2>Just Cause</h2>
   <p>Just cause requires misconduct.</p>
   <h2>Remedies</h2>
   <p>Remedies include notice and severance.</p>`,
);

export const MINI_NOISE = articleHtml(
  'Torts - Defamation',
  `<h2><a href="index.php?name=torts">Torts</a> - Defamation</h2><p>Defamation law in Ontario.</p>`,
);

const CORE_SITEMAP_URLS = [
  'employment',
  'torts',
  'employment-A',
  'employment.wrongful-dismissal',
  'torts.defamation',
  'torts.negligence-duty-of-care',
  'zzztermination_wrongful_dismissal.employment_law',
  'missing.wrongful-dismissal',
  'employment.wrongful-dismissal', // duplicate on purpose
]
  .map((name) => `  <url><loc>https://www.isthatlegal.ca/index.php?name=${name}</loc></url>`)
  .join('\n');

// The service rejects sitemaps with fewer than 100 usable entries as
// suspicious, so pad the fixture with neutral filler pages.
const FILLER_SITEMAP_URLS = Array.from(
  { length: 100 },
  (_, index) =>
    `  <url><loc>https://www.isthatlegal.ca/index.php?name=filler-a${String(index + 1).padStart(3, '0')}</loc></url>`,
).join('\n');

export const MINI_SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${CORE_SITEMAP_URLS}
${FILLER_SITEMAP_URLS}
  <url><loc>https://evil.example/index.php?name=torts.bad</loc></url>
  <url><loc>https://www.isthatlegal.ca/sitemap.xml</loc></url>
</urlset>`;

/** Routes sufficient for offline search tests; missing wrongful-dismissal page simulates a stale sitemap entry. */
export function miniRoutes(overrides: Record<string, StubRoute> = {}): Record<string, StubRoute> {
  return {
    '/': MINI_HOMEPAGE,
    '/index.php?name=homepage': MINI_HOMEPAGE,
    '/sitemap.xml': MINI_SITEMAP,
    '/index.php?name=employment': MINI_EMPLOYMENT,
    '/index.php?name=torts': MINI_TORTS,
    '/index.php?name=employment-A': MINI_TOC,
    '/index.php?name=employment.wrongful-dismissal': MINI_ARTICLE,
    '/index.php?name=torts.defamation': MINI_NOISE,
    '/index.php?name=zzztermination_wrongful_dismissal.employment_law':
      '<!DOCTYPE html><html><head><title>404 Not Found</title></head><body><span class="text1"><blockquote><h1>404 Not Found</h1></blockquote></span></body></html>',
    ...overrides,
  };
}
