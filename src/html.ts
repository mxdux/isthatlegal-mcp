import { parseDocument } from 'htmlparser2';
import {
  findOne,
  findAll,
  getAttributeValue,
  textContent,
} from 'domutils';
import { isTag, isText, type AnyNode, type Element } from 'domhandler';

export type SidebarCategory = 'topics' | 'tribunals-ontario' | 'tribunals-federal';

export interface SidebarEntry {
  name: string;
  slug: string;
  category: SidebarCategory;
  note?: string;
}

export interface TocEntry {
  markdown: string;
  kind: 'entry' | 'group';
}

export interface TocSection {
  anchor: string;
  heading: string;
  note?: string;
  entries: TocEntry[];
  entryCount: number;
}

export interface TocPage {
  sections: TocSection[];
}

export type PageKind = 'home' | 'topic' | 'toc' | 'article' | 'not_found';

export interface ParsedPage {
  name: string;
  title: string;
  heading: string;
  kind: PageKind;
  sourceUrl: string;
  lastModified?: string;
  markdown: string;
  plainText: string;
  toc?: TocPage;
  sidebar: SidebarEntry[];
  isNotFound: boolean;
}

interface RenderContext {
  publicBaseUrl: string;
  pageName: string;
  inLink?: boolean;
}

const PRIVATE_HOSTS = new Set(['isthatlegal.ca', 'www.isthatlegal.ca']);
const IGNORED_TAGS = new Set(['script', 'style', 'noscript', 'template']);
const SIMPLE_INLINE_TAGS = new Set([
  'font',
  'span',
  'u',
  'small',
  'big',
  'sub',
  'sup',
  'abbr',
  'time',
  'label',
  'mark',
  'del',
  's',
  'strike',
  'wbr',
]);

