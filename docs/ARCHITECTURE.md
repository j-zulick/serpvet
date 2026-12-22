# Architecture

## Components

| Component | Language | Role |
|---|---|---|
| `gateway/` | Node 24 | MCP + HTTP server. Auth, tool grants, rate limits, search routing, reading ladder, research jobs, evidence store, citation verification. |
| `services/camoufox-reader` | Python | Stealth Firefox (Camoufox) for JavaScript pages and for the browser-only Google and DuckDuckGo search routes. All of the browser's connections go through a proxy inside the container that applies the address policy to each one. |
| `app/` | Node | Web UI. A dependency-free server holds its own gateway token (job tools only), streams progress to the browser over server-sent events, and exposes report, export and live re-check endpoints. |
| `ops/monitor/` | Node | Scheduled engine-health and citation-rot monitors that call the gateway's HTTP API. |
| `services/nli-scorer` | Python | CPU NLI cross-encoder (`DeBERTa-v3-base-mnli-fever-anli`) that scores whether a passage supports a claim. No network at runtime. |
| crawlee-server (image `ghcr.io/j-zulick/crawlee-server`) | Node | Optional Crawlee crawler for many pages of one site (plain HTTP by default; with its browser image, `render: "browser"` renders each page as a desktop, mobile or tablet browser first): generic records or normalised vehicle listings. Token-protected, SSRF-guarded on every hop, robots.txt respected. Backs `crawl_site` / `crawl_inventory`. |
| SearXNG | external image | Meta-search over Brave, Bing, YaCy, Wikipedia, arXiv, etc. JSON API only, private network only. |
| Local LLM | external image | Any OpenAI-compatible server (llama.cpp, Ollama, vLLM) for planning and synthesis. |
| Firecrawl, Byparr | optional | Extra reading tiers for hard pages, off by default. |

## Search

`research_search` goes through an engine router:

1. **Intent routing (`rules-rrf-v2`).** The query is classified (general, technical, scholarly, news, comparison) and
   up to three compatible engines are chosen. Engines that can't honour the request are listed with a reason, for
   example `time_range_not_supported`, `cooldown` or `explicit_only`.
2. **Fusion.** Results are merged with reciprocal-rank fusion. URLs are normalized (tracking parameters stripped,
   identity parameters kept), duplicates from one engine get one vote, and topic match and domain diversity
   re-rank the shortlist.
3. **Browser routes.** The engine names `google` and `duckduckgo` go to the Camoufox routes instead of SearXNG,
   because both challenge datacenter HTTP clients. Google now wraps result links in opaque `/goto` tokens; the
   browser resolves them in-page (scroll into view, then a referer-bound request) so results carry real destination
   URLs. Both routes have per-query intervals (about 20 s / 10 s), daily caps and long cooldowns after a CAPTCHA.
   In automatic mode one browser route can be added as a supplement, and if it is rate-limited the search
   continues without it.
4. **Profiles.** `research_profile_search` queries OpenAlex + Semantic Scholar (merged by DOI) or GitHub (stars,
   license, archived, last push), a company (Wikidata facts; SEC EDGAR filings when `RESEARCH_SEC_USER_AGENT` is
   set) or open roles (Greenhouse, Lever and Ashby public job boards, named in the query). Fixed public APIs only.

Engine health, cooldowns and counters are exposed by `research_status`.

### Tavily-compatible API

`POST /search` accepts Tavily's request body (`query`, `max_results`, `search_depth`, `topic`, `time_range`/`days`,
`include_domains`, `exclude_domains`, `include_raw_content`) with the same bearer token and grants as `/v1/call`. It
maps onto `research_search`, and onto `search_and_read` for raw content or advanced depth. Responses use Tavily's
shape plus an `serpvet` block with engine provenance and notes. `answer` is always `null` and `images` always
`[]`; they are reported as unsupported rather than faked.

## Reading ladder

`read_page` / `search_and_read` / research jobs read through a ladder:

