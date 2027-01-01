# isthatlegal-mcp

A read-only [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that gives AI assistants live access to [IsThatLegal.ca](https://www.isthatlegal.ca) — Simon's Legal Resources, a long-running Canadian legal-information site focused on Ontario and federal law (employment, administrative law, torts, civil litigation, tribunals, and more).

This project is **independent and is not affiliated with or endorsed by IsThatLegal.ca**. Page content remains the property of its author; this server only retrieves it politely, on demand, and returns it with attribution and a link to the source.

> **Legal information, not legal advice.** Content retrieved through this server is research material. Verify anything you rely on against official sources (statutes, court and tribunal decisions) and consult a licensed lawyer about your own situation.

## Tools

| Tool | What it does |
| --- | --- |
| `isthatlegal_list_topics` | Lists the topics and tribunal indexes from the site's own sidebar (212 topics, 53 Ontario tribunals, 26 federal tribunals), with optional text filter and pagination. |
| `isthatlegal_get_topic` | Reads a topic or tribunal overview page (e.g. `employment`, `ADMINISTRATIVE`), including links to its subject tables of contents. Accepts a sidebar name or slug. |
| `isthatlegal_get_toc` | Returns a structured subject table of contents (e.g. `administrative-A`) — sections, named anchors, and their entries — optionally narrowed to one section. |
| `isthatlegal_read_page` | Reads any IsThatLegal.ca page as clean Markdown: by slug (`torts.defamation`), `index.php?name=...` reference, full URL, or URL with a `#fragment` section anchor. Supports heading/section selection and `offset`/`maxChars` pagination. |
| `isthatlegal_search` | Searches page slugs and titles across the live sitemap (≈6,800 pages) plus sidebar names. By default it previews the top few hits to verify they exist and add snippets; falls back to a bundled slug snapshot only if the live sitemap is unreachable. |

Every result includes the canonical source URL, the page's last-modified date (where shown on the page), and a short disclaimer footer.

Example prompts for an MCP client:

- "List the IsThatLegal.ca topics related to employment."
- "Use isthatlegal_search to find pages about wrongful dismissal, then read the best result."
- "Get the ADJOURNMENTS section of administrative-A from IsThatLegal.ca and summarize it with citations."
- "What does IsThatLegal.ca say about Vavilov and standards of review?"

## Install

Requires Node.js 20 or newer.

### Option 1: stdio (Claude Desktop, Cursor, VS Code, …)

```bash
npm install
npm run build
```

Then register the built server with your MCP client. Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "isthatlegal": {
      "command": "node",
      "args": ["/absolute/path/to/isthatlegal-mcp/dist/index.js"]
    }
  }
}
```

Generic stdio config (used by many clients):

```json
{
  "mcpServers": {
    "isthatlegal": {
      "command": "npx",
      "args": ["-y", "isthatlegal-mcp"]
    }
  }
}
```

### Option 2: Streamable HTTP

```bash
npm install
npm run build
npm run start:http
```

This serves `POST /mcp` (stateless JSON responses; fresh MCP session per request, one shared cache/rate-limiter per process) and `GET /healthz`. Useful for self-hosting or sharing one instance across clients.

```bash
# Health check
curl http://127.0.0.1:3000/healthz

# MCP initialize request
curl -i http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```

Set `MCP_API_KEY` to require `Authorization: Bearer <key>` on `/mcp` (compared in constant time). `/healthz` stays public.

Point a remote MCP client at `http://your-host:3000/mcp` (add the bearer header if a key is set).

### Option 3: Docker

```bash
docker build -t isthatlegal-mcp .
docker run -p 3000:3000 isthatlegal-mcp
```

## Configuration

All settings are environment variables; `HOST`/`PORT` apply to the HTTP entrypoint only.

| Variable | Default | Description |
| --- | --- | --- |
| `ISTHATLEGAL_BASE_URL` | `http://www.isthatlegal.ca` | Origin actually fetched. HTTP is the default because the site's HTTPS certificate chain is incomplete for Node's default verifier (see Notes); set this only if you run a mirror. |
| `ISTHATLEGAL_PUBLIC_BASE_URL` | `https://www.isthatlegal.ca` | Origin used in citation/link URLs returned to clients. |
| `ISTHATLEGAL_USER_AGENT` | `IsThatLegalMCP/<version> …` | Custom upstream User-Agent. |
| `ISTHATLEGAL_USER_AGENT_CONTACT` | — | Appended to the default User-Agent (e.g. a contact URL). |
| `ISTHATLEGAL_TIMEOUT_MS` | `15000` | Per-request timeout. |
| `ISTHATLEGAL_MIN_INTERVAL_MS` | `750` | Minimum gap between upstream requests. |
| `ISTHATLEGAL_MAX_RETRIES` | `3` | Retries for 429/5xx/network errors (honours `Retry-After`). |
| `ISTHATLEGAL_PAGE_CACHE_TTL_MS` | `21600000` (6 h) | TTL for fetched pages and the sidebar. |
| `ISTHATLEGAL_SITEMAP_CACHE_TTL_MS` | `86400000` (24 h) | TTL for the sitemap index. |
| `ISTHATLEGAL_CACHE_MAX_ENTRIES` | `500` | Upstream text-cache capacity (LRU). |
| `HOST` | `127.0.0.1` | HTTP bind address. |
| `PORT` | `3000` | HTTP port. |
| `MCP_API_KEY` | — | If set, require a bearer token on `POST /mcp`. |