export function cleanText(value: string): string {
  return value
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeForMatch(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function getAttr(node: Element, name: string): string {
  return getAttributeValue(node, name) ?? '';
}

function stripTagsToText(value: string): string {
  return cleanText(textContent(parseDocument(value)));
}

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'");
}

function pageNameFromHref(href: string): string | null {
  try {
    const url = new URL(href, 'https://www.isthatlegal.ca/');
    if (!PRIVATE_HOSTS.has(url.hostname.toLowerCase())) return null;
    if (url.pathname !== '/' && url.pathname !== '/index.php') return null;
    const name = url.searchParams.get('name');
    return name && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

function extractSidebarSegment(segment: string, category: SidebarCategory): SidebarEntry[] {
  if (!segment.trim()) return [];
  const fragment = parseDocument(`<div>${segment}</div>`);
  const anchors = findAll((el) => el.name === 'a', fragment.children);
  const entries: SidebarEntry[] = [];
  const seen = new Set<string>();

  for (const anchor of anchors) {
    const href = getAttr(anchor, 'href');
    const slug = pageNameFromHref(href);
    if (!slug) continue;
    const name = cleanText(textContent(anchor));
    if (!name) continue;
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    let note: string | undefined;
    const parent = anchor.parent;
    if (parent) {
      const parentText = cleanText(textContent(parent));
      if (parentText.toLowerCase().startsWith(name.toLowerCase())) {
        const rest = parentText.slice(name.length).trim().replace(/^\[/, '').replace(/\]$/, '').trim();
        if (rest && rest.length <= 40 && !/^https?:/i.test(rest)) note = rest;
      }
    }

    entries.push({ name, slug, category, ...(note ? { note } : {}) });
  }
  return entries;
}

/**
 * Extracts the site's own topic/tribunal sidebar from any page. This is the
 * site's canonical taxonomy, so we prefer it over guessing from sitemap slugs.
 */
export function extractSidebar(html: string): SidebarEntry[] {
  const sidebarStartMatch = /<td\s+width=["']?15%["']?[^>]*>/i.exec(html);
  if (!sidebarStartMatch || sidebarStartMatch.index === undefined) return [];
  const afterStart = html.slice(sidebarStartMatch.index);
  const mainOffsetMatch = /<td\s+width=["']?69%["']?[^>]*>/i.exec(afterStart);
  if (!mainOffsetMatch || mainOffsetMatch.index === undefined) return [];
  const sidebarHtml = afterStart.slice(0, mainOffsetMatch.index);

  const tribunalsMatch = /<font[^>]*>\s*TRIBUNALS/i.exec(sidebarHtml);
  const tribunalsIndex = tribunalsMatch?.index ?? sidebarHtml.length;

  const topicsHeading = /<h3\b[^>]*>[\s\S]{0,200}?\bTOPICS\b[\s\S]{0,100}?<\/h3>/i.exec(
    sidebarHtml.slice(0, tribunalsIndex),
  );
  const topicsStart =
    topicsHeading?.index !== undefined ? topicsHeading.index + topicsHeading[0].length : 0;

  const afterTribunals = sidebarHtml.slice(tribunalsIndex);
  const ontarioMatch = /<b>\s*ONTARIO\s*<\/b>/i.exec(afterTribunals);
  const federalMatch = /<b>\s*FEDERAL\s*<\/b>/i.exec(afterTribunals);

  const topicsSegment = sidebarHtml.slice(topicsStart, tribunalsIndex);
  let ontarioSegment = '';
  let federalSegment = '';

  if (ontarioMatch?.index !== undefined) {
    const ontarioStart = tribunalsIndex + ontarioMatch.index + ontarioMatch[0].length;
    if (federalMatch?.index !== undefined && federalMatch.index > ontarioMatch.index) {
      const federalStart = tribunalsIndex + federalMatch.index;
      ontarioSegment = sidebarHtml.slice(ontarioStart, federalStart);
      federalSegment = sidebarHtml.slice(tribunalsIndex + federalMatch.index + federalMatch[0].length);
    } else {
      ontarioSegment = sidebarHtml.slice(ontarioStart);
    }
  } else if (federalMatch?.index !== undefined) {
    federalSegment = sidebarHtml.slice(tribunalsIndex + federalMatch.index + federalMatch[0].length);
  }

  return [
    ...extractSidebarSegment(topicsSegment, 'topics'),
    ...extractSidebarSegment(ontarioSegment, 'tribunals-ontario'),
    ...extractSidebarSegment(federalSegment, 'tribunals-federal'),
  ];
}

function hasClass(element: Element, className: string): boolean {
  return getAttr(element, 'class')
    .split(/\s+/)
    .some((part) => part === className);
}

function getContentRoot(doc: ReturnType<typeof parseDocument>): Element | null {
  const span = findOne((el) => hasClass(el, 'text1'), doc.children);
  if (!span) return null;
  const meaningfulElements = span.children.filter(isTag);
  const hasMeaningfulText = span.children.some((child) => isText(child) && child.data.trim().length > 0);
  if (!hasMeaningfulText && meaningfulElements.length === 1 && meaningfulElements[0].name === 'blockquote') {
    return meaningfulElements[0];
  }
  return span;
}

function escapeLinkLabel(label: string): string {
  return label.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

/**
 * CanLII decision URLs are deterministic for modern neutral citations:
 * https://www.canlii.org/en/{jurisdiction}/{court}/doc/{year}/{year}{court}{number}/{year}{court}{number}.html
 * (e.g. 2019 SCC 65 -> /en/ca/scc/doc/2019/2019scc65/2019scc65.html).
 * The French Federal Court of Appeal citation "CAF" maps to the FCA document.
 */
const CANLII_JURISDICTION_BY_COURT: Record<string, string> = {
  SCC: 'ca', FCA: 'ca', CAF: 'ca', FC: 'ca', TCC: 'ca', CMAC: 'ca',
  ONCA: 'on', ONSC: 'on', ONCJ: 'on',
  BCCA: 'bc', BCSC: 'bc', BCPC: 'bc',
  ABCA: 'ab', ABKB: 'ab', ABQB: 'ab', ABPC: 'ab',
  MBCA: 'mb', MBKB: 'mb', MBQB: 'mb', MBPC: 'mb',
  NBCA: 'nb', NBKB: 'nb', NBQB: 'nb', NBPC: 'nb',
  NSCA: 'ns', NSSC: 'ns', NSPC: 'ns',
  SKCA: 'sk', SKKB: 'sk', SKQB: 'sk', SKPC: 'sk',
  QCCA: 'qc', QCCS: 'qc', QCCQ: 'qc',
  PEICA: 'pe', PEISC: 'pe',
  NLCA: 'nl', NLTD: 'nl', NLPC: 'nl',
  YKCA: 'yt', YKSC: 'yt',
  NUCA: 'nu', NUJ: 'nu',
};

export function canliiUrlForNeutralCitation(year: string, court: string, number: string): string | null {
  const courtCode = court.trim().toUpperCase();
  const jurisdiction = CANLII_JURISDICTION_BY_COURT[courtCode];
  if (!jurisdiction) return null;
  if (!/^(?:19|20)\d\d$/.test(year) || !/^\d{1,6}$/.test(number)) return null;
  const courtSlug = courtCode === 'CAF' ? 'fca' : courtCode.toLowerCase();
  const normalizedNumber = number.replace(/^0+(?=\d)/, '');
  const documentId = `${year}${courtSlug}${normalizedNumber}`;
  return `https://www.canlii.org/en/${jurisdiction}/${courtSlug}/doc/${year}/${documentId}/${documentId}.html`;
}

const CANLII_COURT_CODES = Object.keys(CANLII_JURISDICTION_BY_COURT).sort((a, b) => b.length - a.length).join('|');
const NEUTRAL_CITATION_SOURCE = `(?<![\\w[])\\[?((?:19|20)\\d\\d)\\]?\\s+(${CANLII_COURT_CODES})\\s+(\\d{1,6})\\b`;
// A case-style name ("X v. Y" / "X c. Y") immediately before ", <citation>",
// starting after a clause delimiter. The name charset deliberately excludes
// ':' ';' and quotes so the match cannot swallow preceding prose.
const CASE_NAME_TAIL_RE =
  /([:;]\s+|["“‘]\s*|\(\s*|,\s+see also\s+|,\s+see\s+)([A-Z][A-Za-zÀ-ÖØ-öø-ÿ0-9'’&.,()\- ]*)(,\s*)$/;

function isCaseNameBeforeCitation(name: string): boolean {
  if (name.length < 8 || name.length > 150) return false;
  if (!/\sv\.?\s|\sc\.\s/.test(name)) return false;
  if (/\s(at|para\.?|paragraph|p\.|pp\.)\s/i.test(name)) return false;
  return true;
}

/**
 * Links neutral court citations (and, when it directly precedes one in the
 * same text run, the case name) to their canonical CanLII decision page.
 * Purely textual/deterministic: no network lookups, and citations without a
 * neutral citation are left untouched rather than guessed.
 */
export function linkifyCanliiCitations(text: string): string {
  if (!text || !/\d{4}/.test(text)) return text;
  const citationRe = new RegExp(NEUTRAL_CITATION_SOURCE, 'g');
  let result = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = citationRe.exec(text)) !== null) {
    const url = canliiUrlForNeutralCitation(match[1], match[2], match[3]);
    if (!url) continue;
    const citationEnd = match.index + match[0].length;
    let linkStart = match.index;

    const tail = text.slice(0, match.index);
    const nameMatch = CASE_NAME_TAIL_RE.exec(tail);
    if (nameMatch) {
      const candidateStart = nameMatch.index + nameMatch[1].length;
      const candidateName = nameMatch[2];
      if (candidateStart >= cursor && isCaseNameBeforeCitation(candidateName)) {
        linkStart = candidateStart;
      }
    }

    const label = text.slice(linkStart, citationEnd);
    result += `${text.slice(cursor, linkStart)}[${escapeLinkLabel(label)}](${url})`;
    cursor = citationEnd;
    citationRe.lastIndex = citationEnd;
  }
  result += text.slice(cursor);
  return result;
}

function resolveLink(href: string, ctx: RenderContext): string | null {
  const raw = href.trim();
  if (!raw) return null;
  if (/^(javascript|data|vbscript):/i.test(raw)) return null;
  try {
    const base = ctx.publicBaseUrl.endsWith('/') ? ctx.publicBaseUrl : `${ctx.publicBaseUrl}/`;
    const url = new URL(raw, base);
    if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return null;
    if (PRIVATE_HOSTS.has(url.hostname.toLowerCase())) {
      const publicUrl = new URL(ctx.publicBaseUrl);
      url.protocol = publicUrl.protocol;
      url.host = publicUrl.host;
    }
    // Canonicalize legacy CanLII short-domain links to www.canlii.org.
    if (['canlii.org', 'www.canlii.org', 'canlii.ca', 'www.canlii.ca'].includes(url.hostname.toLowerCase())) {
      url.protocol = 'https:';
      url.host = 'www.canlii.org';
    }
    return url.toString().replace(/\(/g, '%28').replace(/\)/g, '%29');
  } catch {
    return null;
  }
}

function renderInline(nodes: AnyNode[], ctx: RenderContext): string {
  return renderNodes(nodes, ctx).replace(/\s+/g, ' ').trim();
}

function wrapEmphasis(inner: string, marker: string): string {
  if (!inner.trim()) return inner;
  // Malformed legacy markup often wraps headings in <b> or <i>. Do not try to
  // emphasize multi-line/block content; just preserve the rendered blocks.
  if (inner.includes('\n') || /^\s*(#{1,6}\s|>|[-*]\s|\d+\.\s)/.test(inner)) return inner;
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
  if (!match) return inner;
  const [, lead, core, trail] = match;
  if (!core) return inner;
  return `${lead}${marker}${core}${marker}${trail}`;
}

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'center',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);

function renderTable(node: Element, ctx: RenderContext): string {
  // Old layout tables on the site (e.g. the "CAUTION" box) are often malformed
  // (<th><td>...). Only convert well-formed, evenly-sized inline data tables to
  // markdown; otherwise render the contents as ordinary blocks.
  const rows = findAll((el) => el.name === 'tr', node.children);
  if (rows.length === 0) return renderNodes(node.children, ctx);

  const rowCells = rows.map((row) =>
    row.children.filter((child): child is Element => isTag(child) && (child.name === 'th' || child.name === 'td')),
  );
  const hasBlocks = rowCells.some((cells) =>
    cells.some((cell) => cell.children.some((child) => isTag(child) && BLOCK_TAGS.has(child.name.toLowerCase()))),
  );
  const nonEmptyWidths = rowCells.filter((cells) => cells.length > 0).map((cells) => cells.length);
  const uniformWidth = nonEmptyWidths.length > 0 && nonEmptyWidths.every((width) => width === nonEmptyWidths[0]);
  const hasContent = rowCells.some((cells) => cells.some((cell) => cleanText(textContent(cell)).length > 0));
  if (hasBlocks || !uniformWidth || !hasContent) {
    return `\n\n${renderNodes(node.children, ctx).trim()}\n\n`;
  }

  const matrix = rowCells.map((cells) =>
    cells.map((cell) => renderInline(cell.children, ctx).replace(/\|/g, '\\|')),
  );
  const width = matrix[0].length;
  if (width === 1) {
    // Single-column tables are almost always layout boxes; render as paragraphs.
    return `\n\n${matrix.flat().filter(Boolean).join('\n\n')}\n\n`;
  }
  const header = matrix[0];
  const separator = Array.from({ length: width }, () => '---');
  const bodyRows = matrix.slice(1).map((row) => `| ${row.join(' | ')} |`);
  return `\n\n| ${header.join(' | ')} |\n| ${separator.join(' | ')} |\n${bodyRows.join('\n')}\n\n`;
}

function renderList(node: Element, ctx: RenderContext, ordered: boolean): string {
  const items = node.children.filter(
    (child): child is Element => isTag(child) && child.name === 'li',
  );
  if (items.length === 0) return renderNodes(node.children, ctx);
  const lines: string[] = [];
  items.forEach((item, index) => {
    const text = renderNodes(item.children, ctx).trim();
    if (!text) return;
    const flat = text.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    lines.push(`${ordered ? `${index + 1}.` : '-'} ${flat}`);
  });
  if (lines.length === 0) return '';
  return `\n\n${lines.join('\n')}\n\n`;
}

function renderNode(node: AnyNode, ctx: RenderContext): string {
  if (isText(node)) {
    const normalized = node.data
      .replace(/\u00a0/g, ' ')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/[ \t\r\n\f]+/g, ' ');
    // Link neutral court citations to CanLII, except inside an existing link
    // (code/pre content never reaches this branch: it renders from textContent).
    return ctx.inLink ? normalized : linkifyCanliiCitations(normalized);
  }
  if (!isTag(node)) return '';

  const tag = node.name.toLowerCase();
  if (IGNORED_TAGS.has(tag)) return '';
  if (tag === 'br') return '\n';
  if (tag === 'hr') return '\n\n';
  if (tag === 'img') return '';

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = renderInline(node.children, ctx);
    if (!text) return '';
    return `\n\n${'#'.repeat(level)} ${text}\n\n`;
  }

  if (tag === 'a') {
    const href = getAttr(node, 'href').trim();
    const label = renderInline(node.children, { ...ctx, inLink: true });
    if (!label) return '';
    if (!href || href.startsWith('#')) return label;
    const url = resolveLink(href, ctx);
    if (!url) return label;
    return `[${escapeLinkLabel(label)}](${url})`;
  }

  if (tag === 'b' || tag === 'strong') {
    return wrapEmphasis(renderNodes(node.children, ctx), '**');
  }
  if (tag === 'i' || tag === 'em') {
    return wrapEmphasis(renderNodes(node.children, ctx), '*');
  }
  if (tag === 'blockquote') {
    const inner = renderNodes(node.children, ctx).trim();
    if (!inner) return '';
    const quoted = inner
      .split('\n')
      .map((line) => (line.trim() ? `> ${line.replace(/^\s+/, '')}` : '>'))
      .join('\n');
    return `\n\n${quoted}\n\n`;
  }
  if (tag === 'p') {
    const inner = renderNodes(node.children, ctx).trim();
    return inner ? `\n\n${inner}\n\n` : '';
  }
  if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main' || tag === 'header' || tag === 'footer' || tag === 'aside') {
    return `\n${renderNodes(node.children, ctx)}\n`;
  }
  if (tag === 'center') {
    return renderNodes(node.children, ctx);
  }
  if (tag === 'ul') return renderList(node, ctx, false);
  if (tag === 'ol') return renderList(node, ctx, true);
  if (tag === 'li') {
    const text = renderNodes(node.children, ctx).trim().replace(/\s+/g, ' ');
    return text ? `\n- ${text}\n` : '';
  }
  if (tag === 'table') return renderTable(node, ctx);
  if (tag === 'pre') {
    const text = textContent(node).replace(/\r\n/g, '\n').trim();
    return text ? `\n\n\`\`\`\n${text}\n\`\`\`\n\n` : '';
  }
  if (tag === 'code') {
    const text = textContent(node).replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return text.includes('`') ? text : `\`${text}\``;
  }
  if (tag === 'dl') {
    return `\n${renderNodes(node.children, ctx)}\n`;
  }
  if (tag === 'dt') {
    const text = renderInline(node.children, ctx);
    return text ? `\n**${text}**\n` : '';
  }
  if (tag === 'dd') {
    const inner = renderNodes(node.children, ctx).trim();
    return inner ? `\n${inner}\n` : '';
  }
  if (SIMPLE_INLINE_TAGS.has(tag)) {
    return renderNodes(node.children, ctx);
  }

  return node.children ? renderNodes(node.children, ctx) : '';
}

function normalizeMarkdown(markdown: string): string {
  const lines = markdown
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[ \t]+/, '').replace(/[ \t]+$/, ''));
  const output: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line === '') {
      blankRun += 1;
      if (blankRun <= 1 && output.length > 0) output.push('');
    } else {
      blankRun = 0;
      output.push(line);
    }
  }
  while (output.length > 0 && output[output.length - 1] === '') output.pop();
  return output.join('\n').trim();
}

