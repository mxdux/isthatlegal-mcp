import { describe, expect, it } from 'vitest';
import { InputError, PageNotFoundError, UpstreamError } from '../src/errors.js';
import {
  clampInt,
  inferTitleFromSlug,
  parsePageInput,
  parseSitemapNames,
  sliceText,
} from '../src/service.js';
import {
  articleHtml,
  MINI_ARTICLE,
  MINI_EMPLOYMENT,
  MINI_HOMEPAGE,
  MINI_SITEMAP,
  MINI_TOC,
  MINI_TORTS,
  miniRoutes,
  serviceWith,
} from './helpers.js';

const PAGE_404_HTML =
  '<!DOCTYPE html><html><head><title>404 Not Found</title></head><body><span class="text1"><blockquote><h1>404 Not Found</h1></blockquote></span></body></html>';

describe('parsePageInput', () => {
  it('accepts bare slugs, mixed case, percent-encoding, and home aliases', () => {
    expect(parsePageInput('employment')).toEqual({ name: 'employment' });
    expect(parsePageInput('  torts.defamation  ')).toEqual({ name: 'torts.defamation' });
    expect(parsePageInput('administrative-A')).toEqual({ name: 'administrative-A' });
    expect(parsePageInput('administrative%2Enature')).toEqual({ name: 'administrative.nature' });
    expect(parsePageInput('home')).toEqual({ name: 'homepage' });
    expect(parsePageInput('homepage')).toEqual({ name: 'homepage' });
  });

  it('accepts index.php references and ?name= / name= fragments', () => {
    expect(parsePageInput('index.php?name=employment')).toEqual({ name: 'employment' });
    expect(parsePageInput('/index.php?name=employment-A')).toEqual({ name: 'employment-A' });
    expect(parsePageInput('index.php?name=employment.wrongful-dismissal')).toEqual({
      name: 'employment.wrongful-dismissal',
    });
    expect(parsePageInput('?name=employment')).toEqual({ name: 'employment' });
    expect(parsePageInput('name=employment')).toEqual({ name: 'employment' });
    expect(parsePageInput('/index.php?name=employment-A#APPEALS%20(FROM%20CIVIL)')).toEqual({
      name: 'employment-A',
      anchor: 'APPEALS (FROM CIVIL)',
    });
  });

  it('accepts full IsThatLegal.ca URLs and extracts decoded fragments', () => {
    expect(parsePageInput('https://www.isthatlegal.ca/')).toEqual({ name: 'homepage' });
    expect(parsePageInput('https://www.isthatlegal.ca/index.php')).toEqual({ name: 'homepage' });
    expect(parsePageInput('https://isthatlegal.ca/index.php?name=employment')).toEqual({ name: 'employment' });
    expect(parsePageInput('http://www.isthatlegal.ca/index.php?name=employment-A#AGENT')).toEqual({
      name: 'employment-A',
      anchor: 'AGENT',
    });
    expect(parsePageInput('https://www.isthatlegal.ca/index.php?name=employment-A#APPEALS%20%28FROM%20CIVIL%29')).toEqual({
      name: 'employment-A',
      anchor: 'APPEALS (FROM CIVIL)',
    });
    expect(parsePageInput('https://www.isthatlegal.ca/?name=torts.defamation')).toEqual({
      name: 'torts.defamation',
    });
    expect(parsePageInput('https://www.isthatlegal.ca/index.php?name=employment-A#a+b')).toEqual({
      name: 'employment-A',
      anchor: 'a b',
    });
  });

  it('rejects empty, overlong, malformed, and non-site inputs', () => {
    const bad = [
      '',
      '   ',
      'a b',
      'index.php?name=',
      'index.php?name=../../etc/passwd',
      'index.php?name=foo+bar',
      'index.php?foo=bar',
      'https://www.isthatlegal.ca/cgi-bin/foo',
      'https://www.isthatlegal.ca/about',
      'https://www.isthatlegal.ca/index.php?foo=bar',
      'https://www.isthatlegal.ca/index.php?name=',
      'https://example.com/index.php?name=employment',
      'https://user:pass@www.isthatlegal.ca/index.php?name=employment',
      'https://www.isthatlegal.ca/?foo=bar',
      'javascript:alert(1)',
      'x'.repeat(2049),
    ];
    for (const input of bad) {
      expect(() => parsePageInput(input), input).toThrow(InputError);
    }
  });
});

