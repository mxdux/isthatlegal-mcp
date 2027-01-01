#!/usr/bin/env node
/**
 * Refreshes data/catalog.json, the offline fallback used by isthatlegal_search
 * when the live sitemap cannot be reached. Only page slugs and dates are kept;
 * no page content is stored in the repository.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITEMAP_URL = process.env.ISTHATLEGAL_SITEMAP_URL || 'http://www.isthatlegal.ca/sitemap.xml';
const outputPath = fileURLToPath(new URL('../data/catalog.json', import.meta.url));

function decodeXml(value) {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#0?39;/gi, "'");
}

const response = await fetch(SITEMAP_URL, {
  headers: { 'user-agent': 'IsThatLegalMCP-catalog-builder/0.1 (+https://github.com/mxdux/isthatlegal-mcp)' },
});
if (!response.ok) throw new Error(`Sitemap request failed: HTTP ${response.status}`);
const xml = await response.text();

const names = [];
const seen = new Set();
for (const match of xml.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)) {
  const loc = decodeXml(match[1].trim());
  let url;
  try {
    url = new URL(loc);
  } catch {
    continue;
  }
  const name = url.searchParams.get('name')?.trim();
  if (!name || seen.has(name.toLowerCase())) continue;
  if (!/^[A-Za-z0-9._-]+$/.test(name)) continue;
  seen.add(name.toLowerCase());
  names.push(name);
}

if (names.length < 100) throw new Error(`Refusing to write a suspiciously small catalog (${names.length} pages).`);
names.sort((a, b) => a.localeCompare(b));

const catalog = {
  generatedAt: new Date().toISOString(),
  source: SITEMAP_URL,
  pageCount: names.length,
  pages: names,
};
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, JSON.stringify(catalog), 'utf8');
console.log(`Wrote ${names.length} page slugs to ${outputPath}`);
