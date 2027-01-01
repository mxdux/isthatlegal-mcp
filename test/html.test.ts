import { describe, expect, it } from 'vitest';
import { parseDocument } from 'htmlparser2';
import {
  canliiUrlForNeutralCitation,
  cleanText,
  extractMarkdownSection,
  extractSidebar,
  findTocSection,
  linkifyCanliiCitations,
  normalizeForMatch,
  parsePageHtml,
  publicPageUrl,
  renderMarkdown,
  renderTocSection,
} from '../src/html.js';
import { fixture, MINI_HOMEPAGE, PUBLIC_BASE } from './helpers.js';

function parseFixture(file: string, name: string) {
  return parsePageHtml(fixture(file), { name, publicBaseUrl: PUBLIC_BASE });
}

function render(html: string): string {
  return renderMarkdown(parseDocument(html).children, PUBLIC_BASE, 'test');
}

describe('parsePageHtml on saved IsThatLegal.ca fixtures', () => {
  it('parses the homepage and extracts the full sidebar taxonomy', () => {
    const page = parseFixture('homepage.html', 'homepage');
    expect(page.kind).toBe('home');
    expect(page.isNotFound).toBe(false);
    expect(page.title).toBe('ISTHATLEGAL.CA Legal Guides');
    expect(page.heading).toContain("Simon's Legal Resources");
    expect(page.lastModified).toBe('10-11-26');
    expect(page.sidebar).toHaveLength(291);

    const counts = page.sidebar.reduce<Record<string, number>>((acc, entry) => {
      acc[entry.category] = (acc[entry.category] ?? 0) + 1;
      return acc;
    }, {});
    expect(counts).toEqual({ topics: 212, 'tribunals-ontario': 53, 'tribunals-federal': 26 });

    expect(page.sidebar[0]).toMatchObject({ name: 'Abuse of Process', slug: 'Abuse-of-process', category: 'topics' });
    expect(page.sidebar.find((entry) => entry.slug === 'CCC-animal')).toMatchObject({
      name: 'Animal Cruelty (CCC)',
      note: 'with Guide',
    });
    expect(page.sidebar.find((entry) => entry.slug === 'VRABC')).toMatchObject({ category: 'tribunals-federal' });
    expect(page.sidebar.find((entry) => entry.slug === 'OLRB')).toMatchObject({ category: 'tribunals-ontario' });
    // Sidebar chrome (help/linking links and the TOPICS heading itself) is excluded.
    expect(page.sidebar.some((entry) => entry.slug === 'help-page' || entry.slug === 'link-policy' || entry.slug === 'topic-blurb')).toBe(false);
    expect(page.markdown).not.toContain('No ads, no AI');
    expect(page.markdown).toContain('Welcome to Simon');
  });

  it('parses a topic landing page into clean Markdown', () => {
    const page = parseFixture('topic-employment.html', 'employment');
    expect(page.kind).toBe('topic');
    expect(page.title).toBe('Employment');
    expect(page.heading).toBe('Employment');
    expect(page.lastModified).toBe('28-12-26');
    expect(page.sidebar).toHaveLength(291);
    expect(page.toc).toBeUndefined();
    expect(page.markdown).toContain('## OVERVIEW');
    expect(page.markdown).toContain('## SUBJECTS');
    expect(page.markdown).toContain('[**AGENT**](https://www.isthatlegal.ca/index.php?name=EMPLOYMENT-A#AGENT)');
    expect(page.markdown).toContain('#APPEALS%20%28FROM%20CIVIL%29');
    // A malformed layout table becomes a readable blockquote, not a broken table.
    expect(page.markdown).toContain('> ### CAUTION');
    expect(page.markdown).toContain('> Everything on this next link is my personal politics, not law.');
    expect(page.markdown).not.toContain('| >');
    expect(page.markdown).not.toMatch(/<\/?(blockquote|table|tr|td|th|font|center)\b/i);
    expect(page.markdown).not.toContain('No ads, no AI');
    expect(page.markdown.split('\n').every((line) => line === line.trimStart())).toBe(true);
    expect(page.plainText).toContain('Ontario employment law');
  });

  it('parses a subject table of contents into structured sections', () => {
    const page = parseFixture('toc-administrative-a.html', 'administrative-A');
    expect(page.kind).toBe('toc');
    expect(page.title).toBe('Administrative - Subject Table of Contents (A)');
    expect(page.toc).toBeDefined();
    const sections = page.toc!.sections;
    expect(sections).toHaveLength(57);
    expect(sections.slice(0, 4).map((section) => section.anchor)).toEqual([
      'OVERVIEW',
      'ABUSE OF PROCESS',
      'ADJOURNMENTS',
      'ADJUDICATIVE',
    ]);

    const adjournments = sections.find((section) => section.anchor === 'ADJOURNMENTS')!;
    expect(adjournments.heading).toBe('ADJOURNMENTS');
    expect(adjournments.entryCount).toBe(3);
    expect(adjournments.entries.map((entry) => entry.markdown)).toEqual([
      '[Administrative Cases - Adjournments](https://www.isthatlegal.ca/index.php?name=administrative.adjournments)',
      'Adjournments [[SPPA 21 - Adjournments](https://www.canlii.org/en/on/laws/stat/rso-1990-c-s22/latest/rso-1990-c-s22.html#sec21)]',
      '**See related topic:** [Civil Litigation - Adjournments](https://www.isthatlegal.ca/index.php?name=civil-litigation-A#ADJOURNMENTS)',
    ]);

    const adr = sections.find((section) => section.anchor === 'ALTERNATIVE DISPUTE RESOLUTION (ADR)')!;
    expect(adr.note).toBe('[SPPA s.25.1 Tribunal Rules Required]');
    expect(adr.entries.some((entry) => entry.kind === 'group' && entry.markdown === '**General**')).toBe(true);

    // Named anchors that were never closed in the legacy HTML still keep their entries.
    const constitutional = sections.find((section) => section.anchor === 'CONSTITUTIONAL (Non-Charter)')!;
    expect(constitutional.entryCount).toBe(1);
    expect(constitutional.entries[0]).toMatchObject({
      kind: 'entry',
      markdown: '[Administrative Case Dicta - Constitutional](https://www.isthatlegal.ca/index.php?name=administrative.constitutional)',
    });
    const consultations = sections.find((section) => section.anchor === 'CONSULTATIONS')!;
    expect(consultations.entryCount).toBe(1);

    expect(page.markdown).toContain('## ABUSE OF PROCESS');
    expect(page.markdown).toContain('## ADJOURNMENTS');
    expect(page.markdown).not.toContain('|||');
    expect(page.markdown).not.toContain('[#ADMIN]');
    expect(page.markdown).not.toContain('|||');
    expect(page.markdown.split('\n').some((line) => line.startsWith('|||'))).toBe(false);
    // The header-note pseudo-section from the site's markup is not treated as a TOC section.
    expect(sections.some((section) => section.anchor === '')).toBe(false);
  });

  it('parses an article page and keeps blockquotes and external citations', () => {
    const page = parseFixture('article-administrative-nature.html', 'administrative.nature');
    expect(page.kind).toBe('article');
    expect(page.title).toBe('Administrative - Nature');
    expect(page.heading).toBe('Administrative - Nature');
    expect(page.lastModified).toBe('03-12-26');
    expect(page.toc).toBeUndefined();
    expect(page.markdown).toMatch(/^## \[Administrative\]\(https:\/\/www\.isthatlegal\.ca\/index\.php\?name=administrative\) - Nature/);
    expect(page.markdown).toContain('https://www.canlii.org/en/ca/fca/doc/2026/2026fca211/2026fca211.html');
    expect(page.markdown).toContain('> [32] With respect to the admissibility of evidence');
    expect(page.markdown).toContain('> [37] There is a fine line');
    expect(page.markdown).not.toContain('No ads, no AI');
    expect(page.plainText).toContain('Vavilov at para. 85');
    // Plain-text neutral citations are linked to their CanLII decisions,
    // extending the link over the case name when it directly precedes one.
    expect(page.markdown).toContain(
      '[Canadian National Railway Company v. Canada (Attorney General), 2024 FC 1667](https://www.canlii.org/en/ca/fc/doc/2024/2024fc1667/2024fc1667.html)',
    );
    expect(page.markdown).toContain(
      '[Maritime Broadcasting System Limited v. Canadian Media Guild, 2014 FCA 59](https://www.canlii.org/en/ca/fca/doc/2014/2014fca59/2014fca59.html)',
    );
    expect(page.markdown).toContain(
      '[Touri c. Canada (Défense nationale), 2026 CAF 58](https://www.canlii.org/en/ca/fca/doc/2026/2026fca58/2026fca58.html)',
    );
    expect(page.markdown).toContain(
      '[2001 SCC 35](https://www.canlii.org/en/ca/scc/doc/2001/2001scc35/2001scc35.html)',
    );
    expect(page.markdown).toContain(
      '[Canadian Recording Industry Association v. Society of Composers, Authors and Music Publishers of Canada, 2010 FCA 322](https://www.canlii.org/en/ca/fca/doc/2010/2010fca322/2010fca322.html)',
    );
    // No unlinked neutral citation is left behind in prose.
    const withoutCanliiLinks = page.markdown.replace(/\[[^\]]*\]\(https:\/\/www\.canlii\.org[^)]*\)/g, '');
    expect(withoutCanliiLinks).not.toMatch(/\b(?:19|20)\d\d (?:SCC|FCA|CAF|FC) \d+\b/);
  });
});