describe('small service utilities', () => {
  it('clamps integers and slices by Unicode code point', () => {
    expect(clampInt(undefined, 10, 1, 25)).toBe(10);
    expect(clampInt(Number.NaN, 10, 1, 25)).toBe(10);
    expect(clampInt(-5, 10, 1, 25)).toBe(1);
    expect(clampInt(999, 10, 1, 25)).toBe(25);
    expect(clampInt(4.9, 10, 1, 25)).toBe(4);

    const sliced = sliceText('a😀b', 1, 1);
    expect(sliced).toEqual({ text: '😀', offset: 1, totalChars: 3, nextOffset: 2 });
    expect(sliceText('a😀b', 2, 10)).toEqual({ text: 'b', offset: 2, totalChars: 3 });
    expect(sliceText('a😀b', 99, 10)).toEqual({ text: '', offset: 3, totalChars: 3 });
    expect(sliceText('hello', 0, 0).text).toHaveLength(1);
    expect(sliceText('hello', 0, 999999).text).toBe('hello');
  });

  it('infers readable titles from slugs', () => {
    expect(inferTitleFromSlug('homepage')).toBe('IsThatLegal.ca Home');
    expect(inferTitleFromSlug('employment')).toBe('Employment');
    expect(inferTitleFromSlug('torts.defamation')).toBe('Torts — Defamation');
    expect(inferTitleFromSlug('torts.negligence-duty-of-care')).toBe('Torts — Negligence Duty of Care');
    expect(inferTitleFromSlug('administrative-A')).toBe('Administrative A');
    expect(inferTitleFromSlug('VAVILOV.JR-remedies')).toBe('Vavilov — JR Remedies');
    expect(inferTitleFromSlug('SPPA.abuse')).toBe('SPPA — Abuse');
    expect(inferTitleFromSlug('written_electronic_hearings.sppa')).toBe('Written Electronic Hearings — Sppa');
  });
});

describe('parseSitemapNames', () => {
  it('keeps unique valid IsThatLegal.ca page names and ignores other URLs', () => {
    const names = parseSitemapNames(MINI_SITEMAP);
    expect(names.slice(0, 8)).toEqual([
      'employment',
      'torts',
      'employment-A',
      'employment.wrongful-dismissal',
      'torts.defamation',
      'torts.negligence-duty-of-care',
      'zzztermination_wrongful_dismissal.employment_law',
      'missing.wrongful-dismissal',
    ]);
    expect(names).toHaveLength(108);
    expect(names.slice(8).every((name) => /^filler-a\d{3}$/.test(name))).toBe(true);
  });

  it('decodes XML entities, deduplicates case-insensitively, and validates slug characters', () => {
    const xml = `
      <loc>https://www.isthatlegal.ca/index.php?name=Alpha</loc>
      <loc>https://www.isthatlegal.ca/index.php?name=alpha</loc>
      <loc>https://www.isthatlegal.ca/index.php?name=beta%2Dgamma</loc>
      <loc>https://www.isthatlegal.ca/index.php?name=foo%20bar</loc>
      <loc>https://www.isthatlegal.ca/index.php?name=delta.epsilon</loc>
      <loc>http://isthatlegal.ca/index.php?name=zeta</loc>
      <loc>https://evil.example/index.php?name=eta</loc>
      <loc>not a url</loc>
      <loc>https://www.isthatlegal.ca/sitemap.xml</loc>`;
    expect(parseSitemapNames(xml)).toEqual(['Alpha', 'beta-gamma', 'delta.epsilon', 'zeta']);
  });
});