function renderNodes(nodes: AnyNode[], ctx: RenderContext): string {
  return nodes.map((node) => renderNode(node, ctx)).join('');
}

interface AnchorToken {
  kind: 'anchor';
  anchor: string;
  text: string;
}
interface BrToken {
  kind: 'br';
}
interface HrToken {
  kind: 'hr';
}
interface NodeToken {
  kind: 'node';
  node: AnyNode;
}
type TocToken = AnchorToken | BrToken | HrToken | NodeToken;

function hasNamedAnchorDescendant(node: AnyNode): boolean {
  if (!isTag(node)) return false;
  if (node.name.toLowerCase() === 'a' && getAttr(node, 'name').trim()) return true;
  return node.children.some((child) => hasNamedAnchorDescendant(child));
}

function tokenizeToc(nodes: AnyNode[]): TocToken[] {
  const tokens: TocToken[] = [];
  for (const node of nodes) {
    if (isText(node)) {
      tokens.push({ kind: 'node', node });
      continue;
    }
    if (!isTag(node)) continue;
    const tag = node.name.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
    if (tag === 'br') {
      tokens.push({ kind: 'br' });
      continue;
    }
    if (tag === 'hr') {
      tokens.push({ kind: 'hr' });
      continue;
    }
    if (tag === 'a' && getAttr(node, 'name').trim()) {
      // Some legacy section anchors are never closed before a <br> and the
      // next link, so the parser nests the whole section inside the anchor.
      // Treat only the leading inline run as the heading and re-tokenize the
      // remainder as ordinary section content.
      let splitIndex = node.children.length;
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index];
        if (!isTag(child)) continue;
        const childTag = child.name.toLowerCase();
        if (childTag === 'br' || childTag === 'hr' || childTag === 'a' || BLOCK_TAGS.has(childTag)) {
          splitIndex = index;
          break;
        }
      }
      const headingNodes = node.children.slice(0, splitIndex);
      const restNodes = node.children.slice(splitIndex);
      tokens.push({
        kind: 'anchor',
        anchor: cleanText(getAttr(node, 'name')),
        text: cleanText(textContent(headingNodes)),
      });
      if (restNodes.length > 0) tokens.push(...tokenizeToc(restNodes));
      continue;
    }
    if (hasNamedAnchorDescendant(node)) {
      tokens.push(...tokenizeToc(node.children));
      continue;
    }
    tokens.push({ kind: 'node', node });
  }
  return tokens;
}