describe('renderMarkdown', () => {
  it('renders headings, emphasis, links, and strips unsafe links', () => {
    const md = render(`
      <h1>Title</h1>
      <h3>Sub <i>heading</i></h3>
      <p>Hello <b>bold</b> and <i>italic</i> &amp; more.</p>
      <p>
        <a href="index.php?name=foo bar">relative</a>
        <a href="index.php?name=direct#A%20B">direct</a>
        <a href="http://www.isthatlegal.ca/index.php?name=x">absolute</a>
        <a href="https://www.canlii.org/en/ca/scc/doc/2020/2020scc1/2020scc1.html">external</a>
        <a href="mailto:test@example.com">email</a>
        <a href="javascript:alert(1)">unsafe</a>
        <a href="#local">fragment</a>
      </p>
    `);
    expect(md).toContain('# Title');
    expect(md).toContain('### Sub *heading*');
    expect(md).toContain('Hello **bold** and *italic* & more.');
    expect(md).toContain('[relative](https://www.isthatlegal.ca/index.php?name=foo%20bar)');
    expect(md).toContain('[direct](https://www.isthatlegal.ca/index.php?name=direct#A%20B)');
    expect(md).toContain('[absolute](https://www.isthatlegal.ca/index.php?name=x)');
    expect(md).toContain('[external](https://www.canlii.org/en/ca/scc/doc/2020/2020scc1/2020scc1.html)');
    expect(md).toContain('[email](mailto:test@example.com)');
    expect(md).toContain('unsafe');
    expect(md).not.toContain('javascript:');
    expect(md).toContain('fragment');
    expect(md).not.toContain('#local');
  });

  it('uses the configured public base for internal site links', () => {
    const md = renderMarkdown(
      parseDocument('<p><a href="http://isthatlegal.ca/index.php?name=foo">A</a> <a href="https://www.isthatlegal.ca/index.php?name=b">B</a></p>').children,
      'https://legal.example.test',
      'test',
    );
    expect(md).toBe('[A](https://legal.example.test/index.php?name=foo) [B](https://legal.example.test/index.php?name=b)');
  });

  it('renders well-formed inline tables as Markdown tables', () => {
    const md = render(`
      <table>
        <tr><th>Case</th><th>Year</th></tr>
        <tr><td><a href="https://www.canlii.org/en/ca/scc/doc/2020/2020scc1/2020scc1.html">Vavilov</a></td><td>2019</td></tr>
        <tr><td>A | B</td><td>2020</td></tr>
      </table>
    `);
    expect(md).toContain('| Case | Year |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| [Vavilov](https://www.canlii.org/en/ca/scc/doc/2020/2020scc1/2020scc1.html) | 2019 |');
    expect(md).toContain('| A \\| B | 2020 |');
  });

  it('falls back to blocks for malformed single-cell layout tables', () => {
    const md = render(`
      <center><table border=1><tr><th><td bgcolor="red"><center><blockquote><h3>CAUTION</h3>Not law.<br /><br /><a href="index.php?name=x">Link</a></center></blockquote></td></th></tr></table></center>
    `);
    expect(md).toContain('### CAUTION');
    expect(md).toContain('> Not law.');
    expect(md).toContain('> [Link](https://www.isthatlegal.ca/index.php?name=x)');
    expect(md).not.toContain('|');
  });

  it('renders lists, blockquotes, code and ignores scripts/styles', () => {
    const md = render(`
      <script>alert('x')</script><style>.x{color:red}</style>
      <ul><li>One</li><li>Two <b>bold</b></li></ul>
      <ol><li>First</li><li>Second</li></ol>
      <blockquote><p>Quoted<br />line</p></blockquote>
      <pre>const x = 1;
const y = 2;</pre>
      <p>Inline <code>code</code>.</p>
      <hr />
      <p>After rule.</p>
    `);
    expect(md).not.toContain('alert');
    expect(md).not.toContain('color:red');
    expect(md).toContain('- One\n- Two **bold**');
    expect(md).toContain('1. First\n2. Second');
    expect(md).toContain('> Quoted\n> line');
    expect(md).toContain('```\nconst x = 1;\nconst y = 2;\n```');
    expect(md).toContain('Inline `code`.');
    expect(md.indexOf('After rule.')).toBeGreaterThan(md.indexOf('> line'));
  });

  it('normalizes whitespace and blank lines', () => {
    const md = render('<p>  one   two  </p><br /><br /><br /><p> three\n four </p><script>x</script>');
    expect(md).toBe('one two\n\nthree four');
  });

  it('does not nest markdown links in malformed emphasis wrappers', () => {
    const md = render('<p><b><a href="index.php?name=x">Bold link</a></b> and <i><a href="https://example.com/">Italic link</a></i></p>');
    expect(md).toContain('[Bold link](https://www.isthatlegal.ca/index.php?name=x)');
    expect(md).toContain('[Italic link](https://example.com/)');
  });
});