describe('IsThatLegalService live sitemap and sidebar', () => {
  it('lists and filters topics/tribunals and paginates', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());

    const topics = await service.listTopics();
    expect(topics.category).toBe('topics');
    expect(topics.entries.map((entry) => entry.slug)).toEqual(['employment', 'torts', 'ADMINISTRATIVE']);
    expect(topics.totalMatching).toBe(3);
    expect(topics.totalAll).toBe(3);
    expect(topics.entries.find((entry) => entry.slug === 'torts')?.note).toBe('with Guide');

    const ontario = await service.listTopics({ category: 'tribunals-ontario' });
    expect(ontario.entries.map((entry) => entry.slug)).toEqual(['OLRB', 'HRTO']);
    const federal = await service.listTopics({ category: 'tribunals-federal' });
    expect(federal.entries.map((entry) => entry.slug)).toEqual(['FPSLREB']);

    const all = await service.listTopics({ category: 'all' });
    expect(all.entries).toHaveLength(6);
    expect(all.totalAll).toBe(6);

    const filtered = await service.listTopics({ category: 'all', query: 'labour' });
    expect(filtered.entries.map((entry) => entry.slug)).toEqual(['OLRB', 'FPSLREB']);
    expect(filtered.totalMatching).toBe(2);
    expect(filtered.totalAll).toBe(6);

    const pageTwo = await service.listTopics({ limit: 1, offset: 1 });
    expect(pageTwo.entries.map((entry) => entry.slug)).toEqual(['torts']);
    expect(pageTwo).toMatchObject({ totalMatching: 3, totalAll: 3, offset: 1, limit: 1 });

    const clamped = await service.listTopics({ limit: 0, offset: -10 });
    expect(clamped.limit).toBe(1);
    expect(clamped.offset).toBe(0);

    const none = await service.listTopics({ category: 'all', query: 'unicorn' });
    expect(none.entries).toEqual([]);
    expect(none.totalMatching).toBe(0);

    // The homepage is fetched once and reused.
    expect(fetcher.requests).toEqual(['/']);
  });

  it('propagates upstream failures when the sidebar cannot be loaded', async () => {
    const { service } = serviceWith({});
    await expect(service.listTopics()).rejects.toBeInstanceOf(UpstreamError);
  });

  it('rejects a homepage without a recognizable topic sidebar', async () => {
    const { service } = serviceWith({ '/': '<html><body><p>Under maintenance</p></body></html>' });
    await expect(service.listTopics()).rejects.toThrow(/topic index/);
  });
});