function cleanTocEntry(markdown: string): string {
  return markdown
    .replace(/^\s*[|]+\s*/, '')
    .replace(/\s*\[#[A-Za-z0-9_-]+\]/g, '')
    .replace(/^\[\*\*see related topic:\*\*\s*(\[[^\]]+\]\([^)]+\))\]$/i, '**See related topic:** $1')
    .trim();
}

function isGroupEntry(markdown: string): boolean {
  return /^\*\*[^*]+\*\*$/.test(markdown) || /^__[^_]+__$/.test(markdown);
}

export function parseTocSections(contentNodes: AnyNode[], publicBaseUrl: string, pageName: string): TocSection[] {
  const ctx: RenderContext = { publicBaseUrl, pageName };
  const tokens = tokenizeToc(contentNodes);
  const sections: TocSection[] = [];
  let current: TocSection | null = null;
  let lineNodes: AnyNode[] = [];
  let lineState: 'none' | 'heading' = 'none';

  const flushLine = () => {
    if (lineNodes.length === 0) {
      lineState = 'none';
      return;
    }
    const raw = renderNodes(lineNodes, ctx).replace(/\s+/g, ' ').trim();
    lineNodes = [];
    if (!raw) {
      lineState = 'none';
      return;
    }
    if (lineState === 'heading' && current) {
      const note = raw.replace(/^[-–—:]\s*/, '').trim();
      if (note) current.note = current.note ? `${current.note} ${note}` : note;
      lineState = 'none';
      return;
    }
    lineState = 'none';
    if (!current) return;
    const markdown = cleanTocEntry(raw);
    if (!markdown) return;
    current.entries.push({ markdown, kind: isGroupEntry(markdown) ? 'group' : 'entry' });
  };

  for (const token of tokens) {
    if (token.kind === 'anchor') {
      flushLine();
      current = {
        anchor: token.anchor,
        heading: token.text || token.anchor,
        entries: [],
        entryCount: 0,
      };
      sections.push(current);
      lineState = 'heading';
    } else if (token.kind === 'br') {
      flushLine();
    } else if (token.kind === 'hr') {
      flushLine();
      current = null;
      lineState = 'none';
    } else {
      lineNodes.push(token.node);
    }
  }
  flushLine();

  return sections
    .map((section) => ({
      ...section,
      entries: section.entries,
      entryCount: section.entries.filter((entry) => entry.kind === 'entry').length,
    }))
    .filter((section) => section.heading || section.entries.length > 0);
}