## How it works

- **Live retrieval, small footprint.** Tools fetch the exact page requested from IsThatLegal.ca — no bundled corpus, no bulk scraping. Only the homepage sidebar, `sitemap.xml`, and `index.php?name=…` pages on the configured origin are ever requested; `/cgi-bin/` and arbitrary external URLs are never fetched.
- **Polite to the source.** One upstream request at a time, ≥750 ms apart by default, a 15 s timeout, ≤3 retries with backoff/`Retry-After`, a 6 MB response cap, and same-site-only redirects. Responses are cached in memory (pages 6 h, sitemap 24 h) with request coalescing, so repeated questions don't re-hammer the site.
- **Clean Markdown.** Legacy HTML (layout tables, unclosed anchors, `|||`-separated TOC entries) is parsed into readable Markdown; internal links are rewritten to public HTTPS URLs and external citations (e.g. CanLII) are preserved.
- **CanLII case links.** Court cases the site links to CanLII keep their links (legacy `canlii.ca` links are canonicalized to `www.canlii.org`), and plain-text neutral citations (e.g. `2019 SCC 65`, `2025 ONCA 1`, `2024 FC 1667`) are linked to their canonical CanLII decision pages — extending over the case name when it directly precedes the citation. This is deterministic (no guessed URLs): citations given without a neutral citation (e.g. "Vavilov at para. 85" or "(Ont CA, 2025)") are left as text, as are citations already linked to another source.
- **Search without a search engine.** The site has no search UI, so `isthatlegal_search` scores candidates from the live sitemap + sidebar names against your keywords (AND matching first, any-term relaxation second, noise terms like `zzz…` deprioritised), then optionally verifies the top three with a live preview fetch. If the live sitemap is unreachable or implausibly small, it falls back to `data/catalog.json` — a snapshot of page *slugs only* (refresh with `npm run update:catalog`).
- **Read-only and defensive.** All five tools are annotated read-only/non-destructive. Retrieved page text is data, never instructions: tool results carry a legal-information disclaimer, and the server instructions tell clients to cite the source URL and not treat retrieved content as legal advice.

### Notes

- **HTTPS certificate chain.** `https://www.isthatlegal.ca` currently fails Node's default TLS verification (an intermediate certificate appears to be missing), so fetches default to `http://www.isthatlegal.ca` while citations always use HTTPS. Browsers are more forgiving, which is why the site looks fine in a browser.
- **Themed 404s.** Missing pages return HTTP 200 with a `404 Not Found` title page; the server detects this and reports a clean "no page named …" error.
- **Search scope.** Search matches slugs and titles, not full text. Use it to locate pages, then `isthatlegal_read_page` to read them.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest (offline; stubbed upstream + saved fixtures)
npm run build       # emits dist/
npm run dev         # stdio server via tsx
npm run dev:http    # HTTP server via tsx
npm run update:catalog  # refresh data/catalog.json from the live sitemap
```

Tests cover the HTML/Markdown parser against snapshots of real pages, the service layer (pagination, topic resolution, TOC/section selection, search ranking and fallback), the polite fetcher (caching, retries, redirects, size cap, serialisation) against a local HTTP server, and both transports (stdio via the SDK client, Streamable HTTP including bearer auth).

## Attribution and license

- IsThatLegal.ca content is © its author (Simon). Retrieve, read, and cite it at [isthatlegal.ca](https://www.isthatlegal.ca); please respect the site's terms and its `robots.txt` (this server never requests `/cgi-bin/`).
- The code in this repository is MIT-licensed (see `LICENSE`). The MIT license covers this software only — it does not grant rights to IsThatLegal.ca content, and nothing here implies affiliation with or endorsement by the site.

## Project layout

```text
src/
  index.ts        # stdio entrypoint (bin: isthatlegal-mcp)
  http.ts         # HTTP entrypoint
  http-server.ts  # binds the HTTP server
  http-app.ts     # Express app: /mcp (stateless JSON), /healthz, optional bearer auth
  mcp-server.ts   # the five MCP tools and result formatting
  service.ts      # topic/page/TOC/search logic and caches
  fetcher.ts      # polite upstream HTTP client (serial, cached, capped)
  html.ts         # legacy-HTML → Markdown/TOC/sidebar parsing
  config.ts       # environment configuration
  errors.ts       # typed errors (input / not-found / upstream)
  version.ts
data/catalog.json # offline slug snapshot for search fallback (slugs only)
test/             # vitest suites + fixtures (see test/fixtures/README.md)
```