describe('IsThatLegalService topics and pages', () => {
  it('resolves topic names/slugs and paginates topic content', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());
    const byName = await service.getTopic('Employment');
    expect(byName.page.name).toBe('employment');
    expect(byName.page.kind).toBe('topic');
    expect(byName.page.title).toBe('Employment');
    expect(byName.page.sourceUrl).toBe('https://www.isthatlegal.ca/index.php?name=employment');
    expect(byName.body).toContain('# Employment');
    expect(byName.body).toContain('Overview of employment law.');
    expect(byName.tocPages).toEqual(['employment-A']);

    const total = byName.totalChars;
    expect(byName.nextOffset).toBeUndefined();

    const first = await service.getTopic('employment', { maxChars: 20, offset: 0 });
    expect(first.body).toHaveLength(20);
    expect(first.totalChars).toBe(total);
    expect(first.nextOffset).toBe(20);

    const second = await service.getTopic('employment', { offset: 20, maxChars: 50000 });
    expect(second.body.length).toBe(total - 20);
    expect(second.nextOffset).toBeUndefined();
    expect(second.offset).toBe(20);

    // Parsed pages and sidebar are cached.
    const requestsAfterFirst = fetcher.requests.length;
    await service.getTopic('EMPLOYMENT', { maxChars: 5 });
    expect(fetcher.requests.length).toBe(requestsAfterFirst);
    expect(fetcher.requests).toEqual(['/', '/index.php?name=employment']);
  });

  it('resolves an unambiguous partial topic name', async () => {
    const { service } = serviceWith(miniRoutes());
    const result = await service.getTopic('tort');
    expect(result.page.name).toBe('torts');
    expect(result.page.title).toBe('Torts');
    expect(result.body).toContain('# Torts');
    expect(result.body).toContain('Overview of tort law.');
  });

  it('reports unknown, ambiguous, and non-topic inputs cleanly', async () => {
    const { service } = serviceWith(miniRoutes());
    await expect(service.getTopic('zzz-unknown')).rejects.toThrow(InputError);
    await expect(service.getTopic('zzz-unknown')).rejects.toThrow(/No topic or tribunal page matches/);

    // Many sidebar names contain "a"; that is ambiguous.
    await expect(service.getTopic('a')).rejects.toThrow(/ambiguous/);

    // A subject table of contents is not a topic overview.
    const routes = miniRoutes({
      '/': MINI_HOMEPAGE.replace(
        '<li><a href="index.php?name=ADMINISTRATIVE"><i>ADMINISTRATIVE</i></a><br />',
        '<li><a href="index.php?name=ADMINISTRATIVE"><i>ADMINISTRATIVE</i></a><br /><li><a href="index.php?name=employment-A">Employment Subjects</a><br />',
      ),
    });
    const withTocEntry = serviceWith(routes).service;
    const tocError = await withTocEntry.getTopic('employment-A').then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(tocError).toBeInstanceOf(InputError);
    expect((tocError as Error).message).toMatch(/subject table of contents/);
    expect((tocError as Error).message).toMatch(/isthatlegal_get_toc/);
  });

  it('can fetch a topic even when the homepage/sidebar is unavailable', async () => {
    const { service } = serviceWith({ '/index.php?name=employment': MINI_EMPLOYMENT });
    const result = await service.getTopic('employment');
    expect(result.page.title).toBe('Employment');
    expect(result.page.kind).toBe('topic');
  });

  it('reads pages by slug, URL, and fragment, with section selection and pagination', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());

    const full = await service.readPage('employment.wrongful-dismissal');
    expect(full.page.kind).toBe('article');
    expect(full.page.title).toBe('Employment - Wrongful Dismissal');
    expect(full.page.lastModified).toBe('01-01-26');
    expect(full.page.sourceUrl).toBe('https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal');
    expect(full.body).toContain('## [Employment](https://www.isthatlegal.ca/index.php?name=employment) - Wrongful Dismissal');
    expect(full.body).toContain('## Just Cause');
    expect(full.body).toContain('## Remedies');
    expect(full.selectedSection).toBeUndefined();

    const byUrl = await service.readPage('https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal');
    expect(byUrl.page.name).toBe('employment.wrongful-dismissal');
    // Served from the parsed-page cache.
    expect(fetcher.requests.filter((request) => request === '/index.php?name=employment.wrongful-dismissal')).toHaveLength(1);

    const section = await service.readPage('employment.wrongful-dismissal', { section: 'just cause' });
    expect(section.selectedSection).toBe('Just Cause');
    expect(section.body).toBe('## Just Cause\n\nJust cause requires misconduct.');
    expect(section.body).not.toContain('Remedies');

    const fragment = await service.readPage(
      'https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal#Remedies',
    );
    expect(fragment.selectedSection).toBe('Remedies');
    expect(fragment.body).toBe('## Remedies\n\nRemedies include notice and severance.');

    const sliced = await service.readPage('employment.wrongful-dismissal', { section: 'just cause', offset: 3, maxChars: 5 });
    expect(sliced.body).toBe('Just ');
    expect(sliced.selectedSection).toBe('Just Cause');
    expect(sliced.nextOffset).toBe(8);
    expect(sliced.totalChars).toBe('## Just Cause\n\nJust cause requires misconduct.'.length);

    await expect(service.readPage('employment.wrongful-dismissal', { section: 'nonexistent' })).rejects.toThrow(
      /No heading or section matches "nonexistent"/,
    );
    await expect(service.readPage('employment.wrongful-dismissal', { section: 'nonexistent' })).rejects.toThrow(
      /Headings include: .*Just Cause/,
    );
  });

  it('supports sections on TOC pages via readPage and points unmatched queries at get_toc', async () => {
    const { service } = serviceWith(miniRoutes());
    const overview = await service.readPage('employment-A', { section: 'overview' });
    expect(overview.selectedSection).toBe('OVERVIEW');
    expect(overview.body).toContain('## OVERVIEW');
    expect(overview.body).toContain('[Employment Cases - Wrongful Dismissal](https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal)');
    expect(overview.body).not.toContain('## WRONGFUL DISMISSAL');

    const viaFragment = await service.readPage('https://www.isthatlegal.ca/index.php?name=employment-A#WRONGFUL%20DISMISSAL');
    expect(viaFragment.selectedSection).toBe('WRONGFUL DISMISSAL');
    expect(viaFragment.body).toContain('## WRONGFUL DISMISSAL');
    expect(viaFragment.body).toContain('[CanLII](https://www.canlii.org/en/ca/scc/doc/2020/2020scc1/2020scc1.html)');
    expect(viaFragment.body).not.toContain('[#EMP]');

    await expect(service.readPage('employment-A', { section: 'no-such-section' })).rejects.toThrow(/isthatlegal_get_toc/);
    await expect(service.readPage('homepage', { section: 'overview' })).rejects.toThrow(InputError);
  });

  it('reports ambiguous headings in readPage', async () => {
    const page = articleHtml(
      'Ambiguous',
      '<h2>Note</h2><p>First note.</p><h2>Note</h2><p>Second note.</p>',
    );
    const { service } = serviceWith(miniRoutes({ '/index.php?name=ambiguous': page }));
    await expect(service.readPage('ambiguous', { section: 'note' })).rejects.toThrow(/ambiguous/i);
    await expect(service.readPage('ambiguous', { section: 'note' })).rejects.toThrow(/Note; Note/);
  });

  it('maps HTTP 404s and themed 404 pages to PageNotFoundError, but keeps other upstream errors', async () => {
    const { service } = serviceWith(
      miniRoutes({
        '/index.php?name=themed-404': PAGE_404_HTML,
        '/index.php?name=upstream-down': () => {
          throw new UpstreamError('upstream unavailable', 'http://upstream.test/index.php?name=upstream-down', { status: 503 });
        },
      }),
    );
    await expect(service.readPage('missing-route')).rejects.toBeInstanceOf(PageNotFoundError);
    await expect(service.readPage('themed-404')).rejects.toBeInstanceOf(PageNotFoundError);
    await expect(service.readPage('upstream-down')).rejects.toBeInstanceOf(UpstreamError);
    await expect(service.readPage('not a valid slug!')).rejects.toBeInstanceOf(InputError);
  });

  it('clears caches on request', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());
    await service.readPage('torts');
    expect(fetcher.requests.length).toBeGreaterThan(0);
    service.clearCaches();
    expect(fetcher.requests).toEqual([]);
    await service.listTopics();
    expect(fetcher.requests).toEqual(['/']);
  });
});