export interface TocSectionMatch {
  match?: TocSection;
  ambiguous?: TocSection[];
}

export function findTocSection(sections: TocSection[], query: string): TocSectionMatch {
  const wanted = normalizeForMatch(query);
  if (!wanted) return {};
  const candidates = sections.map((section) => ({
    section,
    anchor: normalizeForMatch(section.anchor),
    heading: normalizeForMatch(section.heading),
  }));
  const exact = candidates.find((item) => item.anchor === wanted || item.heading === wanted);
  if (exact) return { match: exact.section };

  const prefix = candidates.filter(
    (item) =>
      item.anchor.startsWith(wanted) ||
      item.heading.startsWith(wanted) ||
      (wanted.length >= 4 && (wanted.startsWith(item.anchor) || wanted.startsWith(item.heading))),
  );
  if (prefix.length === 1) return { match: prefix[0].section };
  if (prefix.length > 1) {
    const exactToken = prefix.find(
      (item) => item.anchor === wanted || item.heading === wanted || item.anchor.split(' ')[0] === wanted,
    );
    if (exactToken) return { match: exactToken.section };
    return { ambiguous: prefix.slice(0, 12).map((item) => item.section) };
  }

  const contains = candidates.filter(
    (item) =>
      (wanted.length >= 3 && (item.anchor.includes(wanted) || item.heading.includes(wanted))) ||
      item.anchor.split(' ').includes(wanted) ||
      item.heading.split(' ').includes(wanted),
  );
  if (contains.length === 1) return { match: contains[0].section };
  if (contains.length > 1) return { ambiguous: contains.slice(0, 12).map((item) => item.section) };
  return {};
}