1. **Native fetch.** DNS is resolved once and pinned, every resolved address is checked (private, loopback,
   link-local, metadata, CGNAT, NAT64, IPv4-mapped IPv6), redirects are re-checked hop by hop, and size and time are
   bounded.
2. **Firecrawl** (optional) for thin or JavaScript-heavy pages.
3. **Camoufox render.** The browser reaches the network only through a proxy in its container, which applies the same
   address policy to every connection. A request interceptor stops most refused requests before that.
4. **Byparr clearance** (optional) for interstitial challenges, with per-domain intervals and daily caps.

PDF and image OCR run in a separate worker with no network access when it is configured.

When a PageVet server is configured, every page is cleaned by its guard before any model reads it; see
[Guarding pages before a model reads them](EVIDENCE.md#guarding-pages-before-a-model-reads-them).

**Crawling is a separate path, not a ladder rung.** The ladder reads one page as well as possible; the crawler
(`crawl_site`, `crawl_inventory`) reads many pages of one known site quickly, with no model: plain HTTP first, and Firecrawl rendering (when `FIRECRAWL_URL` is set) for pages built by JavaScript or blocked for plain HTTP. The service is [crawlee-server](https://github.com/j-zulick/crawlee-server) (2.3 or later). Listing pages built by JavaScript come back empty over plain HTTP: `render: "browser"` (and `device`) asks the crawler to render them first. That needs its browser image (2.3.1-browser or later); the standard image answers `browser_not_configured`, and SerpVet passes that on. It
extracts JSON-LD first, then microdata, then CSS selectors, and records which layer produced each field so a site
change shows up as "extractor drift" rather than silently wrong data. Records with missing required fields are the
candidates for a model pass. This removes the dependency on Firecrawl's crawl endpoint for multi-page work.

## Research jobs

Every page a job reads is saved as WARC/1.1: the exact HTTP response bytes (with allow-listed headers) when the page
was read over plain HTTP, the cleaned text the model saw, and a metadata record. `page_changes` later diffs a saved
source against the live page, paragraph by paragraph.

Before reading, candidate pages are ordered by **source type**, then by search rank. The types are primary
(government, standards, official docs, or the organisation named in the question), reference (encyclopedias,
lifecycle trackers), unclassified, secondary (blogs, forums) and low-value (dictionaries, video, social). The same
type is passed to the synthesis model, which is told to cite primary sources when they support a claim. Each report
includes `source_quality`, the share of its citations that point to primary sources.

`research_start` launches a bounded background job. The defaults are also the maximums: 5 minutes, 30 searches,
20 pages and 8,000 characters per page, and callers can only lower them. The agent:

1. plans 1–5 queries (local model; the paid fallback is off in free modes);
2. searches, filters by allow/block domains, and reads the top sources;
3. saves each read as an **evidence record** (`n03.evidence/1.0.1`): requested and final URL, timestamps, renderer,
   SHA-256 of the cleaned text, and a WARC/1.1 capture;
4. asks the model for findings with exact quotes, then validates every quote against the stored text (see
   [EVIDENCE.md](EVIDENCE.md));
5. if `depth` > 1, runs follow-up rounds: the draft's `follow_up_queries` (new ones only) are searched and read
   within the remaining budget, then the report is re-synthesized. Rounds stop early when nothing new is found;
6. returns the report: findings, contradictions, gaps, uncertainty, sources, failures and the stop reason.

Jobs survive restarts (SQLite plus startup recovery), report progress for streaming UIs, can be cancelled, and
accept idempotency keys.

## Web app

The browser talks only to the app, which runs behind nginx basic auth (`deploy/app/nginx-location.conf`). The app
holds a gateway client of its own, granted only the job tools, and the token never reaches the browser.

- **Server side:** strict CSP (no inline script), a custom-header + same-host-Origin CSRF check on every POST, job and
  source id validation before any gateway call, and gateway credential failures mapped to 502 so the browser never
  re-prompts.
- **Progress:** `research_progress` is polled and only changes are forwarded as server-sent events, with event ids
  for `Last-Event-ID` resume, pings, and a client-side stall watchdog.
- **Citations:** each one shows its exact quote, source and character offsets. **Re-check live** calls
  `verify_citation(check_live: true)` and renders four badges: snapshot integrity, quote position, live drift, and
  NLI support with its score.
- **Rendering:** everything goes through `textContent`, and only http(s) links are rendered.

## Security model

- **Clients.** Each client has a bearer token. Only its SHA-256 is stored. Each client also has an explicit tool
  list and a per-minute rate limit. Host and Origin headers are validated (DNS-rebinding protection).
- **OAuth (optional).** For remote MCP the gateway is an OAuth 2.1 resource server: RFC 9728 metadata, JWT access
  tokens verified against the issuer's JWKS, audience-bound to this resource, and scopes mapped to tool grants. Each
  subject gets an opaque client id, so jobs and limits are per user ([DEPLOY.md](DEPLOY.md#remote-mcp-over-oauth-21)).
- **Containers.** Read-only root filesystems, `cap_drop: ALL`, `no-new-privileges`, non-root users, and service
  ports bound to localhost or a private network.
- **Egress.** Each service applies the SSRF policy itself. In production, host firewall rules also block the
  research containers from reaching private ranges.
- **Prompt injection.** Page text is data. The planner and synthesizer return strict JSON. Model output never turns
  into a tool call or a URL fetch, and quotes are checked mechanically.
- **Observability.** OpenTelemetry spans carry only allow-listed metadata (tool, engine, tier, durations,
  hashed client id). They never include query text, URL paths or page text. A log-scan script checks the
  deployed containers for secrets and page text. Compose profile `observability` adds Jaeger v2 to view them.
- **Supply chain.** Release images are built once in CI, with an SBOM and SLSA provenance; dependencies are
  pinned, Dependabot keeps them current, and CodeQL and gitleaks run on every push ([DEPLOY.md](DEPLOY.md)).

## Design decisions

### 1. Own the search stack instead of renting a search API
Most deep-research agents send their queries to Tavily, Exa, Serper or a similar API by default. That puts a
per-query bill on every user and hides how results are ranked. It also means the only thing the agent keeps of a
source is a snippet and a URL. Here, SearXNG plus browser routes cost nothing per query, ranking is inspectable
(`routing.queried`, `omitted` with reasons, RRF observations per result), and every source the agent relies on is
fetched and stored by this system. The trade-off is operational: engines rate-limit and challenge datacenter IPs,
so the router tracks cooldowns and degrades openly instead of failing silently.

### 2. Citations are exact quotes plus a capture, not URLs
A URL is a pointer to something that changes. A hashed capture of the exact text, with the quote's position in it,
is evidence that can be checked mechanically. WARC/1.1 was chosen over a custom format because it is the web
archiving standard: other tools can read the captures, and the format already distinguishes raw responses,
rendered resources and derived text.

### 3. Mechanical checks first, models second
Quote membership is checked with string matching, never by a model. Semantic support uses an NLI cross-encoder
because it is small, CPU-only, deterministic and measurable. On 48 hand-labeled pairs it scored 97.9 % with zero
false "supported" verdicts. On 300 harder out-of-domain pairs it scored 67 %, so its output is reported as a
signal with probabilities and is never used to delete or rewrite findings.

### 4. Browser routes are rate-limited, not scaled out
Google and DuckDuckGo are reached through one stealth browser, with an interval per query, a daily cap and long
cooldowns after any CAPTCHA. That is slow by design: about 20 s per Google query. The aim is a sustainable
personal research tool that behaves like a careful human, not a scraping farm. Rotating proxies were evaluated
and rejected: a test egress proxy on a second datacenter IP was flagged after about one query.

### 5. Free by default, paid by choice
`MODEL_MODE=local | free-tier | paid` sets the cost envelope in one place. Free modes strip the paid credentials
from the process environment and size synthesis inputs to the model's context window. A misconfigured mode fails
at startup instead of quietly using a metered key.

### 6. Every service enforces its own safety
The gateway, the browser service and the clearance service each apply the SSRF policy themselves. They do not
trust a caller to have checked first. This duplication is deliberate: a bug in one layer should not open the others.
