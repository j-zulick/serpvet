# Using SerpVet as a search engine

SerpVet can be used as a plain search engine as well as for research. You get links, titles and snippets, with no AI overview and no ads. It works in the web app (`/app`, the **Search** tab), over MCP, and over HTTP.

## Three ways to search

| Tool | What it returns | Typical use |
|---|---|---|
| `research_search` | Results from the open engines through SearXNG (Brave, Bing, DuckDuckGo, YaCy, Wikipedia…), merged by rank fusion | Wide, free discovery |
| `google_search` | Google's organic results only | When Google's ranking matters |
| `compare_search` | Both of the above, one row per page: Google rank, each other engine's rank, `agreement` (`both` / `google_only` / `others_only`), `rank_gap` | Seeing where Google and the open web agree; the widest set of links |

None of them calls a model.

```bash
curl -fsS http://127.0.0.1:8788/v1/call -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"tool":"compare_search","arguments":{"query":"python 3.14 free threading","time_range":"month"}}'
```

The web app's search URL can be shared, for example `/app/#search?q=python+3.14&mode=compare&time=month`.

## Google results

Results come only from Google's organic listings:

- **Left out:** the AI Overview, top, bottom and in-results ads ("Sponsored"), People also ask, top stories and other answer boxes. The response's `left_out` field counts what was dropped, so you can see that it happened.
- **Counted as present, not read:** Shopping blocks, map packs (`local_pack`), listing carousels for a vertical such as vehicles, homes, jobs or hotels (`listings`), the same carousels when paid (`sponsored_listings`, also counted as ads) and entity or business panels (`knowledge_panel`). Links inside them are never taken as organic results. A results page for a local purchase often holds more of these blocks than organic results, which is why a capture can list only a few pages.
- **Where the counts are kept:** a capture's Google entry (`engines.google.blocks`, saved with the search) holds the page's own blocks; the top-level `left_out` of a search lists engines that were not asked. Signed-out Google captures also keep `engines.google.page_shape`, the page's shape without its text: size and SHA-256, layout (`rso`, `search` or `main`), how many title links it had, its short block headings and its `data-attrid` markers. It tells a plainer page from blocks the parser skipped. Never kept for signed-in pages. `engines.google.extraction` says how the results were read: `parser` (from the page's HTML) or `browser` (the browser's simpler extraction, used only when the HTML was not returned; `page_shape.omitted` then says why).
- **Real destinations:**
  - `/url?q=` and `/imgres` redirect links are decoded without a request;
  - opaque `/goto?url=` tokens are resolved once and remembered for 30 days;
  - ad clicks (`/aclk`, googleadservices.com) are dropped.
- **Clean URLs:** tracking parameters (`utm_*`, `gclid`, `srsltid`, `fbclid`, …) and `#:~:text=` fragments are removed. Every result carries the real `url`. When Google wrapped the link, the original is kept as `google_url` for provenance.
- **Filters:** `page` (1–10), `time_range` (day, week, month or year), `country` (two letters), `safe`.

### Providers and volume

`google_search` tries providers in the order set by `RESEARCH_GOOGLE_PROVIDERS` (default `browser,serper,serpapi`). A provider is skipped while it is rate limited, cooling down after a CAPTCHA, out of its daily cap, or not configured.

| Provider | Cost | Volume | Setup |
|---|---|---|---|
| `browser` | Free | About 1 query per 20 s, at most 6 an hour and 100 a day (`RESEARCH_GOOGLE_DIRECT_*`); a captcha pauses it for 1 hour, doubling up to 20 hours while captchas repeat; the counts and the pause survive restarts | The Camoufox service (already part of the stack) |
| `serper` | 2,500 free queries at sign-up, then paid credits | Seconds per query; your daily cap | `RESEARCH_GOOGLE_SERPER_KEY_FILE` |
| `serpapi` | Small free monthly allowance, then a paid plan | Seconds per query; your daily cap | `RESEARCH_GOOGLE_SERPAPI_KEY_FILE` |

How the chain behaves:

- **Waiting:** a search waits up to 25 s for the browser's next slot. In `auto` mode, if a configured API still has budget, it answers straight away instead of waiting.
- **`prefer`:** `prefer: "free"` never spends API budget, and `prefer: "api"` tries the APIs first.
- **Caps:** daily caps are stored on disk (`state/google/usage.json`), so a restart cannot overspend them.
- **Cache:** identical queries are answered from a 6-hour cache (`RESEARCH_GOOGLE_CACHE_TTL_S`). Pass `fresh: true` to skip it.

Prices and free allowances are set by the providers and change; check their sites before you rely on them. Google's own Custom Search JSON API is not used: it is closed to new customers and is discontinued on 1 January 2027.

### Checking the parser against live Google

Google changes its results-page markup without notice. If results ever include an AI Overview link, an ad or a "People also ask" question:

1. Save the results page HTML from the browser service (`/serp` with `"want_html": true`).
2. Add it as a fixture under `gateway/test/fixtures/google/`.
3. Extend `gateway/test/google-results.test.mjs`.

`node services/camoufox-reader/check_serp_js.mjs` runs the in-browser fallback extractor on the same fixture.

## Devices and signed-in results

**The device grid.** `serp action=compare` answers end with a text table: one row per page, one column per condition,
each cell the page's rank there ("–" when it wasn't listed). In clients that support MCP Apps the `serp` tool also
links an interactive view of the same table (`ui://serpvet/device-grid`); other clients show the text. With
`RESEARCH_APP_URL` set, compare answers also carry `grid_url`, which opens the grid on the web app's `/grid` page. The
three options and how to move the page to a Vercel app: [docs/DEVICE-GRID.md](DEVICE-GRID.md).