describe('IsThatLegalService.getToc', () => {
  it('returns all sections, one selected section, and truncation metadata', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());

    const all = await service.getToc('employment-A');
    expect(all.page.kind).toBe('toc');
    expect(all.page.title).toBe('Employment - Subject Table of Contents (A)');
    expect(all.selectedSections).toEqual(['OVERVIEW', 'WRONGFUL DISMISSAL']);
    expect(all.totalSections).toBe(2);
    expect(all.truncated).toBe(false);
    expect(all.body).toContain('## OVERVIEW');
    expect(all.body).toContain('## WRONGFUL DISMISSAL');
    expect(all.body).toContain('- [Employment Cases - Wrongful Dismissal](https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal)');
    expect(all.body).toContain('- Cases on dismissal [[CanLII](https://www.canlii.org/en/ca/scc/doc/2020/2020scc1/2020scc1.html)]');
    expect(all.body).not.toContain('|||');
    expect(all.body).not.toContain('[#EMP]');
    expect(all.totalChars).toBe(all.body.length);

    const one = await service.getToc('employment-A', { section: 'wrongful dismissal' });
    expect(one.selectedSections).toEqual(['WRONGFUL DISMISSAL']);
    expect(one.totalSections).toBe(2);
    expect(one.body).toMatch(/^## WRONGFUL DISMISSAL\n\n_\[with Guide\]_\n\n- /);
    expect(one.body).toContain('\n- Cases on dismissal');
    expect(one.body).toContain('Cases on dismissal');
    expect(one.body).not.toContain('## OVERVIEW');

    const partial = await service.getToc('index.php?name=employment-A', { maxChars: 25 });
    expect(partial.body).toHaveLength(25);
    expect(partial.truncated).toBe(true);
    expect(partial.totalChars).toBe(all.totalChars);

    expect(fetcher.requests.filter((request) => request === '/index.php?name=employment-A')).toHaveLength(1);
  });

  it('rejects non-TOC pages, unknown sections, and ambiguous sections', async () => {
    const { service } = serviceWith(miniRoutes());
    await expect(service.getToc('employment')).rejects.toThrow(InputError);
    await expect(service.getToc('employment')).rejects.toThrow(/not a subject table of contents/);
    await expect(service.getToc('employment-A', { section: 'nonexistent' })).rejects.toThrow(
      /No section matches "nonexistent".*OVERVIEW; WRONGFUL DISMISSAL/,
    );
    await expect(service.getToc('does-not-exist')).rejects.toBeInstanceOf(PageNotFoundError);
  });

  it('reports ambiguous TOC section matches', async () => {
    const ambiguousToc = articleHtml(
      'Hearing - Subject Table of Contents',
      '<hr><a name="HEARING"><b>HEARING</b></a><br /><a href="index.php?name=x.one">One</a><br />' +
        '<hr><a name="HEARINGS"><b>HEARINGS</b></a><br /><a href="index.php?name=x.two">Two</a><br />',
    );
    const { service } = serviceWith(miniRoutes({ '/index.php?name=hearing-A': ambiguousToc }));
    await expect(service.getToc('hearing-A', { section: 'hear' })).rejects.toThrow(/ambiguous/);
    await expect(service.getToc('hearing-A', { section: 'hear' })).rejects.toThrow(/HEARING; HEARINGS/);
    await expect(service.getToc('hearing-A', { section: 'hearings' })).resolves.toMatchObject({
      selectedSections: ['HEARINGS'],
    });
  });
});