describe('sidebar extraction', () => {
  it('extracts synthetic topics, Ontario and federal tribunals', () => {
    const sidebar = extractSidebar(MINI_HOMEPAGE);
    expect(sidebar).toEqual([
      { name: 'Employment', slug: 'employment', category: 'topics' },
      { name: 'Torts', slug: 'torts', category: 'topics', note: 'with Guide' },
      { name: 'ADMINISTRATIVE', slug: 'ADMINISTRATIVE', category: 'topics' },
      { name: 'Ontario Labour Relations Board', slug: 'OLRB', category: 'tribunals-ontario' },
      { name: 'Human Rights Tribunal of Ontario', slug: 'HRTO', category: 'tribunals-ontario' },
      {
        name: 'Federal Public Sector Labour Relations and Employment Board',
        slug: 'FPSLREB',
        category: 'tribunals-federal',
      },
    ]);
  });

  it('returns an empty list when the site chrome is absent', () => {
    expect(extractSidebar('<html><body><p>Nothing here</p></body></html>')).toEqual([]);
  });
});

describe('TOC helpers', () => {
  const page = parseFixture('toc-administrative-a.html', 'administrative-A');
  const sections = page.toc!.sections;

  it('finds sections by exact heading, prefix, token, and substring', () => {
    expect(findTocSection(sections, 'abuse of process').match?.anchor).toBe('ABUSE OF PROCESS');
    expect(findTocSection(sections, '  Abuse   of   Process ').match?.heading).toBe('ABUSE OF PROCESS');
    expect(findTocSection(sections, 'adjourn').match?.heading).toBe('ADJOURNMENTS');
    expect(findTocSection(sections, 'cost').match?.heading).toBe('COSTS');
    expect(findTocSection(sections, 'appeals/judicial reviews').match?.anchor).toBe('APPEALS/JUDICIAL REVIEWS');
    expect(findTocSection(sections, 'res judicata').match?.anchor).toBe('ESTOPPEL, RES JUDICATA AND STARE DECISIS');
    expect(findTocSection(sections, 'zzz-not-there')).toEqual({});
  });

  it('reports ambiguous partial matches instead of guessing', () => {
    const match = findTocSection(sections, 'tribunal');
    expect(match.match).toBeUndefined();
    expect(match.ambiguous?.length).toBeGreaterThan(1);
    expect(match.ambiguous?.every((section) => /TRIBUNAL/i.test(section.heading))).toBe(true);

    const hearing = findTocSection(sections, 'hearing');
    expect(hearing.match).toBeUndefined();
    expect(hearing.ambiguous?.map((section) => section.heading)).toEqual([
      'HEARINGS',
      'HEARINGS IN TRIBUNAL PROCEEDING (TEMPORARY MEASURES) ACT, 2020 (HTPTMA)',
    ]);
  });

  it('renders one section with headings, notes, groups, and entries', () => {
    const adr = sections.find((section) => section.anchor === 'ALTERNATIVE DISPUTE RESOLUTION (ADR)')!;
    const markdown = renderTocSection(adr);
    expect(markdown).toMatch(/^## ALTERNATIVE DISPUTE RESOLUTION \(ADR\)\n\n_\[SPPA s\.25\.1 Tribunal Rules Required\]_\n\n\*\*General\*\*\n\n- /);
    expect(markdown).not.toContain('[#ADMIN]');
  });

  it('parses malformed unclosed section anchors without losing entries', () => {
    const html = `<!DOCTYPE html><html><head><title>Test - Subject Table of Contents (A)</title></head><body>
      <span class="text1"><blockquote>
        <hr><a name="FIRST"><b>FIRST</b></a> <u>[note one]</u><br />
        <a href="index.php?name=test.one">Entry One</a> [#TAG]<br />
        |||Annotated [<a href="https://www.canlii.org/en/">Stat</a>]<br />
        <hr><a name="SECOND"><b>SECOND</b><br />
        <a href="index.php?name=test.two">Entry Two</a><br />
        <br />
        <hr><a name="THIRD"><b>THIRD</b></a><br />
      </blockquote></span></body></html>`;
    const parsed = parsePageHtml(html, { name: 'test-A', publicBaseUrl: PUBLIC_BASE });
    expect(parsed.kind).toBe('toc');
    const parsedSections = parsed.toc!.sections;
    expect(parsedSections.map((section) => section.anchor)).toEqual(['FIRST', 'SECOND', 'THIRD']);
    expect(parsedSections[0]).toMatchObject({ heading: 'FIRST', note: '[note one]', entryCount: 2 });
    expect(parsedSections[0].entries[0].markdown).toBe(
      '[Entry One](https://www.isthatlegal.ca/index.php?name=test.one)',
    );
    expect(parsedSections[0].entries[1].markdown).toBe(
      'Annotated [[Stat](https://www.canlii.org/en/)]',
    );
    expect(parsedSections[1]).toMatchObject({ heading: 'SECOND', entryCount: 1 });
    expect(parsedSections[1].entries[0].markdown).toContain('[Entry Two](https://www.isthatlegal.ca/index.php?name=test.two)');
    expect(parsedSections[2]).toMatchObject({ heading: 'THIRD', entryCount: 0 });
  });
});

describe('extractMarkdownSection', () => {
  const markdown = [
    '# Top',
    '',
    'Intro',
    '',
    '## Alpha',
    '',
    'Alpha body',
    '',
    '### Alpha Sub',
    '',
    'Sub body',
    '',
    '## Beta',
    '',
    'Beta body',
    '',
    '## Note',
    '',
    'First note',
    '',
    '## Note',
    '',
    'Second note',
  ].join('\n');

  it('extracts a heading through its nested subheadings', () => {
    const result = extractMarkdownSection(markdown, 'alpha');
    expect(result.heading).toBe('Alpha');
    expect(result.markdown).toContain('## Alpha');
    expect(result.markdown).toContain('### Alpha Sub');
    expect(result.markdown).toContain('Sub body');
    expect(result.markdown).not.toContain('## Beta');
  });

  it('matches headings exactly, then by prefix, then by substring/token', () => {
    expect(extractMarkdownSection(markdown, 'alpha sub').markdown).toBe('### Alpha Sub\n\nSub body');
    expect(extractMarkdownSection(markdown, 'bet').heading).toBe('Beta');
    expect(extractMarkdownSection(markdown, 'sub').heading).toBe('Alpha Sub');
    expect(extractMarkdownSection(markdown, 'nope')).toEqual({});
  });

  it('reports duplicate matching headings as ambiguous', () => {
    const result = extractMarkdownSection(markdown, 'note');
    expect(result.markdown).toBeUndefined();
    expect(result.ambiguous).toEqual(['Note', 'Note']);
  });

  it('returns an empty result when there are no headings', () => {
    expect(extractMarkdownSection('Just prose without headings.', 'alpha')).toEqual({});
  });
});

describe('miscellaneous parsing helpers', () => {
  it('detects themed 404 pages', () => {
    const html = `<!DOCTYPE html><html><head><title>404 Not Found</title></head><body>
      <table><tr><td width="15%" valign="top"><h3><i>TOPICS</i></h3></td><td width="69%" valign="top">
      <span class="text1"><blockquote><h1>404 Not Found</h1><p>Not here.</p></blockquote></span></td></tr></table></body></html>`;
    const page = parsePageHtml(html, { name: 'missing-page', publicBaseUrl: PUBLIC_BASE });
    expect(page.isNotFound).toBe(true);
    expect(page.kind).toBe('not_found');
    expect(page.markdown).toBe('');
    expect(page.sidebar).toEqual([]);
    expect(page.title).toBe('404 Not Found');
  });

  it('does not misclassify a page merely containing the number 404', () => {
    const html = `<!DOCTYPE html><html><head><title>Damages - 404 Cases</title></head><body>
      <span class="text1"><blockquote><h2>404 Cases</h2><p>Substantive content.</p></blockquote></span></body></html>`;
    const page = parsePageHtml(html, { name: 'damages.404', publicBaseUrl: PUBLIC_BASE });
    expect(page.isNotFound).toBe(false);
    expect(page.kind).toBe('article');
  });

  it('builds canonical public page URLs', () => {
    expect(publicPageUrl(PUBLIC_BASE, 'homepage')).toBe('https://www.isthatlegal.ca/');
    expect(publicPageUrl(PUBLIC_BASE, 'home')).toBe('https://www.isthatlegal.ca/');
    expect(publicPageUrl(`${PUBLIC_BASE}/`, 'employment')).toBe(
      'https://www.isthatlegal.ca/index.php?name=employment',
    );
    expect(publicPageUrl(PUBLIC_BASE, 'employment-A', 'APPEALS (FROM CIVIL)')).toBe(
      'https://www.isthatlegal.ca/index.php?name=employment-A#APPEALS%20(FROM%20CIVIL)',
    );
    expect(publicPageUrl('https://legal.example.test', 'a b')).toBe(
      'https://legal.example.test/index.php?name=a%20b',
    );
  });

  it('cleans whitespace and normalizes search text', () => {
    expect(cleanText('  a\u00a0b\u200b  c \n d ')).toBe('a b c d');
    expect(normalizeForMatch('  Défamation—Duty-of-Care! ')).toBe('defamation duty of care');
  });
});

describe('CanLII linkification', () => {
  it('builds canonical CanLII URLs from neutral citations', () => {
    expect(canliiUrlForNeutralCitation('2019', 'SCC', '65')).toBe(
      'https://www.canlii.org/en/ca/scc/doc/2019/2019scc65/2019scc65.html',
    );
    expect(canliiUrlForNeutralCitation('2025', 'ONCA', '1')).toBe(
      'https://www.canlii.org/en/on/onca/doc/2025/2025onca1/2025onca1.html',
    );
    expect(canliiUrlForNeutralCitation('2024', 'ONSC', '1608')).toBe(
      'https://www.canlii.org/en/on/onsc/doc/2024/2024onsc1608/2024onsc1608.html',
    );
    expect(canliiUrlForNeutralCitation('2020', 'ABQB', '137')).toBe(
      'https://www.canlii.org/en/ab/abqb/doc/2020/2020abqb137/2020abqb137.html',
    );
    expect(canliiUrlForNeutralCitation('2023', 'QCCA', '45')).toBe(
      'https://www.canlii.org/en/qc/qcca/doc/2023/2023qcca45/2023qcca45.html',
    );
    // French Federal Court of Appeal citations map to the FCA document.
    expect(canliiUrlForNeutralCitation('2026', 'CAF', '58')).toBe(
      'https://www.canlii.org/en/ca/fca/doc/2026/2026fca58/2026fca58.html',
    );
    // Leading zeros in the decision number are normalized away.
    expect(canliiUrlForNeutralCitation('2020', 'SCC', '01')).toBe(
      'https://www.canlii.org/en/ca/scc/doc/2020/2020scc1/2020scc1.html',
    );
    expect(canliiUrlForNeutralCitation('2020', 'XYZ', '1')).toBeNull();
    expect(canliiUrlForNeutralCitation('999', 'SCC', '1')).toBeNull();
    expect(canliiUrlForNeutralCitation('2020', 'SCC', 'abc')).toBeNull();
  });

  it('links a bare neutral citation token in prose', () => {
    expect(linkifyCanliiCitations('See Vavilov, 2019 SCC 65 at para. 1.')).toBe(
      'See Vavilov, [2019 SCC 65](https://www.canlii.org/en/ca/scc/doc/2019/2019scc65/2019scc65.html) at para. 1.',
    );
    expect(linkifyCanliiCitations('Therrien (Re), 2001 SCC 35, [2001] 2 S.C.R. 3 at para. 88')).toBe(
      'Therrien (Re), [2001 SCC 35](https://www.canlii.org/en/ca/scc/doc/2001/2001scc35/2001scc35.html), [2001] 2 S.C.R. 3 at para. 88',
    );
  });

  it('escapes brackets in bracketed-year citations used as link labels', () => {
    expect(linkifyCanliiCitations('See [2019] SCC 65 for the standard.')).toBe(
      'See [\\[2019\\] SCC 65](https://www.canlii.org/en/ca/scc/doc/2019/2019scc65/2019scc65.html) for the standard.',
    );
  });

  it('extends the link over a directly preceding case name', () => {
    expect(
      linkifyCanliiCitations(
        'Tribunals must be impartial: Maritime Broadcasting System Limited v. Canadian Media Guild, 2014 FCA 59 at para. 50.',
      ),
    ).toBe(
      'Tribunals must be impartial: [Maritime Broadcasting System Limited v. Canadian Media Guild, 2014 FCA 59](https://www.canlii.org/en/ca/fca/doc/2014/2014fca59/2014fca59.html) at para. 50.',
    );
    // Without a clause delimiter, only the citation token is linked (no prose is swallowed).
    expect(
      linkifyCanliiCitations('Cases cited include You v. Canada (Attorney General), 2025 FCA 44; see also Bala, 2020 SCC 9.'),
    ).toBe(
      'Cases cited include You v. Canada (Attorney General), [2025 FCA 44](https://www.canlii.org/en/ca/fca/doc/2025/2025fca44/2025fca44.html); see also Bala, [2020 SCC 9](https://www.canlii.org/en/ca/scc/doc/2020/2020scc9/2020scc9.html).',
    );
  });

  it('does not linkify look-alike non-citations', () => {
    const untouched = [
      'The 2025 ONCA budget was tabled.',
      'A 2025 onca 1 lowercase court code.',
      'SCC 65 was decided in 2019.',
      'Transportation Appeal Tribunal of Canada Act, S.C. 2001, c. 29.',
      'Employment Standards Act, 2000, SO 2000 c 41.',
      'Vavilov at para. 85 (no neutral citation given).',
    ];
    for (const text of untouched) {
      expect(linkifyCanliiCitations(text), text).toBe(text);
    }
  });

  it('linkifies rendered page text but never inside existing links or code', () => {
    const md = render(`
      <p><b>Boyer v. Callidus Capital Corporation</b>, 2025 ONCA 1 discusses wrongful dismissal.</p>
      <p>Already linked: <a href="https://www.canlii.org/en/ca/scc/doc/2019/2019scc65/2019scc65.html">2019 SCC 65</a> and
      <a href="https://example.com/case">2024 FC 1667 (other source)</a>.</p>
      <p>Code: <code>2014 FCA 59</code>.</p>
      <p>Legacy short domain: <a href="https://canlii.ca/t/abc123">[2020] SCC 9</a>.</p>
    `);
    // Bold name is a separate node, so only the citation token is linked.
    expect(md).toContain(
      '**Boyer v. Callidus Capital Corporation**, [2025 ONCA 1](https://www.canlii.org/en/on/onca/doc/2025/2025onca1/2025onca1.html)',
    );
    // Existing CanLII link is preserved exactly once (no nested/duplicate link).
    expect(md).toContain('[2019 SCC 65](https://www.canlii.org/en/ca/scc/doc/2019/2019scc65/2019scc65.html)');
    expect(md).not.toContain('[[2019 SCC 65]');
    // A non-CanLII author link wins over linkification.
    expect(md).toContain('[2024 FC 1667 (other source)](https://example.com/case)');
    // Code spans are left literal.
    expect(md).toContain('`2014 FCA 59`');
    // Legacy canlii.ca links are canonicalized to www.canlii.org.
    expect(md).toContain('[\\[2020\\] SCC 9](https://www.canlii.org/t/abc123)');
  });
});