export function renderTocSection(section: TocSection): string {
  const lines: string[] = [`## ${section.heading}`];
  if (section.note) lines.push('', `_${section.note}_`);
  let inList = false;
  for (const entry of section.entries) {
    if (entry.kind === 'group') {
      lines.push('', entry.markdown);
      inList = false;
    } else {
      if (!inList) {
        lines.push('');
        inList = true;
      }
      lines.push(`- ${entry.markdown}`);
    }
  }
  return lines.join('\n');
}

export function renderTocMarkdown(toc: TocPage): string {
  return normalizeMarkdown(toc.sections.map(renderTocSection).join('\n\n'));
}

export function extractLastModified(html: string): string | undefined {
  const match = /Last modified:\s*([^<\r\n]+)/i.exec(html);
  if (!match) return undefined;
  const value = cleanText(match[1]);
  return value || undefined;
}

function extractHtmlTitle(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return '';
  return cleanText(decodeBasicEntities(match[1].replace(/<[^>]+>/g, ' ')));
}

function extractHeading(root: Element | null): string {
  if (!root) return '';
  const heading = findOne(
    (el) => el.name === 'h1' || el.name === 'h2',
    root.children,
  );
  if (!heading) return '';
  return cleanText(textContent(heading));
}

export function publicPageUrl(publicBaseUrl: string, name: string, anchor?: string): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  if (!name || name.toLowerCase() === 'homepage' || name.toLowerCase() === 'home') {
    return `${base}/`;
  }
  const query = `name=${encodeURIComponent(name)}`;
  return anchor ? `${base}/index.php?${query}#${encodeURIComponent(anchor)}` : `${base}/index.php?${query}`;
}