describe('IsThatLegalService.search', () => {
  it('finds pages by keywords, previews top candidates, and verifies real titles/snippets', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());
    const result = await service.search('wrongful dismissal');

    expect(result.query).toBe('wrongful dismissal');
    expect(result.indexSource).toBe('live sitemap');
    // 6 sidebar entries + 8 unique sitemap names (2 overlap with the sidebar) + 100 filler pages.
    expect(result.indexCount).toBe(112);
    expect(result.totalMatches).toBe(3);
    expect(result.relaxed).toBe(false);
    expect(result.previewFailures).toBe(0);
    // The two stale sitemap entries return 404 and are dropped after preview.
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      name: 'employment.wrongful-dismissal',
      title: 'Employment - Wrongful Dismissal',
      url: 'https://www.isthatlegal.ca/index.php?name=employment.wrongful-dismissal',
      kind: 'page',
      verified: true,
    });
    expect(result.results[0].snippet).toContain('wrongful dismissal');
    expect(result.results[0].snippet).toContain('Boyer v. Callidus Capital Corporation');
    expect(fetcher.requests).toContain('/sitemap.xml');
    expect(fetcher.requests).toContain('/index.php?name=employment.wrongful-dismissal');
    expect(fetcher.requests).toContain('/index.php?name=missing.wrongful-dismissal');
    expect(fetcher.requests).toContain('/index.php?name=zzztermination_wrongful_dismissal.employment_law');
  });

  it('returns index-only results without page fetches when preview is false', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());
    const result = await service.search('wrongful dismissal', { preview: false, limit: 2 });

    expect(result.totalMatches).toBe(3);
    expect(result.results).toHaveLength(2);
    expect(result.results.every((item) => item.verified === false)).toBe(true);
    expect(result.results.every((item) => item.snippet === undefined)).toBe(true);
    expect(result.results.map((item) => item.name).sort()).toEqual(
      ['employment.wrongful-dismissal', 'missing.wrongful-dismissal'],
    );
    expect(fetcher.requests).toEqual(['/sitemap.xml', '/']);
  });

  it('ranks sidebar topics first and limits previews to three pages', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());
    const result = await service.search('employment', { limit: 5 });

    expect(result.results[0]).toMatchObject({
      name: 'employment',
      title: 'Employment',
      kind: 'topic',
      verified: true,
      url: 'https://www.isthatlegal.ca/index.php?name=employment',
    });
    const previewRequests = fetcher.requests.filter(
      (request) =>
        request.startsWith('/index.php?name=') &&
        !['/index.php?name=employment', '/index.php?name=torts'].includes(request),
    );
    // At most three previews, and none for pages that were already fetched via the sidebar home.
    expect(previewRequests.length).toBeLessThanOrEqual(3);
    expect(fetcher.requests.filter((request) => request === '/index.php?name=employment')).toHaveLength(0);
  });

  it('previews a single matching page and produces a relevant snippet', async () => {
    const { service } = serviceWith(miniRoutes());
    const result = await service.search('defamation');
    expect(result.totalMatches).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      name: 'torts.defamation',
      title: 'Torts - Defamation',
      kind: 'page',
      verified: true,
    });
    expect(result.results[0].snippet).toContain('Defamation law in Ontario.');
  });

  it('uses live titles learned from earlier reads even without previews', async () => {
    const { service, fetcher } = serviceWith(miniRoutes());
    await service.readPage('torts.defamation');
    fetcher.requests.length = 0;

    const result = await service.search('defamation', { preview: false });
    expect(result.results[0]).toMatchObject({
      name: 'torts.defamation',
      title: 'Torts - Defamation',
      verified: true,
    });

    const again = await service.search('Vavilov', { preview: false });
    expect(again.results).toEqual([]);
    expect(again.totalMatches).toBe(0);
    // Neither search previewed pages.
    expect(fetcher.requests.filter((request) => request.includes('torts.defamation'))).toHaveLength(0);
  });

  it('relaxes AND matching to any-term matching as a fallback', async () => {
    const { service } = serviceWith(miniRoutes());
    const relaxed = await service.search('wrongful zebra', { preview: false });
    expect(relaxed.relaxed).toBe(true);
    expect(relaxed.totalMatches).toBeGreaterThan(0);
    expect(relaxed.results.some((item) => item.name === 'employment.wrongful-dismissal')).toBe(true);

    const none = await service.search('zebra unicorn', { preview: false });
    expect(none.relaxed).toBe(true);
    expect(none.totalMatches).toBe(0);
    expect(none.results).toEqual([]);
  });

  it('strips stop words for matching but tolerates queries containing only stop words', async () => {
    const { service } = serviceWith(miniRoutes());
    const result = await service.search('the wrongful dismissal', { preview: false });
    expect(result.relaxed).toBe(false);
    expect(result.totalMatches).toBe(3);
    expect(result.results.some((item) => item.name === 'employment.wrongful-dismissal')).toBe(true);

    await expect(service.search('the of and', { preview: false })).rejects.toThrow(/meaningful word/);
    await expect(service.listTopics({ query: 'the of and' })).rejects.toThrow(/meaningful word/);

    await expect(service.search('   ')).rejects.toThrow(InputError);
    await expect(service.search('!!!')).rejects.toThrow(/must contain letters or numbers/);
  });

  it('counts preview failures for non-404 upstream errors without aborting the search', async () => {
    const { service } = serviceWith(
      miniRoutes({
        '/index.php?name=employment.wrongful-dismissal': () => {
          throw new UpstreamError('busy', 'http://upstream.test/index.php?name=employment.wrongful-dismissal', { status: 503 });
        },
      }),
    );
    const result = await service.search('wrongful dismissal');
    expect(result.previewFailures).toBe(1);
    // Preview failure leaves the candidate in the results as unverified rather than dropping it.
    const candidate = result.results.find((item) => item.name === 'employment.wrongful-dismissal');
    expect(candidate).toBeDefined();
    expect(candidate?.verified).toBe(false);
    expect(candidate?.title).toBe('Employment — Wrongful Dismissal');
  });

  it('falls back to the bundled slug catalog when the live sitemap fails or is implausible', async () => {
    const { service, fetcher } = serviceWith(
      miniRoutes({
        '/sitemap.xml': () => {
          throw new UpstreamError('sitemap unavailable', 'http://upstream.test/sitemap.xml', { status: 503 });
        },
      }),
      { sitemapCacheTtlMs: 60_000 },
    );
    const result = await service.search('Vavilov', { preview: false, limit: 5 });
    expect(result.indexSource).toBe('bundled snapshot');
    expect(result.bundledGeneratedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.indexCount).toBeGreaterThan(6000);
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results.some((item) => item.name.toUpperCase() === 'VAVILOV')).toBe(true);
    expect(result.results.every((item) => item.snippet === undefined)).toBe(true);

    await service.search('defamation', { preview: false });
    // The fallback index is cached: only one sitemap request despite two searches.
    expect(fetcher.requests.filter((request) => request === '/sitemap.xml')).toHaveLength(1);
  });

  it('treats a suspiciously small live sitemap as a failure and falls back', async () => {
    const { service } = serviceWith(
      miniRoutes({ '/sitemap.xml': '<?xml version="1.0"?><urlset><url><loc>https://www.isthatlegal.ca/index.php?name=employment</loc></url></urlset>' }),
    );
    const result = await service.search('defamation', { preview: false });
    expect(result.indexSource).toBe('bundled snapshot');
    expect(result.results.some((item) => item.name === 'torts.defamation')).toBe(true);
  });

  it('still searches the bundled catalog when the sidebar also fails', async () => {
    const { service } = serviceWith({
      '/sitemap.xml': () => {
        throw new UpstreamError('sitemap down', 'http://upstream.test/sitemap.xml', { status: 503 });
      },
    });
    const result = await service.search('Vavilov', { preview: false, limit: 1 });
    expect(result.indexSource).toBe('bundled snapshot');
    expect(result.results).toHaveLength(1);
    expect(result.results[0].name.toUpperCase()).toBe('VAVILOV');
  });
});