One `search` call takes `device` (`desktop`, `mobile`, `tablet`) and `session` (`signed_out`, `signed_in`, or `signed_in_unpersonalized`: the signed-in account with Google's personalisation switched off for that search). Every
result carries the conditions it was captured under, and every engine says how it produced them.

- **Mobile and tablet** come from the free browser route (Firefox for Android user agent and viewport; turn it on with
  `RESEARCH_GOOGLE_DIRECT_DEVICES=desktop,mobile,tablet` after one live mobile and tablet search parse) or from SerpApi's
  `device` setting. Both are emulation. A physical phone, a signed-in profile and a different location are separate
  conditions, and one difference between two result lists cannot identify its cause.
  **Live check (30 Nov 2026):** the free route's mobile and tablet pages first returned 0 results. Google serves the
  Firefox for Android user agent its basic layout (no `#search`, results under `#main`, opaque `/url?q=` links), and the
  parser counted the whole page as one AI Overview block. Since 0.3.0 the parser reads that layout and the gateway
  resolves each link with one redirect request ([comparison case](examples/comparison/)).
- **Signed-in** results are Google as a signed-in browser sees them, with personalisation on. They come only from the
  browser route, using cookies exported from a dedicated Google account (never a personal one), and are off by default.
  The browser service checks that the page really is signed in; if Google shows it signed out, signed-in searches pause
  for a day and `research_status` says the cookies need renewing. Default cap: 20 a day, one a minute.
- **Set up signed-in capture:** create a dedicated Google account, sign in to it in a clean browser profile, export the
  google.com cookies (a JSON export or `cookies.txt`), save them as `deploy/google-cookies.json`, uncomment its line in
  `compose.yaml` and set `RESEARCH_GOOGLE_SIGNED_IN_ENABLED=true`. Google's terms restrict automated searching; the risk
  sits with that account, which is why volume stays low.
- **Result addresses on the browser route:** Google can wrap result links as opaque `/goto` tokens, resolved inside the
  browser. A link that still can't be resolved keeps its place under the address the page showed for it (its cite line,
  cut at the first shortened part) with `url_exact: false`, so a capture never comes back empty just because Google held
  its links back. Such an address can be a site's section page rather than the exact page; it is never a Google address,
  and another engine that has the exact address clears the mark. Each Google engine entry's `link_resolution` says how
  many were resolved, shown (`displayed`) and kept.
- **Comparing:** saved searches live in the SERP store, so the latest desktop, mobile, signed-in and signed-out results
  for a query can be put side by side (rank per page, spread, overlap).
- **Repeated looks:** `serp` capture with `looks: 2-5` repeats each condition (every look is a fresh page, never the search cache) and reports how stable it was: AI Overview
  presence as a rate with a 95% Wilson interval (shown in 2 of 3 looks: 0.67, interval 0.21-0.94), the mean top-10
  overlap between looks, and each page's best and worst rank. One look at Google is one sample, not a fact about the
  query.