export function renderMarkdown(nodes: AnyNode[], publicBaseUrl: string, pageName: string): string {
  return normalizeMarkdown(renderNodes(nodes, { publicBaseUrl, pageName }));
}

export function parsePageHtml(
  html: string,
  options: {
    name: string;
    publicBaseUrl: string;
    sourceUrl?: string;
  },
): ParsedPage {
  const { name, publicBaseUrl } = options;
  const doc = parseDocument(html);
  const root = getContentRoot(doc);
  const htmlTitle = extractHtmlTitle(html);
  const heading = extractHeading(root);
  const normalizedName = name.trim().toLowerCase();
  const sourceUrl = options.sourceUrl ?? publicPageUrl(publicBaseUrl, name);
  const isNotFound = /^404\b/i.test(htmlTitle) || /^404\s+not\s+found\b/i.test(heading);
  const sidebar = isNotFound ? [] : extractSidebar(html);

  if (isNotFound) {
    return {
      name,
      title: htmlTitle || '404 Not Found',
      heading,
      kind: 'not_found',
      sourceUrl,
      markdown: '',
      plainText: '',
      sidebar: [],
      isNotFound: true,
    };
  }

  const contentNodes = root ? root.children : [];
  const baseMarkdown = root ? renderMarkdown(contentNodes, publicBaseUrl, name) : '';
  const plainText = root ? cleanText(textContent(root)) : '';
  const lastModified = extractLastModified(html);
  const sidebarSlugs = new Set(sidebar.map((entry) => entry.slug.toLowerCase()));

  let kind: PageKind = 'article';
  if (!normalizedName || normalizedName === 'home' || normalizedName === 'homepage') {
    kind = 'home';
  } else if (sidebarSlugs.has(normalizedName)) {
    kind = 'topic';
  }

  let toc: TocPage | undefined;
  const looksLikeToc = /table of contents/i.test(htmlTitle) || /table of contents/i.test(heading);
  if (kind !== 'home' && root) {
    const sections = parseTocSections(contentNodes, publicBaseUrl, name);
    if (sections.length > 0 && (looksLikeToc || kind !== 'topic') && sections.length >= 2) {
      const hasManyNamedAnchors = sections.length >= 3;
      const hasTocTitle = looksLikeToc;
      if (hasTocTitle || (hasManyNamedAnchors && kind !== 'topic')) {
        toc = { sections };
        if (hasTocTitle) kind = 'toc';
      }
    }
  }

  const markdown = toc && kind === 'toc' ? renderTocMarkdown(toc) : baseMarkdown;
  const title = htmlTitle || heading || (name || 'IsThatLegal.ca');

  return {
    name,
    title,
    heading,
    kind,
    sourceUrl,
    ...(lastModified ? { lastModified } : {}),
    markdown,
    plainText,
    ...(toc ? { toc } : {}),
    sidebar,
    isNotFound: false,
  };
}