- **Importing a page captured in a signed-in browser:** `serp` with `action: "import"` saves a Google results page
  captured somewhere else: a browser already signed in to the dedicated account, or Chrome's DevTools device mode
  ("Save page as", HTML only) for a real Chrome mobile layout. Give one device, one session, `capture_method`
  (`browser_pane`, `devtools_save` or `other`) and the page as `html`, or gzipped and base64-encoded as `html_gz_b64`
  (the one call allowed to exceed the 16 KB request cap, up to 1 MB). The page goes through the same parser as the
  browser route and is saved with its device and session, labelled `import:<method>`, so `serp action=compare` puts it
  next to live captures.
  - The session is checked against the page itself: a page showing Google's "Sign in" link is refused as
    `page_signed_out`, and a page showing the account menu is refused as signed out (`page_signed_in`).
  - A signed-in import must say `account: "dedicated_test"`; the label then ends in `:dedicated_test`. No other account
    label exists.
  - `bench/import_serp.py` sends saved pages: it strips scripts, styles, SVG and inline images, gzips each page and
    reads its query from the page title (or `--query-file`). The page hash it records is of the page as sent.

## Location

Google is the one engine that takes a location. Give `location` on `search` or `serp action=capture`, or set a default
with `RESEARCH_GOOGLE_LOCATION`; a named location wins over the default.

- **No location:** `location: "none"` skips the default too (recorded as `location_source: "none"`), for a plain
  look to compare with a placed one.
- **Names:** a Google canonical place name, `City,Region,Country` (for example `Toronto,Ontario,Canada`), or
  `City, ST` for a US city, which becomes `City,State,United States`. Names are limited to 63 bytes. A name that can't
  be a place is refused as `location_not_recognised`; a well-formed name Google doesn't know is ignored by Google.
- **How it's sent:** the browser route sends Google's `uule` parameter (the name, base64-encoded with its length); the
  SERP APIs get the name as their own location setting. A United States name also sets `gl=us` when no country is given.
- **Did Google use it?** Signed-out pages report `page_shape.location_shown`: the place Google's footer says it used
  and why (`{ place, basis }`, for example `based on your ip address`), or `null` when the footer names none. A
  location that was sent but not used shows up here as the server's own area. `CAMOUFOX_UULE_PLUS` on the browser
  service chooses how the `+` in `uule` is sent: `literal` (the default) or `encoded` (`%2B`). Measured on 1 December
  2026 in a desktop browser: the same Sarasota `uule` placed the page in Sarasota when its `+` was sent raw (Google reads
  it as a space) and was ignored, leaving the page placed by IP address, when sent as `%2B`.
- **What is recorded:** Google's engine entry carries `location`, `location_source` (`request` or `default`) and
  `location_method` (`uule` or `api_setting`). The capture's own `location` tag is the one the caller named, so a
  search that only used the default is still filed with no location.
- **Other engines:** Bing, Brave, Yahoo and DuckDuckGo take no location. When a search names one, they are left out as
  `location_not_supported`; the default never leaves them out.
- **Why it matters:** without a location Google places each request from the server's address, and place-dependent
  queries move between runs. Two captures of a listing query minutes apart can share no page (see the
  [shopper example](examples/f150-sarasota/README.md#update-1-december-what-the-overnight-runs-changed)).

## Lenses, domain rules and other refinements

Free versions of the refinements paid search engines offer, applied by `search` after the engines' lists are merged:

- **Lenses:** `lens: { sites_in, sites_out, keywords_in, keywords_out, filetype }` becomes query operators for engines
  that honour them and is enforced on every result afterwards. Save one with `save_lens: "name"` and reuse it with
  `lens: "name"`.
- **Domain rules:** `rules: { block, lower, raise, pin, rewrite }`, where `rewrite` maps one host to another (for
  example a mobile host to the main one). `save_rules: true` makes them the client's default for every search with
  `engines` set.
- **Listicles:** pages whose titles read like "Top 10 ..." get the `listicle` segment; `listicles: "group"` moves them
  into their own block and `"hide"` drops them.
- **Small web:** with `RESEARCH_SMALLWEB_FILE` pointing at a list of feed or site URLs (for example the MIT-licensed
  `smallweb.txt` from github.com/kagisearch/smallweb), pages from those hosts get the `small_web` segment.
  `bash ops/fetch-smallweb.sh [SOURCE_URL] [OUT_FILE]` fetches that list (or another one), keeps one lowercase host per
  line and replaces `OUT_FILE` (default `deploy/smallweb.txt`) atomically; it refuses an empty list. Restart the gateway
  after pointing `RESEARCH_SMALLWEB_FILE` at the new file.
- **Ad/tracker-heavy sites:** `penalize_trackers: true` moves results from sites that loaded 5 or more distinct known
  ad/tracker hosts (a short built-in list: ad servers, analytics, tag managers, social pixels) to the end of the list,
  marked `penalty: "trackers"`; pinned and raised sites are exempt. The signal comes from the gateway's own reads: when
  `read`, `search_and_read`, an AI Overview audit or a tracked-page check reads a page over plain HTTP, the third-party
  hosts in its `<script>`, `<iframe>`, `<img>` and preload/prefetch links are matched against the list and the count is
  kept per domain in the SERP store (latest reading only; no client, URL or query is stored). Sites never read are not
  penalised, and scripts added at run time are not seen. `tracker_signals` in the answer says whether the store was
  available. The signals are shared by all clients on a server (no client, URL or query is kept); `RESEARCH_TRACKER_SIGNALS=false` turns recording off.
- **Archive links:** `archive: true` adds a Wayback Machine link to each result (a link; the copy may not exist).
- **Marginalia:** `RESEARCH_MARGINALIA_ENABLED=true` adds the Marginalia Search index as an engine (the shared
  `public` key is rate-limited; set `RESEARCH_MARGINALIA_KEY` for your own). Its data is CC-BY-NC-SA 4.0 unless agreed
  otherwise, which is why it is off by default.

Keyword lists for tracked sets come in through `track` with `action: "keywords"`: plain text, CSV or TSV, including
Ahrefs and Semrush exports. Metrics the file has are kept (volume, difficulty, CPC, parent topic, traffic potential,
intent); missing ones stay empty, and the queries to run are deduplicated. A row that repeats an earlier one exactly
(same keyword once case and spacing are evened out, same metrics) is dropped and counted in `duplicates_dropped`. A
table with a header but no keyword column (a page report or backlinks export, say) is refused as `unrecognized_file`,
with its header in the answer, instead of being read as a list of keywords; the keyword column can be named
`keyword`, `query`, `top queries`, `search term` or `grounding query`.

From the server, YaCy (your own index) ranks loosely, so its results are kept only when their title, snippet or link
holds at least half of the query's content words; the number dropped is reported as `off_topic_dropped:N` on YaCy's
engine entry. A result with too little text to judge (no snippet and a title under three words) needs one whole
word of the query in its title or link, short names like "Go" included.

An open engine sometimes answers one word of a query instead of the query. Each result is judged on its own: it fits when
it holds two of the content words (one, when the query has only two). When an engine returns three or more results and
most of them miss, the ones that miss are left out and counted the same way, as `off_topic_dropped:N` on the `searxng` entry (or on the engine's own entry when
it was named). If nothing is left, the entry's status is `answered_another_query` and its state `failed`. When at least
half of an engine's results fit, all of them stay, because a miss is then usually the same thing in other words. Words excluded with
`-` don't count, accents and small spelling mistakes don't matter, and one-word queries and languages written without
spaces are not judged. It can still leave out good results written in another language than the query. This covers the engine registry (the public
site, `serp`, and `search` with engines, a device, a lens or rules), not the default `search` route.

When that leaves fewer than three results on the `searxng` entry, the engines in `RESEARCH_ENGINES` that gave no answer to
this search are asked one at a time until one has a result that fits. An engine paused after an unreadable page or a
timeout on another search can be asked too, with a growing wait between retries (5 seconds to 5 minutes); one that refused
the server (rate limit, CAPTCHA, access denied) waits out its pause. Google, the browser service and paid APIs are never
used for this, and an engine named on its own is not replaced by another. In the first answer, an engine with one or
two results is judged only when other engines have three or more that fit.

## Open engines, tested from the server

The open engines run through SearXNG. Tested on 30 November 2026 from the live server (a datacenter address), two
queries each:

| Engine | Result | In SerpVet |
|---|---|---|
| Bing | answers (7 results a query) | on |
| Brave | answers at low volume; "too many requests" after about 30 searches in 25 minutes. On 3–4 December 2026 it refused the server for every query (0 of 3, `cooldown`) | on; Brave's paid Search API (`brave_api`, below) is the route that doesn't depend on the server's address |
| Yahoo | answers (7 results a query); draws largely on Bing's index | on since 0.9.0, last in every routing list, and not counted as independent agreement with Bing |
| DuckDuckGo, Google | CAPTCHA / access denied through SearXNG | off in SearXNG; they run through the browser route |
| DuckDuckGo (browser route) | answers the server with a bot challenge (reason `challenge`, checked live on 0.10.1); an ordinary browser gets results | not worked around; left out of the scheduled engine check |
| Qwant | "access denied" | off |
| Startpage, Marginalia, Presearch | not available in the pinned SearXNG release | off |
| Mwmbl | answers | left out: its licence (CC BY-NC-SA) has no commercial path |

Each open engine that is on can be asked alone: `search` with `engines: ["bing"]` (or `brave`, `yahoo`) sends one
SearXNG request to that engine, with no routing or expansion. `engines: "free"` and `"all"` ask SearXNG once for all
of them. `google` and `duckduckgo` name the browser routes. A named engine that fails says why in its `engines`
entry: `reason` (`upstream_rate_limited`, `upstream_captcha`, `cooldown`, ...) and, when it will be tried again,
`retry_at`.

`bench/ops_jobs.py` `JOB=engines` repeats this check (one search per engine) and can alert a webhook when an engine
fails; the project's own deployment runs it on a schedule in Komodo. When an engine answered another query, the alert also
says whether a normal search still fills up from other engines. The run also reports which citation scorer answered for one
saved, guarded citation (`citation_scorer`); a source that is gone reads as "not measured".

## Your own index: YaCy

[YaCy](https://yacy.net) is a search engine you run yourself, with its own crawler and its own index. It is not a
front end for Google or Bing, so its results are an independent source: a page it finds counts as one more index that
agrees, not as a copy of another engine's ranking.

It is optional and off by default. To add it:

1. Run a YaCy instance on a private network and keep it private (Robinson mode, index sharing off).
2. In `deploy/searxng/settings.yml`, set the `yacy` engine's `base_url` to that instance and `disabled: false`.
3. Add `yacy` to `RESEARCH_ENGINES` in `deploy/.env`, then restart SearXNG and the gateway.

`search_mode: local` asks only your index. Its results depend on what it has crawled: seed it with sites you care
about, for example a list of small independent sites, and expect few results until the index fills.

**On the Komodo stacks** everything is set in the stacks' Environment, nothing in the files:
1. `serpvet-ops`: `YACY_URL` (your instance's private address), `YACY_PASSWORD` set to the Komodo secret variable that
   holds the YaCy admin password, `SEEDS` (start URLs, `;;;`-separated) and `QUERY`. Run `JOB=yacy`: it checks the
   instance answers (anonymous 401, admin login 200), starts a same-domain crawl per seed, waits until
   YaCy has finished indexing (at most `YACY_WAIT` seconds, default 900), reports the index size and then runs the query.
   Finished means 20 quiet seconds, or 10 more than the crawl delay a start URL's `robots.txt` asks for; `YACY_WAIT` has
   to be longer than that. If YaCy is still indexing by then, the query is not run and the job fails, saying so. The password is never printed.
2. `serpvet`: the same `YACY_URL` and `YACY_PASSWORD`. The gateway then asks YaCy itself as the free engine `yacy`
   (`RESEARCH_YACY_URL`, `RESEARCH_YACY_USER`, `RESEARCH_YACY_PASSWORD`): `yacysearch.json` on the local index only,
   answering YaCy's HTTP Digest login, with an 8-second timeout. A rejected login turns the engine off until restart
   (`auth_failed`); the password is never logged or returned. Keep `YACY_DISABLED=true`: SearXNG's HTTP client can't
   do Digest login, so routing YaCy through SearXNG fails (`upstream_unavailable`) when YaCy requires a login.

**The local planner** works the same way: set `RESEARCH_PLANNER_URL` in the `serpvet` stack Environment to the model's
OpenAI-compatible address (for example `http://<private-ip>:8080/v1`). Without it the gateway tries `http://llm:8080/v1`,
which exists only in `deploy/compose.yaml`, and plans with the fallback model.

## Kagi (optional, paid)

With `RESEARCH_KAGI_API_KEY_FILE` (preferred) or `RESEARCH_KAGI_API_KEY` set, Kagi's Search API (v1, `POST
https://kagi.com/api/v1/search`) is added as a paid engine named `kagi`. It runs only when `engines` is `"all"` or
names `kagi`; `engines: "free"` (the default) never asks it. Without a key it is not registered at all.

- **Cap:** `RESEARCH_KAGI_DAILY_LIMIT` (default 100, 0 to 10000) is persisted across restarts. Over the cap the
  engine reports `daily_limit`.
- **Errors:** a rejected key (401/403) reports `auth_failed` and stops further Kagi calls until the gateway restarts;
  429 reports `rate_limited` (Kagi uses it for both rate and usage limits).
- **Storage:** Kagi's terms on keeping API results are unconfirmed, so only each result's URL, title and rank are
  kept; snippets, dates and Kagi's extra blocks (related questions, direct answers, news and so on) are dropped.
- `research_status` shows `kagi: { enabled, used_today, daily_limit }`; the key never appears in any response.

## Brave Search API (optional, paid)

From the server's datacenter address, Brave's results page often refuses SearXNG's `brave` engine (`cooldown`).
Brave's Search API is the route Brave offers for programs. With `RESEARCH_BRAVE_API_KEY_FILE` (preferred) or
`RESEARCH_BRAVE_API_KEY` set, it is added as a paid engine named `brave_api` (`GET
https://api.search.brave.com/res/v1/web/search`, key sent in the `X-Subscription-Token` header). Without a key it is
not registered at all.

- **When it runs:** only when `engines` is `"all"` or names `brave_api`. `engines: "free"` (the default) never asks
  it, and the public site's visitors (open-only clients) can't name it.
- **Display-only:** Brave's terms let you show API results and pass them to a model when answering, but keeping
  them needs a plan with storage rights. So results are shown in the answer and never saved: a search that is saved
  (`serp` capture, tracked GEO sets) leaves `brave_api` out with the reason `display_only`.
- **Caps:** `RESEARCH_BRAVE_API_MONTHLY_LIMIT` (default 900, under the roughly 1,000 calls Brave's $5 monthly credit
  buys) and `RESEARCH_BRAVE_API_DAILY_LIMIT` (default 40), both persisted across restarts. Over a cap the engine
  reports `monthly_limit` or `daily_limit`. Each call is counted before it is sent.
- **Errors:** a rejected key (401/403) reports `auth_failed` and stops further calls until the gateway restarts; 402,
  or 429 with a usage or quota code, reports `quota_exhausted` and stops calls for the rest of the month; another 429
  reports `rate_limited`.
- Brave's extra blocks (news, FAQ, discussions and so on) are reported as counts per block (`blocks`), not kept.
- `research_status` shows `brave_api: { enabled, used_today, daily_limit, used_this_month, monthly_limit,
  display_only }`; the key never appears in any response.
- **Komodo:** set the secret as `BRAVE_API_KEY` in the `serpvet` stack Environment; the stack passes it to the gateway.

## Sharing: per-client and per-user limits

**Gateway (API and MCP clients).** Every client in `clients.json` has its own token and tool list, and can have daily limits:

```bash
node gateway/bin/clients.mjs add alice --preset search --per-day 300 --tool-limit google_search=40
node gateway/bin/clients.mjs add demo  --preset search --per-day 50 --per-minute 10     # a small public demo client
node gateway/bin/clients.mjs list
node gateway/bin/clients.mjs revoke alice
```

- **Presets:** `search`, `research`, `public` and `all` (`public` is `search` and `status` only, for a public site's visitor client; see below). The token is printed once, and only its hash is stored. Restart the gateway after a change.
- **Over the limit:** a client gets HTTP 429 with `Retry-After` and a body naming the limit and when it resets (midnight UTC). `GET /v1/usage` returns the client's own usage.
- **Defaults:** `RESEARCH_DEFAULT_DAILY_LIMIT` applies to clients without their own `per_day`, including OAuth users.

**Open-only clients (a public site's visitors).** List a client id in `RESEARCH_OPEN_ONLY_CLIENTS` (comma-separated)
and the gateway lets it search the open engines and YaCy, and nothing else, on every route, whatever tools it was
granted:

- **Allowed:** `search` with `sources: "open"`, or with `engines` naming open engines only (`searxng`, `yacy`, or a
  configured engine such as `brave`); `research_search` (SearXNG only: no browser engines and no fallback to Google);
  `status`.
- **Refused with `open_engines_only`:** anything that reaches Google (`sources` `google` or `both`, `engines` `free` or
  `all`, a signed-in session, the browser engines, `serp`, `serp_features`, `compare_search`, `google_search`), anything
  that spends money (answer engines by any route, `grounded_answer`, research jobs and model calls, Kagi), and heavier
  work (page reads, crawls, tracked sets). Nothing is sent to an engine.
- Use it with the `public` preset: `node gateway/bin/clients.mjs add public-site --preset public --per-day 5000 --per-minute 60`,
  then add `public-site` to `RESEARCH_OPEN_ONLY_CLIENTS`. Set `RESEARCH_ANSWER_CLIENTS` to your own client ids too, so
  no other client can spend.

**Web app.** The app counts searches and research jobs per user per day:

| Setting | Meaning |
|---|---|
| `APP_USER_HEADER` | Header your proxy sets to the signed-in user, for example nginx `proxy_set_header X-Remote-User $remote_user;` |
| `APP_PUBLIC=true` | Count anonymous visitors per IP address; with `APP_TRUST_PROXY=true` the IP comes from `X-Real-IP` |
| `APP_DAILY_SEARCHES` / `APP_DAILY_JOBS` | Daily limits per user (defaults 500 and 30) |
| `APP_MODE=public` | Run the app as the public search page instead (open engines and YaCy only, per-visitor limits): see [DEPLOY.md](DEPLOY.md#public-site-app_modepublic) |

The app's gateway client needs `research_search`, `google_search` and `compare_search` granted for the search page:

```bash
node gateway/bin/clients.mjs limits web-app --tool-limit google_search=200
```

You add the grants by editing the client's `tools`, or by recreating it with `--preset research`.

## Answer engines: Google AI Mode, ChatGPT, Perplexity, Gemini
`serp` with `action: "answers"` asks the query of the answer engines in `answer_engines` (default `chatgpt`,
`perplexity`, `gemini`; add `google_ai_mode`) and returns each answer with its citations. Every cited page (up to 6 per
answer) is then read live with the same reader as `read` and checked: is the sentence the citation is attached to on
the page (exact, word overlap, NLI when configured), and is the engine's own excerpt there (the verify path's quote
check)? Verdicts: `supported`, `partial`, `unsupported`, `no_claim`, `page_gone`, `blocked`, `unreachable`. Answers,
citations and checks are saved per client in the SERP store.

- **Google AI Mode** runs through the server's browser (`/serp` with `mode: "ai_mode"` on the Camoufox service) under
  the first device and session and the `location`, inside the hourly Google cap. An AI Mode page captured in a browser
  (for example signed in with the dedicated test account in the Claude app's browser pane) is imported with
  `action: "import"`, `surface: "ai_mode"`; signed-in imports need `account: "dedicated_test"`. The AI Mode threads list
  (the account's earlier conversations) is removed before anything is read and is never stored.
- **ChatGPT, Perplexity, Gemini** go through OpenRouter with `OPENROUTER_API_KEY` (the key the stack already has).
  Models: `RESEARCH_ANSWER_MODEL_CHATGPT` (default `openai/gpt-5-mini`, OpenAI web search),
  `RESEARCH_ANSWER_MODEL_PERPLEXITY` (`perplexity/sonar`), `RESEARCH_ANSWER_MODEL_GEMINI` (`google/gemini-3.5-flash`,
  Exa web search). Gemini never uses Google Search grounding here, for the reason in the next section.
- **Spend cap:** $2 per UTC day in code (`RESEARCH_ANSWER_ENGINES_DAILY_USD` may lower it), 60 calls per day
  (`RESEARCH_ANSWER_ENGINES_DAILY_CALLS`), answers capped at 1,500 tokens (reasoning models are asked for low, hidden reasoning, so the cap is left for the answer). `RESEARCH_ANSWER_ENGINES_ENABLED=false` turns the
  OpenRouter engines off. `status` shows the day's spend.
- **Who may ask:** asking spends OpenRouter money and Google calls, so `RESEARCH_ANSWER_CLIENTS` can name the client ids
  that may (comma-separated; `none` = nobody). Unset, any client granted `serp` or `geo_track_run` may; the sign-up
  presets have neither. A client off the list gets `answer_engines_not_allowed` and no call is made.

## Google-grounded answers

SerpVet can show a **Google-grounded answer** next to its own verified report: the same question sent to
Gemini with **Grounding with Google Search**, displayed exactly as Google returns it.

### What you get
- In the web app, **Ask Google (grounded)** shows Gemini's answer, its sources (direct links), and Google's
  **Search Suggestions**, in a panel separate from the SerpVet report.
- `grounded_answer` over `/v1/call` returns the raw pieces: `answer`, `sources` (title + link as returned),
  `supports` (which sentence came from which source), `web_search_queries`, `search_suggestions_html`,
  `queries_used`, and the daily budget.
- `research_status.google_grounded` reports whether it is on, the model, and queries used today.

### Why the two are kept separate
The two do different jobs. Google grounding is fast and broad. SerpVet reads sources itself, saves a hashed
copy and only keeps claims it can match to an exact quote. The Gemini API terms for grounding also limit what an app may
do with grounded results, and SerpVet follows them:

| The terms require | How SerpVet complies |
|---|---|
| Show grounded results, with their Search Suggestions, to the end user who asked, in an app you own and operate | Only the web app (or another client you grant) gets the tool. The app shows the answer and the suggestions together |
| Do not modify grounded results or mix other content into them | The answer is shown verbatim in its own panel. The verified report stays in a different section |
| No interstitials or click tracking on links | Sources link directly (`rel="noopener noreferrer"`), with no redirects added by SerpVet |
| Do not cache, analyze, train on or learn from grounded results; store text only for the listed purposes | Nothing is stored. Search Suggestions are held in memory only until the asker's browser loads them once (max 10 minutes) |
| Do not use grounding to extract or collect links, for example to crawl or build an index | Grounded links are never read, archived, re-checked, ranked or fed into research jobs |
| — | The tool is **not exposed over MCP**, so an AI client cannot rewrite the grounded answer |

Read the current terms before turning it on: <https://ai.google.dev/gemini-api/terms>. If the terms change, this
page and `gateway/src/gemini-grounding.mjs` are the two places to update.

### Setup
| Variable | Default | Meaning |
|---|---|---|
| `GEMINI_API_KEY` | (unset = off) | Gemini API key. Sent only in the `x-goog-api-key` header |
| `GEMINI_GROUNDING_MODEL` | `gemini-3.5-flash` | Any Gemini model that supports Grounding with Google Search |
| `RESEARCH_GROUNDING_DAILY_QUERY_CAP` | `500` (`20` in the Komodo stack) | Billed Google searches per UTC day; requests stop with `grounding_budget_exhausted` once reached |
| `RESEARCH_GROUNDING_MAX_QUERIES_PER_REQUEST` | `10` | Above this, the answer is flagged `queries_over_per_request_limit` |
| `RESEARCH_GROUNDING_TIMEOUT_MS` | `60000` | Request timeout |
| `RESEARCH_GROUNDING_ENABLED` | `true` | Set `false` to switch it off while keeping the key |

Grant `grounded_answer` to the web app's client in `clients.json`. It is deliberately not part of any OAuth scope.
In the web app each grounded answer also counts against the per-user daily search limit (`APP_DAILY_SEARCHES`).

### Cost
With Gemini 3 models, Google bills each search query the model decides to run, and one question can trigger several.
`queries_used` is counted per answer (distinct non-empty queries) and capped per day. Check the Gemini API pricing page
for current rates.

## When the open engines come back weak

Open engines can fail or answer off topic, most often from a datacenter address (rate limits, CAPTCHAs, or results
that match one word of the query). For automatic searches, research jobs included, the gateway checks what came back:
if the search failed, or fewer than three results share a word with the query in their title or address, it asks the
fallback browser engines (`RESEARCH_BROWSER_FALLBACK_ENGINES`, default `google`).

- Google's results lead the merged list, and the open engines' off-topic results are left out. The answer says so:
  `routing.browser.fallback` gives the reason, how many on-topic results there were before, and how many were left out.
- The free Google route allows about one search every 20 seconds. A rate-limited fallback is waited for once (up to
  `RESEARCH_BROWSER_FALLBACK_WAIT_S`, default 25); if it still has nothing, the open results are returned unchanged.
- A search that names its engines is never widened, and the daily Google limit still applies.

## Primary sources in research jobs

Search engines rank guides, listings and news above the pages that publish the facts. Research jobs add up to four
searches, each visible as a `primary_site_search` event:

- **Official site for the topic.** A question about vehicle recalls also searches `site:nhtsa.gov`, fuel economy
  `site:fueleconomy.gov`, a drug or device recall, approval or label `site:fda.gov`. The planner's own query for that
  topic is reused when there is one.
- **The named organisation's own site.** When the first round finds only the home or navigation pages of an
  organisation named in the question (`corporate.ford.com` for an F-150 question), its site is searched once for the
  specific page (`site:ford.com …`). Not done when a matching page from that site was already found.

- **Official data from the publisher's API.** A vehicle-recall question that names a make, a model and model years
  (at most three) reads NHTSA's public recalls API once per year, ahead of everything else. NHTSA's recall web pages
  need JavaScript to show the list. The reader turns the JSON into one short block per recall, newest first, in
  NHTSA's words: campaign number, report date, component and the summary's opening sentence. A 2021 F-150 has 29
  recalls; all 29 fit in one page budget, where the raw JSON fitted 3. The text is derived the same way on every
  read, so a live re-check finds the same quote, and the WARC capture keeps the raw JSON.
- **Listings for another city.** When the question names a city ("in Sarasota, Florida"), pages whose address names a
  different city and state (`…/hudson-fl`, `Used-Cars-in-Machesney-Park-IL`) are not read, and are recorded as
  `skipped_other_place`. State codes that are also common words in addresses (IN, OR, ME, OK and others) are not used.
  Google's own location setting (`uule`) was tested and ignored for a signed-in account, whose location came from its
  activity, so research does not rely on it.

All of these are off with `RESEARCH_SOURCE_PREFERENCE=off`; the extra searches and direct reads don't run when the job
limits itself to `allow_domains`.