export interface MarkdownSectionMatch {
  markdown?: string;
  heading?: string;
  ambiguous?: string[];
}

/** Finds a heading in rendered markdown and returns it through the next peer/higher heading. */
export function extractMarkdownSection(markdown: string, query: string): MarkdownSectionMatch {
  const wanted = normalizeForMatch(query);
  if (!wanted) return {};
  const lines = markdown.split('\n');
  const headings: Array<{ line: number; level: number; text: string }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[index]);
    if (match) headings.push({ line: index, level: match[1].length, text: match[2] });
  }
  if (headings.length === 0) return {};

  const findMatches = (predicate: (text: string) => boolean) =>
    headings.filter((heading) => predicate(normalizeForMatch(heading.text)));

  let matches = findMatches((text) => text === wanted);
  if (matches.length === 0) matches = findMatches((text) => text.startsWith(wanted));
  if (matches.length === 0 && wanted.length >= 3) {
    matches = findMatches((text) => text.includes(wanted) || text.split(' ').includes(wanted));
  }
  if (matches.length === 0) return {};
  if (matches.length > 1) {
    // Prefer the shallowest heading, then the first one.
    const shallowest = Math.min(...matches.map((item) => item.level));
    const top = matches.filter((item) => item.level === shallowest);
    if (top.length > 1) return { ambiguous: top.slice(0, 12).map((item) => item.text) };
    matches = top;
  }

  const target = matches[0];
  let end = lines.length;
  for (const heading of headings) {
    if (heading.line > target.line && heading.level <= target.level) {
      end = heading.line;
      break;
    }
  }
  const section = normalizeMarkdown(lines.slice(target.line, end).join('\n'));
  return { markdown: section, heading: target.text };
}
