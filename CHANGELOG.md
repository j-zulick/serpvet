# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.9] - 2027-01-02

A newer SearXNG, and no more result links that lead nowhere.

### Changed

- `node-html-parser` 9.1.0 in the gateway (was 9.0.22), also for `node-html-markdown`. Ordinary pages read the same; some
  untidy tables keep their layout, and images and line breaks in mixed-case tags are no longer lost.
- `JOB=yacy` says so when `YACY_WAIT` is too short for the 20 quiet seconds the job needs.
- The stack file pins SearXNG 2026.12.29 (was 2026.11.23). It sends engines a slightly different language header, so the
  order of results can shift a little.

### Fixed

- **One Yahoo result without a text no longer fails the whole Yahoo search.** The fix comes with the newer SearXNG; such a
  result now arrives with an empty text.
- Search results with an address that is not a public page, such as `http://go/v1/...`, are dropped for every engine. DuckDuckGo's
  browser route, the Brave API, Kagi, Marginalia and the paid Google APIs could still show one. Your own YaCy index,
  when the gateway asks it directly, keeps its intranet pages.

## [1.1.8] - 2027-01-01

A refused Google search says when Google is asked again, and two of the scheduled checks measure what they are meant to.

### Changed

- **The weekly drift check no longer depends on Google.** `JOB=drift` now compares each question's top 10 on Yahoo with the
  week before (after a missed week, the newest earlier run up to 35 days old), all questions every week. Google often answered with a CAPTCHA, and then nothing was measured. The check no
  longer watches Google's rankings or its AI Overview; `DRIFT_ENGINE=google` brings that back as it was. The first run on a
  new engine only records its pages. A shorter list of the same pages is not a change, and an answer with fewer than 5
  pages or with off-topic results dropped is `not_measured`. If more than half of the compared questions changed, the alert
  says that it may be noise.
- The stack file pins the PageVet page guard at 1.1.6 (was 1.1.3). Pages get the same findings.
- `@modelcontextprotocol/node` 2.1.3 in the gateway (was 2.1.2).

### Fixed

- **`JOB=yacy` searches only after YaCy has finished indexing.** It asked the index right after starting the crawl and
  found nothing, although the pages were there seconds later. It now waits until no page is queued and the index has
  stopped growing, at most `YACY_WAIT` seconds (default 900). If YaCy is still indexing by then, the search is not run and the
  job fails, saying so. The job also reports the number of pages in the index again; it had read a page that YaCy answers without numbers.
- **A search Google has just refused says why, and when Google is asked again.** The `google` entry of such
  a `search` answer now has `reason` and, when it is known, `retry_at`. Until now a search that didn't name its engines, which is the default,
  had neither. One that named Google gave the time only for the searches skipped during a pause, not for the refusal that
  started it. `google_search`, `duckduckgo_search` and AI Mode answers to a refused search now have `retry_after_s`.

## [1.1.7] - 2026-12-26

The images carry fewer programs. What SerpVet does is unchanged.

### Security

- **The images no longer carry npm, corepack, yarn or pip.** The first three are gone from the gateway and app images, and
  pip, with the copy Python keeps in `ensurepip`, from the browser service and scorer images. The base images' npm and pip
  have published advisories; npm's include some rated high. SerpVet doesn't call them while it runs. CI now checks that
  they are gone.

## [1.1.6] - 2026-12-26

Google is asked less often after it refuses, and the scorer image gets newer install tools.

### Changed

- **Google is left alone longer when it keeps refusing.** Each CAPTCHA or challenge in a row doubles the pause: 1 hour, then
  2, 4, 8, 16 and at most 20. A results page ends the row. The pause and the row survive a redeploy. The first pause is
  `RESEARCH_GOOGLE_DIRECT_COOLDOWN_MS`; one set above 20 hours stays as set. `research_status` shows `blocks_in_a_row` and
  `cooldown_until`. While Google is paused, automatic searches use the other engines.
- **`search` says why Google was not asked.** When Google is paused or out of budget, the engine's entry now has a
  `reason` such as `engine_cooldown` and, when it is known, `retry_at`. The daily engine check shows both.
- **The weekly drift check says which questions it could not measure.** A question Google didn't answer is `not_measured`,
  with the reason, and is never counted as changed. That now includes an empty answer and a capture missing from the
  history, where two older captures used to be compared. Each one fails the run, and the alert gives its reason.
- **The weekly drift check takes a long list in turns.** It asks at most 4 questions a week (`DRIFT_PER_RUN`; 0 asks all),
  because the gateway allows 6 Google searches an hour. Eight questions are each measured every two weeks. The output
  lists the ones waiting for their week.
- **The daily engine check says more when an engine answers another query.** `JOB=engines` still reports the engine as
  failing. It now makes one more search over the open engines and adds whether a normal search still fills up, and through
  which engines.
- **The daily engine check reports which citation scorer answers.** It re-checks one citation saved by an earlier run and
  gives the scorer's `method`, verdict and status. It starts no research job, and a saved source that is gone reads as
  "not measured".
- **The Komodo stack keeps Byparr off unless its Environment turns it on.** A `RESEARCH_BYPARR_ENABLED` line in
  `provider.env` no longer counts there. With it off, a page or Google search stopped by a challenge is reported as
  blocked and Byparr no longer tries to clear it. To keep Byparr on, set `RESEARCH_BYPARR_ENABLED=true` in the stack Environment.

### Security

- **The scorer image has a current setuptools (84.2.1).** The old one, and the copies of wheel and jaraco.context inside it,
  each had a published high advisory. The scorer doesn't appear to use them while it runs. CI now checks the built image.

## [1.1.5] - 2026-12-25

Follows up on the limit noted in 1.1.4.

### Fixed

- **A partly read PDF keeps its text unless another reader has more.** When SerpVet read only part of a PDF and got under
  400 characters, any answer from Firecrawl or Camoufox replaced it, even a bare link. The answer now needs more letters
  and digits than the text SerpVet read. Pictures, web addresses and links that only name a file don't count.
- The step that gets past a site's check page no longer replaces words already read from an image or PDF.

An answer that is longer but worse, such as the frame of a PDF viewer, still wins, and one that is better but shorter now
loses.

## [1.1.4] - 2026-12-25

One fix to page reading.

### Fixed

- **Short text read from an image or a PDF is kept.** Any read under 400 characters counted as too thin and was replaced
  by the next reader's answer. For an image, that answer is only a link to the picture. Text found in an image is now
  kept, and so is a short PDF when every page gave words.
- An image or PDF is no longer taken for a block page because of words in it, such as "access denied".

A PDF that was only partly read and gave under 400 characters still goes to the next reader, and its answer still
replaces that text, even when it is shorter.

## [1.1.3] - 2026-12-24

A security update of two Python packages. The services' own code does not change.

### Security

- **The browser service runs aiohttp 3.14.5** (was 3.11.18). The OSV advisory database lists 50 flaws for the old
  version (100 entries, two for each) and none for the new one.
- **The citation scorer runs transformers 5.25.0** (was 5.22.2), which closes
  [GHSA-p9cj-vqc4-6qf6](https://github.com/advisories/GHSA-p9cj-vqc4-6qf6), rated high. That advisory is about the
  `transformers serve` command, which the scorer does not use.

### Changed

- **The citation scorer reads special characters better.** The new transformers version applies the model's own text
  normalization, so `½`, `ﬁ` and full-width letters are read as `1/2`, `fi` and plain letters. Support scores for text with
  such characters can change; the scores of 27 plain-text test claims did not.
- CI builds the citation scorer on every pull request and checks three claims with its real model.

## [1.1.2] - 2026-12-23

Fixes and a dependency security update. 1.1.2-rc.2 was deployed to https://serpvet.com and measured against eight written
criteria ([evidence](docs/release-evidence/1.1.2.md)). All eight were met. None of the nine test searches came back empty,
against five of nine on 1.1.1. Two of those five show the fix; the other three were filled because Bing answered them
properly this time. The changes are those of the two release candidates below.

### Changed

- The page guard in the Komodo stack runs PageVet 1.1.3.

### Fixed

- When the off-topic filter leaves almost nothing, another open engine is now asked, so far fewer searches come back empty.
- A timeout or an unreadable page no longer counts as an engine refusing the server.
- When most of an engine's results miss the query, the ones that fit are kept and the rest are left out.
- A YaCy page with only a short title must match the search.
- The browser service no longer takes ordinary words for a bot check.

### Security

- The page reader no longer installs the old `domutils` and `css-what` versions named in published advisories. Links whose
  address holds a bare `&` followed by an entity name, such as `&region`, are now kept intact.

## [1.1.2-rc.2] - 2026-12-23

Second release candidate for 1.1.2: 1.1.2-rc.1 plus the two changes below. The criteria in
[docs/release-evidence/1.1.2.md](docs/release-evidence/1.1.2.md) are measured on this one.

### Changed

- **The page guard in the Komodo stack runs PageVet 1.1.3** (was 1.1.2; `required` and policy `high` unchanged). An
  "example" label in front of a live instruction in visible text no longer lowers that finding from medium to low.

### Security

- **The page reader no longer installs old HTML parser packages.** `node-html-markdown` pinned `node-html-parser` 6, which
  brought in `domutils` 3.2.2 and `css-what` 6.2.2, both named in published advisories. An override gives it the
  `node-html-parser` 9.0.22 the gateway already used. Ordinary pages convert to the same
  Markdown as before, with one fix: a link with a bare `&`, such as `?cat=5&region=us`, keeps its address instead of
  turning into `?cat=5®ion=us`. The content hash of a page with such links changes once, so a tracked page can show as
  changed on its next run. Some malformed HTML also converts differently.

## [1.1.2-rc.1] - 2026-12-23

First release candidate for 1.1.2. It is measured against written criteria and a baseline from 1.1.1 in
[docs/release-evidence/1.1.2.md](docs/release-evidence/1.1.2.md).

### Fixed

- **A search no longer comes back empty while another engine could answer it.** One unreadable page from Yahoo paused it for
  a minute, and every search that Bing misread in that minute was empty. When the off-topic filter leaves fewer than three
  results, the configured open engines it has no answer from are now asked one at a time, including one that is only paused
  after a bad answer to another search. An engine that refused the server (rate limit, CAPTCHA) is still left alone, and
  Google, the browser service and paid APIs are never used for this. One or two off-topic rows from an engine also go when
  other engines have three or more that fit.
- **A timeout or an unreadable page no longer counts as a refusal.** When SearXNG reported one as "Suspended: timeout", the
  gateway paused that engine for 15 minutes instead of one.
- **One good result no longer keeps an engine's bad ones.** "trail running shoes for wide feet" showed five Bing pages
  about the word "trail" because one Bing result fitted. When most of an engine's results miss the query, those are now
  left out one by one and the fitting ones stay. When at least half fit, all stay, so a good result in other words isn't lost.
- **A YaCy page with only a short title must match the search.** A page titled just "n8n" could rank first for "best way
  to clean cast iron skillet", because a result with no snippet and a title under three words was always kept. It now
  needs one of the query's words, as a whole word, in its title or address.
- **The browser service no longer takes ordinary words for a bot check.** `challenge_text` was true when any page
  mentioned "challenge", "captcha" or "unusual activity", such as a result about off-road challenges. It now looks for the
  sentences a bot check uses, and counts the bare words only on a page with hardly any text.

## [1.1.1] - 2026-12-22

Fixes, stricter exit codes for ops jobs and a browser update. 1.1.1-rc.1 was deployed to https://serpvet.com and measured
against nine written criteria ([evidence](docs/release-evidence/1.1.1.md)). Eight were met. One, on how many results two
queries return, was not, because the engine sent fewer; the evidence explains it. The changes are those of the release candidate below.

### Changed

- An ops job that ends with a failure now fails its run.
- The browser service runs Camoufox 0.5.9 with one fixed browser build.

### Fixed

- An engine that answers a different question is left out. The page is then empty, with the reason, unless another engine
  has results.
- The public site no longer keeps an empty page for ten minutes when an engine failed.
- Saved searches no longer record an empty page when an engine failed.

## [1.1.1-rc.1] - 2026-12-22

First release candidate for 1.1.1. It is measured against written criteria and a baseline from 1.1.0 in
[docs/release-evidence/1.1.1.md](docs/release-evidence/1.1.1.md).

### Changed

- **An ops job that ends with a failure now fails its run.** Most jobs in `bench/ops_jobs.py` could report a failure, or
  have every call refused, and still exit 0, so a schedule showed them as fine. Each job now states what counts as
  success; anything else alerts and exits 1. When `drift` finds a change or `engines` a failing engine, the run exits 1
  only if the alert was not delivered. `drift` no longer compares two older captures when today's capture failed.
- **The browser service runs Camoufox 0.5.9 with Playwright 1.62.0.** This version installs one fixed browser build
  (Firefox 158); the earlier one took the newest build at image time. Mobile and tablet captures now send the user
  agent of that same Firefox version, and CI checks that they match.

### Fixed

- **An engine that answers a different question is left out.** An open engine sometimes answers one word of a query, so
  "best hiking boots for narrow feet" could show ten shop and dictionary pages for "best". When an engine returns three
  or more results and none holds two of the query's content words, they are dropped, counted in `off_topic_dropped`, and
  an engine left with nothing is reported as failed. One fitting result keeps them all, and small
  spelling mistakes in the query don't count against a result. This covers the public site,
  `serp`, and `search` when it names engines, a device or a lens; the default `search` route is unchanged.
- **The public site no longer keeps an empty page for ten minutes when an engine failed**, and says when results were
  found but didn't match the search.
- **Saved searches no longer record an empty page when an engine failed**, so a later compare doesn't read the failure as
  every page having disappeared.

## [1.1.0] - 2026-12-22

A minor release with security fixes. 1.1.0-rc.2 was deployed to https://serpvet.com and measured against seven
written criteria ([evidence](docs/release-evidence/1.1.0.md)). The changes are those of the two release candidates below.

### Added

- `/api/search` on the public site returns `off_topic_dropped` with a count per engine when off-topic YaCy results
  were filtered out.

### Changed

- Dependencies: `playwright-core` 1.66.1 (app), `node-html-parser` 9.0.22 and `@modelcontextprotocol/server` 2.6.0
  (gateway).

### Fixed

- `research` reports a failed or cancelled job as `failed` or `cancelled`, not as `ok` with no findings.
- The page guard's time limit also covers reading the answer, so a stalled guard can't hang a read.
- The GitHub release is created only after its images are published.

### Security

- **Upgrade if you run the browser service.** Before 1.1.0-rc.2, its address policy did not cover every connection
  a rendered page can open, so a hostile page could reach non-public addresses from inside the container unless a
  firewall blocked them. All of the browser's connections now go through a proxy that applies the policy.
- The gateway uses `hono` 4.13.27 and `@hono/node-server` 2.1.13, which fix seven published advisories.

## [1.1.0-rc.2] - 2026-12-22

Second release candidate for 1.1.0. It adds the changes below to 1.1.0-rc.1 and is measured against the same written
criteria, plus one for the browser service, in [docs/release-evidence/1.1.0.md](docs/release-evidence/1.1.0.md).

### Fixed

- **`research` no longer reports a failed answer as `ok`.** A job that failed (for example when no source could be
  read) or was cancelled answered `status: "ok"` with no findings, which reads as "nothing was found". The answer now
  says `failed` or `cancelled` with the `stop_reason`. A report that can't be fetched keeps its error (for example
  `report_tampered`), and one without a findings list answers `invalid_report`. A finished job that found nothing is
  still `ok`.

### Security

- The gateway's MCP HTTP layer uses `hono` 4.13.27 and `@hono/node-server` 2.1.13 (were 4.13.13 and 1.19.17), which fixes
  seven published advisories in those two packages. Lockfile only; no change to tools or responses.
- **The browser service applies the address policy to every connection.** The browser now reaches the network only
  through a proxy inside its container. The proxy resolves each target once, refuses non-public addresses and connects
  to the address it checked. CI tests this through the real browser.

## [1.1.0-rc.1] - 2026-12-22

Release candidate for 1.1.0, deployed and measured live against the written criteria in
[docs/release-evidence/1.1.0.md](docs/release-evidence/1.1.0.md) before 1.1.0 ships. A minor version, not a patch:
`off_topic_dropped` is a new field in the public search JSON. (This candidate was first merged as 1.0.1-rc.1 in #147;
that version was never tagged.)

### Added

- The public site's `/api/search` now returns `off_topic_dropped: { "<engine>": <count> }` when YaCy filters out off-topic results and omits it otherwise. `engines` is unchanged.

### Fixed

- **The page guard's time limit is reliable.** It used `AbortSignal.timeout()`, whose timer doesn't keep Node running,
  so a process with nothing else pending could exit while waiting (on Node 22 this cancelled 14 tests in
  `gateway/test/pagevet-guard.test.mjs`). The limit now also covers reading the response body, so a guard that sends
  headers and then stalls answers `guard_timeout` instead of waiting. Two new tests cover both cases and fail on 1.0.0.
- **Release notes wait for the images.** In `release.yml` the job that creates the GitHub Release now needs the image
  job, so a release never points at images that are still building.

### Changed

- Dependencies: `playwright-core` 1.66.1 (app), `node-html-parser` 9.0.22 and `@modelcontextprotocol/server` 2.6.0
  (gateway).

## [1.0.0] - 2026-12-18

The first stable release. 1.0.0-rc.1 was deployed to https://serpvet.com and met all six written criteria live
([evidence](docs/release-evidence/1.0.0.md)): health and version, the public and signed-in sites, the deployed stack
images, on-topic public search results, anonymous image downloads, and a clean release check. The features are those
of 0.33.0.

### Changed

- **The page guard in the Komodo stack runs PageVet 1.1.2** (was 1.0.5; `required` and policy `high` unchanged).
  PageVet 1.1.x made no pattern or `/guard` changes, so guard decisions are the same.

## [1.0.0-rc.1] - 2026-12-18

Release candidate for 1.0.0, deployed and measured live against the written criteria in
[docs/release-evidence/1.0.0.md](docs/release-evidence/1.0.0.md) before 1.0.0 ships.

### Changed

- **The page guard in the Komodo stack runs PageVet 1.1.2** (was 1.0.5; `required` and policy `high` unchanged).
  PageVet 1.1.x made no pattern or `/guard` changes, so guard decisions are the same.

## [0.33.0] - 2026-12-17

Brave's Search API as an optional engine (off until a key is set), YaCy's off-topic results dropped, keyword-import fixes
and dependency updates. Measured first as 0.33.0-rc.1 on https://serpvet.com ([evidence](docs/release-evidence/0.33.0.md)).

### Added

- **Brave's Search API as an optional engine, `brave_api`** (paid, off until a key is set). From the server's address
  Brave's results page refused SearXNG's `brave` engine on 3–4 December (0 of 3); the API doesn't depend on the
  address. It runs only when named or with `engines: "all"`, never for the public site's visitors, and it is
  display-only: Brave's terms allow showing results but not keeping them without a storage plan, so a search that is
  saved (`serp` capture, tracked sets) leaves it out with the reason `display_only`. Caps per UTC month (default 900)
  and day (default 40), persisted; a used-up credit stops calls for the month. `research_status` shows `brave_api`.
  The Komodo stack passes `BRAVE_API_KEY` from its Environment.

### Changed

- **YaCy results off the query's topic are dropped:** a YaCy result is kept only when its title, snippet or link holds
  at least half of the query's content words; YaCy's engine entry reports `off_topic_dropped:N`. On serpvet.com a
  shoe query had returned Python documentation in YaCy's column.
- **Keyword import refuses tables with no keyword column** (`unrecognized_file`, with the header) instead of reading
  a page report as keywords, accepts Search Console's `Top queries` column, and drops exact repeat rows
  (`duplicates_dropped`).
- The default crawlee-server image in `deploy/compose.yaml` is 2.4.0, the version that is live (the docs require 2.3 or later).

### Security

- Dependency updates: `@modelcontextprotocol/server` 2.5.0 and `node-html-parser` 9.0.17 in the gateway,
  `playwright-core` 1.66.0 in the app.

## [0.32.0] - 2026-12-13

### Added

- Optional Jev passage checking for unsure claim-support results. Jev is off by default and its daily cap defaults to zero. Research status reports the second-check outcomes. An empty uncertainty range preserves the NLI scorer's existing behavior.

### Changed

- The public search page's JSON download now records the response status, each engine's state and whether the answer came from the cache, plus a `capture` block that says what the page does not know: the rank is the fused display rank over the open web, and location, upstream session and organic depth are `null` (unknown). Result rows and the CSV download are unchanged. A missing or non-boolean value stays `null` rather than guessed.

- Pin the page guard to PageVet 1.0.5.

### Fixed

- Keep a contradicted citation verdict in the ranking and denominator instead of falling back to word overlap.
- Use Firecrawl's v2 scrape and map endpoints.

## [0.32.0-rc.2] - 2026-12-11

Second pre-release of 0.32.0: rc.1 plus the Firecrawl fix below.

### Fixed

- Firecrawl reading (`read_page` fallback) and `map_site` work again. Firecrawl removed its `/v1` endpoints (they answer `ENDPOINT_REMOVED`; seen on the self-hosted server from 2026-12-10), so every Firecrawl call failed. The gateway now calls `POST /v2/scrape` and `POST /v2/map` with the same request bodies; `/v2/map` returns `{ url }` link objects, which were already accepted.

## [0.32.0-rc.1] - 2026-12-11

First pre-release of 0.32.0, for live measurement: contradicted citations no longer count as support, Jev as an optional second check on claim support (off by default), its counts in `research_status`, an adjustable unsure range, and the page guard on PageVet 1.0.5.

### Added

- **Jev as an optional second check on claim support** (billed, off by default): when the NLI scorer is unsure, TypeSafe's
  Jev on OpenRouter answers whether the passage supports or contradicts the claim. It has its own switch, a daily dollar
  cap that starts at $0, and a setting for which checks use it
  ([docs/EVIDENCE.md](docs/EVIDENCE.md#a-second-check-with-jev-optional)). Its accuracy here has not been measured.
  `research_status.support_jev.since_start` counts what it did since the gateway started: asked, answered from a saved
  result, changed or agreed with the NLI verdict, and each reason the NLI verdict was kept.
- **`RESEARCH_SUPPORT_UNSURE_RANGE`** (empty by default): which NLI results count as unsure and get the second step, read
  by the gateway from the scorer's scores. Empty keeps the scorer's own `needs_llm`.

### Changed

- **The page guard in the Komodo stack runs PageVet 1.0.5** (was 1.0.0; `required` and policy `high` unchanged).

### Fixed

- **Answer-engine citation checks drop "contradicted".** When the scorer said a claim was contradicted, the check fell
  back to word overlap, which reads "open on Saturday mornings" against "never open on Saturday mornings" as supported.
  The verdict is now kept, ranks below unsupported when a citation's best claim is picked, and is counted in the answer
  and tracking summaries (`contradicted`, and in the denominator of `citation_fidelity`).

## [0.31.0] - 2026-12-03

Search Console exports and Bing grounding queries through `track`, and the AI-cited sources ops job. Measured first as 0.31.0-rc.1 on https://serpvet.com ([evidence](docs/release-evidence/0.31.0.md)).

### Added

- **`JOB=gsc` on the ops stack:** the synthetic Search Console and Bing exports through `track`, checked against their
  known totals; it fails when any check fails. The bench client gets `track`.
- **Search Console exports through the gateway: `track action=search_console`.** The Performance report (two periods)
  split by funnel stage and by whether SerpVet saved an AI Overview for the query, as `scripts/gsc-report.mjs` did;
  and the Generative AI report (impressions in AI Overviews and AI Mode combined, by page, country, device or date),
  alone or joined by page or date with the Performance export's Web impressions and clicks (`ai_content`;
  `ai_report=discover` for the Discover tab). Nothing is stored. Synthetic sample exports in
  `docs/examples/search-console-synthetic`.
- **Bing grounding queries as tracked queries.** `track action=keywords` reads a Bing Webmaster Tools AI Performance
  export and returns its grounding queries, ordered by citations, as queries for a tracked set.
- **Quickstart: a source-monitoring app as a worked example** of another project using SerpVet (watch, compare,
  read safely, keep proof, Tavily-compatible `/search`), linked from the README.
- **`JOB=aicited` on the ops stack: the sources Google's AI Overview cites, as files.** One Google search per topic
  (`QUERIES`, `topic|query`), one JSON file per topic plus `index.json` in a mounted exports folder
  (`SERPVET_EXPORTS_DIR`, `EXPORT_NAME`, `EXPORT_OWNER`). Each file lists the cited pages and domains and the route
  used; the overview's text is kept only as a length and a SHA-256. It asks no answer engine and no grounded answer,
  stops before any Google call when a billed SERP API is configured (unless `AICITED_ALLOW_SERP_API=yes`), and
  refuses more topics than `AICITED_MAX` (default 6). The cited pages come only from a SERP API route; on the free
  browser route a file records whether an AI Overview showed, with sources `not_available_on_this_route` (measured
  Dec 3: no sources listed on that route).

## [0.30.0] - 2026-12-03

The page guard on PageVet 1.0.0, and token files a host user can collect. Measured first as 0.30.0-rc.1 on https://serpvet.com ([evidence](docs/release-evidence/0.30.0.md)).

### Changed

- **The page guard in the Komodo stack runs PageVet 1.0.0** (was 0.5.0; `required` and policy `high` unchanged). PageVet 1.0.0
  answers `removed` as a total and `removed_by_channel` per channel; the gateway reads the total.

### Added

- **An operator client's token file can belong to a host user** (`OPERATOR_CLIENT_OWNER` on the ops stack, looked
  up in the host's `/etc/passwd`): at creation, or later with `OPERATOR_CLIENT=owner` for an existing file (mode 600
  kept, token unchanged and never read or printed), so that user can collect it without sudo.

## [0.29.0] - 2026-12-03

The PageVet page guard and Google-grounded answers, live. Measured first as 0.29.0-rc.1 on https://serpvet.com ([evidence](docs/release-evidence/0.29.0.md)).

### Added

- **PageVet page guard in the Komodo stack, opt-in** (profile `pagevet`): PageVet 0.5.0 (pinned image), read-only,
  no published port, on an internal network shared only with the gateway; the gateway env passes
  `RESEARCH_PAGEVET_URL` (empty = off), `RESEARCH_PAGEVET_REQUIRED` and `RESEARCH_PAGEVET_POLICY` (default high).
  Deployments without the profile and the URL are unchanged.
- **Two ops jobs for live checks:** `JOB=guard` prints the page guard's status and the guard record of every page one
  research job read (status, findings, input; never the page text); `JOB=grounded` makes one Google-grounded answer and
  prints only its status, lengths and counts, never the answer, its sources or its Search Suggestions. The bench client
  also gets `research_status`, and `grounded_answer` only with `BENCH_PAID_TOOLS=grounded_answer` on the ops stack.
- **Sarasota example: a strict buyer decision** (`docs/examples/f150-sarasota/strict-buyer-decision.md`): no truck
  reviewed through December 2 met the brief, with the reasons per listing.

### Changed

- **With the guard on, it is required by default** (`RESEARCH_PAGEVET_REQUIRED` defaults to `true` in the stack file):
  if PageVet is down or doesn't answer, a page is not sent to a model. Research jobs leave such pages out of the
  write-up and list them as `guard_unavailable`, and page analysis refuses them with the same code, so while PageVet
  is down research holds rather than reading unchecked pages. Set it to `false` to fail open (the reader's own text
  goes through, with a guard record saying the guard was unavailable).
- The Sarasota search study's "no VINs" line covers the search study only; the 0.28.0 evidence names the operator
  client generically.

## [0.28.0] - 2026-12-03

Operator clients, spend controls and fixes. Measured first as 0.28.0-rc.1 on https://serpvet.com ([evidence](docs/release-evidence/0.28.0.md)).

### Added

- **Change an operator client's tools and limits on the server** (`OPERATOR_CLIENT=update` on the ops stack): backs up
  `clients.json`, keeps the client's token, and still refuses paid tools unless `OPERATOR_CLIENT_PAID=yes`.
  `OPERATOR_CLIENT=grant` adds tools to a client without touching its limits; `OPERATOR_CLIENT=list` prints ids,
  tools and limits only. `grounded_answer` counts as a paid tool.
- **Google-grounded answers can be turned on in the Komodo stack:** the stack passes `GEMINI_API_KEY` to the gateway
  (empty = off, as before) with a daily cap of 20 billed grounded searches (`RESEARCH_GROUNDING_DAILY_QUERY_CAP`). It also
  passes `RESEARCH_ANSWER_ENGINES_DAILY_USD`, so the answer-engine spend cap can be lowered below $2 a day.

### Fixed

- **Escaped text in job listings and cleared pages is decoded once.** `&amp;lt;` now reads as `&lt;`, not `<`
  (company job boards and the clearance reader decoded `&amp;` first, then the entity it produced).
- **The claim checker splits text in linear time.** Whitespace is collapsed before sentences and clauses are split,
  so a passage with very long runs of spaces can't slow it down.
- **Page guard answers from older PageVet versions** no longer fail every call: the gateway accepts `removed` as
  counts per channel (summed) and `max_severity: null`. The evidence guide says to use PageVet 0.5.0 or later.

## [0.27.0] - 2026-12-02

Public site, part 4. Measured first as 0.27.0-rc.1 on https://serpvet.com ([evidence](docs/release-evidence/0.27.0.md)).

### Added

- **"How this was found"** on each public-site result: a panel listing every engine that found the page and its rank
  there, the independent-index count, the merged position, the capture conditions (device, signed out, no location),
  when the results were fetched and whether this copy came from the short cache.
- **Copy link** on a results page: copies the search's address, with its options, site and view, to the clipboard; if
  the browser refuses clipboard access, the link is shown in a box, selected, to copy by hand.
- **"What is SerpVet?"** on the public home page: two lines on what the tool is, linking About and the source on
  GitHub.
- **serpvet.com in the README** (the live public search page, linked from the top and from the public-page bullet),
  and an About page that explains the independent-index count and links the README and the quickstart.
- **A client for another app, created on the server** (`make-operator-client` in the ops stack, off unless
  `OPERATOR_CLIENT=create`): backs up `clients.json`, adds the client with its tools and daily limits, and writes the
  token only to a root-only file in the secrets directory, printing its length and path, never the token. Tools that
  can reach the paid answer engines (`serp`, `track`, `geo_track_run`, `all`) are refused unless
  `OPERATOR_CLIENT_PAID=yes`. The deploy guide says what each tool can spend.
- **Deploy guide: the daily public-site check.** What the scheduled `JOB=site` checks, what its alert says when
  something fails, how to test the alert with a missing path, and when to schedule it.
- **Download a results page** from the public site as CSV or JSON. The file is made in the browser from the page on
  screen, so it costs no search. CSV cells that start with `=`, `+`, `-` or `@` get a leading `'` so a spreadsheet
  doesn't run them as formulas.
- **Engines side by side** on the public site: a toggle that shows each engine's own list in its own rank order, with
  results that more than one engine found marked and the other engines named. The view is kept in the address
  (`view=engines`).
- **Saved copy** on each public-site result: a plain link to the Internet Archive's copy of the page. SerpVet makes no
  call to the Archive.

### Fixed

- **The daily public-site check ignored its tuning settings.** `JOB=site` reads `SITE_PER_MINUTE`, `SITE_LIMIT_PAUSE`,
  `SITE_TEST_IP`, `SITE_FRESH_QUERY` and `APP_URL`, but `deploy/komodo/serpvet-ops.stack.yaml` didn't pass them to the
  job's container, so setting them in the stack's environment did nothing. They are now passed through (empty means
  the job's default), and a test fails if the job reads a setting the stack file doesn't pass.

## [0.26.0] - 2026-12-02

Public site, part 3. Measured live on the pre-releases, on the public hostname, before release: see
`docs/release-evidence/0.26.0.md`.

### Added

- **Independent indexes on each public-site result.** A tag such as "2 independent indexes" says how many separate
  search indexes found the page; engines that share an index (Bing and Yahoo, for example) count once. The gateway
  already computed this (`independent_sources`); the site now shows it.
- **"More from this site"** on each public-site result: the same search limited to that result's site (`site=`, a
  bare domain checked by the app before anything reaches the gateway), with a "Search all sites" link back. The site
  is kept in the address and in the cache key.

### Fixed

- **Visitors could run an old `site.js` for up to an hour after a release.** The public pages are served fresh, but
  `site.js` and `site.css` are cached for an hour, so a returning visitor's browser ran the previous script against
  the new page (seen live on 0.26.0-rc.1: no index tags and no "More from this site" until the cache expired). The
  pages now ask for both under the app's version (`site.js?v=0.26.0`), so each release loads its own copy.
- **A failed `JOB=site` sent no alert and exited 0.** A check that ran but found a fault (a page down, a limit not
  holding, a closed route answering) now posts a `failing` alert naming the parts that failed and exits 1, the same as a
  job that could not run, so a scheduled check reports it.

## [0.25.0] - 2026-12-02

Public site, part 2. Measured live on the pre-release, on the public hostname, before release: see
`docs/release-evidence/0.25.0.md`.

### Added

- **Search options on the public site.** Time (past day, week, month, year), language and safe search, under the box
  on a results page. They stay in the address, so a shared link or a reload keeps them, and the paging links carry
  them. The site API already accepted them; nothing new reaches the gateway.
- **Add SerpVet to a browser's search bar.** `/opensearch.xml` (OpenSearch 1.1), linked from the home page. Its address
  comes from `APP_SITE_ORIGIN` when set, otherwise from the request's `Host` and `X-Forwarded-Proto`.
- **Deploy guide: the public site behind nginx.** Headers to pass, keeping a proxy `limit_req` at or above the app's
  per-minute limit, checking with `JOB=site` on the public address, and adding an API hostname to
  `RESEARCH_ALLOWED_HOSTS`.
- **`/robots.txt`** on the public site: pages may be indexed, `/api/` may not. Preview tags (`og:title`,
  `og:description`) on the home page.

### Changed

- **Release gate on draft branches.** On a CI push to a branch other than `main`, a release evidence file whose
  `Result:` line is still empty is reported as a warning, so a draft release branch pushed before its measurement no
  longer fails CI (and emails a failed run). Pull requests, `main` and local runs still fail without it, and a missing
  evidence file or any other empty line still fails everywhere.

### Fixed

- **`JOB=site` against the public hostname.** Behind a reverse proxy the proxy sets `X-Real-IP` itself, so the job's
  test visitor was this host's own address and its earlier page and search requests already counted toward the minute
  limit. On any address other than the internal one, the limit checks now start on a fresh minute (`SITE_LIMIT_PAUSE`,
  default 61 s), and a refusal that is not the app's own JSON is reported as `refused_by: proxy` and fails the check.
- **An empty evidence line followed by another line counted as filled.** The evidence check now reads each line on its
  own, so `Measured:` with nothing after it fails even when the next line has text.

## [0.24.0] - 2026-12-02

Public site. Measured live on the pre-release before release: see `docs/release-evidence/0.24.0.md`. Runs on the
current server address; the serpvet.com hookup is a later step.

### Added

- **Public site mode for the web app** (`APP_MODE=public`): a one-box search page for anyone, with no sign-in. Results
  come from the open engines and YaCy, each tagged with the engines that found it (and its rank on each) and the
  device it was captured as. About, Privacy and Terms pages. Visitors reach only the pages and the search; everything
  else in the app answers `not_available_on_public_site`. About 30 requests a minute and a daily number of searches
  per visitor, and identical searches answered from memory for 10 minutes. The Komodo stack has an `app-public`
  service in the `public` profile, off until `COMPOSE_PROFILES=public` and its token are set.
- **Release check: stack images.** `check-release-numbering` now fails when any SerpVet image in `deploy/komodo`
  (the profile-gated `app-public` included) is not pinned to the version being released.
- **Ops: the public site's visitor client and its live check.** The ops stack's `make-public-client` creates the
  `public-site` client (`search` and `status` only, per-day and per-minute limits) and writes `app-public.token` for
  the public app, only when `PUBLIC_CLIENT=create`, never printing the token. `JOB=site` measures the public site from
  the server: its pages, a search (and the cached repeat), the app routes a visitor must not reach, and, with the
  visitor's own token, the gateway refusing every route to Google and the answer engines.

### Changed

- **CI runs the ops job tests** (`bench/tests/test_ops_jobs.py`, new `test_site_job.py`), which no workflow ran before.
- **`JOB=site` is the public site's full acceptance check** and fails rather than skips: besides the pages, the search,
  the cached repeat, the closed app routes and the gateway refusals for the visitor's token, it checks the visitor
  limits (a cached repeat costs no daily search, a fresh search costs one, the per-minute limit answers 429 with
  Retry-After, measured as a test visitor of its own), the signed-in app's health next to the public one, and the
  gateway; a missing visitor token fails the job. Its fresh search carries the run's time, so a rerun within the
  site's cache window still measures a search that costs one.

### Fixed

- **The public site showed as unhealthy on the pre-release.** The app image's health check asks port 8792, but
  `app-public` listens on 8793, so Komodo marked a working site unhealthy. The `app-public` service now has its own
  check on 8793.

## [0.23.0] - 2026-12-02

Answer engines. Measured live on the pre-releases before release: see `docs/release-evidence/0.23.0.md` (ChatGPT and
Google AI Mode through a browser capture measured live; AI Mode from the server was blocked by Google's captcha at
release; Perplexity and Gemini not measured live for lack of OpenRouter credit).

### Added

- **Answer engines.** `serp` with `action: "answers"` asks Google AI Mode, ChatGPT, Perplexity and Gemini the query and
  returns each answer with its citations. Every cited page (up to 6 per answer) is read live and checked: the sentence
  the citation supports against the page (exact, word overlap, NLI when configured) and the engine's own excerpt with
  the verify path's quote check. Verdicts: supported, partial, unsupported, no claim, page gone, blocked, unreachable.
  Claims come from each citation's span, or, for answers that mark sources as `[1][3]` (Perplexity), from the
  sentence before the markers; a sentence ends only at `.`, `!` or `?` followed by whitespace or at a line break, so
  version numbers and quotes don't cut it short. Answers, citations and checks are saved per client.
- **Google AI Mode as a search condition.** From the server through the browser service (`mode: "ai_mode"`), under the
  device, session and location asked for, inside the same daily and hourly Google budget as every other Google search
  (a captcha cools the whole route down). Pages captured in a browser import with `surface: "ai_mode"`; signed-in
  imports need the dedicated test account, and the AI Mode threads list is never read or stored.
- **ChatGPT, Perplexity and Gemini through OpenRouter**, with a **$2 per day spend cap in code** (it can be lowered, not
  raised), kept across restarts: each call needs room for a $0.05 reserve and is charged what OpenRouter reports, with a
  60-call daily limit. Answers are capped at 1,500 tokens, and reasoning models are asked for low effort with the
  reasoning left out, so the cap goes to the answer. Gemini uses OpenRouter's Exa search, never Google Search
  grounding. A failed call returns OpenRouter's own reason (for example which limit a 402 hit), shortened and with
  anything key-like removed. `RESEARCH_ANSWER_CLIENTS` limits which clients may ask.
- **Answer engines in the GEO tracker.** Sets take `answer_engines` and `brands`; each run records, per engine, whether
  the target and competitors are cited or named and how many citations their pages support. The report gains an Answer
  engines section with a trend; the CSV five columns per engine.
- **`JOB=answers`** runs one question through the answer engines from the ops stack and reports verdicts, cost and the
  day's spend; `JOB=import` takes `IMP_SURFACE=ai_mode`. The ops stack passes `ANSWER_ENGINES`, `TARGET_DOMAIN` and
  `IMP_SURFACE` to the job container.

- **Open-only clients** (groundwork for the public site; off unless `RESEARCH_OPEN_ONLY_CLIENTS` is set). Client ids
  listed there may search the open engines and YaCy and nothing else, on every route and whatever their grants: no
  Google (including the engine router's browser fallback), no answer engines, grounded answers, research jobs or other
  paid calls, no reads or crawls. Refused calls return `open_engines_only` and reach no engine. A `public` client
  preset (`search`, `status`) goes with it. The Komodo stack passes `RESEARCH_OPEN_ONLY_CLIENTS` and
  `RESEARCH_ANSWER_CLIENTS` from its Environment (both unset by default, so behaviour is unchanged).

### Changed

- **Ops jobs.** `JOB=compare3` keeps each comparison's `grid_url` (set when `RESEARCH_APP_URL` is configured), so the
  link to the device-grid page can be checked from a run.
- **Ops jobs.** `JOB=engines` records `location_shown` (the place Google says it used) for engines that report a page
  shape, so the location reading needs no extra capture.

## [0.22.0] - 2026-12-01

Own index, local planner, device grid. Measured live before release: see `docs/release-evidence/0.22.0.md`.

### Added

- **YaCy as a gateway engine.** With `RESEARCH_YACY_URL` and a password set, the gateway asks your YaCy index itself
  (free engine `yacy`, local index only) and answers its HTTP Digest login, which SearXNG's client can't do. A
  rejected login stops further calls until restart; the password stays inside the provider and is never logged or
  returned. The Komodo stack fills these from `YACY_URL` and `YACY_PASSWORD` in its Environment.
- **The device grid on a web page.** The web app has a `/grid` page: the query and its devices and sessions in a form,
  the table below (rank per condition, pages present everywhere in bold, top ranks shaded), served from saved searches
  only. With `RESEARCH_APP_URL` set, `serp` compare answers carry `grid_url` linking to it, and the text table ends
  with the link. `docs/DEVICE-GRID.md` covers all three grid options and how to move the page to a Vercel app.
- **`JOB=planner`** asks the local planner model directly (models, one short search plan, time), to check it answers
  from the server before the gateway uses it.
- **`JOB=yacy`** for your own YaCy index: checks the instance answers (anonymous 401, admin login 200), starts a
  same-domain crawl for each seed URL, reports the index size and runs a test query against the local index. The admin
  password comes from a Komodo secret and is never printed.
- The Komodo stacks take the YaCy address, login and on/off switch, the open-engine list (`RESEARCH_ENGINES`) and the
  local planner's address (`RESEARCH_PLANNER_URL`) from their Environment, so YaCy and the planner can be turned on
  without changing the files. SearXNG logs in to YaCy with HTTP digest auth.
- **The device grid in chat.** A `serp` compare answer now ends with a text table: each page's rank under each
  condition (device, session, location, language), "–" where it was missing, and how many pages appear under every
  condition. Clients that support MCP Apps can show the same grid as a view: the `serp` tool links
  `ui://serpvet/device-grid` (`text/html;profile=mcp-app`) through `_meta.ui.resourceUri`. Clients without MCP Apps
  ignore the link and show the text.
- **An hourly cap on Google searches from the server** (`RESEARCH_GOOGLE_DIRECT_HOURLY_LIMIT`, default 6), kept
  across restarts with the cooldown. A burst of test runs on 1 December got the server captcha-blocked; past the cap a
  search answers `rate_limited` with reason `hourly_limit` and never reaches Google. Status shows `used_last_hour`.
- **Release evidence.** A release after 0.21.0 needs `docs/release-evidence/X.Y.Z.md` naming its milestone, baseline,
  live measurement and result; `release-check` fails without it, so nothing is tagged. Pre-releases need none.

### Changed

- **Ops jobs.** The ops stack's `make-bench-client` now adds any tool in `CLIENT_TOOLS` that the existing bench client
  lacks (never removes one; clients.json backed up first), and the list includes `crawl`, so `JOB=crawl` works after a
  gateway restart. `JOB=engines` keeps the first 3 result URLs per engine in `engines.json`.

### Fixed

- `JOB=yacy` finds YaCy's form token whatever the attribute order, reports index sizes under YaCy's own field names,
  and says whether the password is safe inside SearXNG's quoted setting (yes or no; never the password).
- A pre-release (`vX.Y.Z-rc.N`) is published as a pre-release and never becomes Latest.

### Security

- The device-grid view ignores messages from anything but its host frame, and the grid resource is registered from
  the gateway's own record of the `serp` tool, not the MCP SDK's internals.

## [0.21.0] - 2026-12-01

### Added

- **`location: "none"`** asks Google for no location at all, not even the configured default; the engine entry records
  `location_source: "none"` and the capture is filed like one that named no location. `JOB=engines` sends it by
  default (`LOCATION` overrides), so the daily engine check is a plain look.

### Fixed

- **The Google cooldown survives a redeploy.** The cooldown, the day's count and the captcha count are kept in the
  state volume (`google/direct.json`). On 1 December each redeploy reset the cooldown and the next capture went
  straight back to a blocked Google.

- **Google now uses the location.** `uule` is sent with its `+` unencoded by default (`CAMOUFOX_UULE_PLUS=literal`).
  Measured on 1 December 2026: the same Sarasota `uule` placed a desktop search in Sarasota in that form, and Google
  ignored it and placed the page by IP address when the `+` was sent as `%2B`, the previous default.

## [0.20.1] - 2026-12-01

### Fixed

- **A failed Google browser call says why.** When the browser service answered anything but ok, captcha or challenge,
  the Google route returned `engine_unavailable` with no reason, because the wrapper dropped it. The engine entry now
  carries the service's status, with its error type when it failed (for example `failed:TimeoutError`), never page
  text. Seen live on 0.20.0, where every Google capture failed with no reason given.
- `CAMOUFOX_UULE_PLUS=literal` sends only the fixed `w+CAIQICI` prefix raw and percent-encodes the rest, so a name
  whose base64 holds `+` or `/` still arrives intact.

## [0.20.0] - 2026-12-01

### Added

- **Whether Google used the location.** Signed-out Google pages report `page_shape.location_shown`: the place
  Google's footer names and its basis (`{ place, basis }`), or `null`. The first live capture on 0.18.0 sent the
  default as `uule` but showed a local pack from the server's own area, so this is how the next captures are judged.
- `CAMOUFOX_UULE_PLUS` (`encoded` by default, or `literal`) chooses how the `+` in `uule` is sent, so the two forms
  can be compared live one at a time.

## [0.19.0] - 2026-12-01

### Added

- **Search Console × SerpVet report.** `scripts/gsc-report.mjs` joins a Search Console performance export (two
  periods, one CSV with a `period` column or two files) with SerpVet's looks at the same queries, and reports how
  impressions, clicks, CTR and position moved by funnel stage and by whether Google showed an AI Overview, with query
  length split within each stage. Reads Search Console's own headers; a `stage` column overrides the wording rules;
  queries SerpVet hasn't looked at are reported as unknown, never guessed.
- **Example with synthetic data** (`docs/examples/search-console-synthetic`): a made-up dealer whose top-funnel
  queries with an AI Overview gain impressions but lose clicks and CTR, while long-tail purchase queries gain both.
  The generator, export and looks are included; a test checks the README table against the script's output.

## [0.18.0] - 2026-12-01

### Added

- **Google searches can be placed.** `location` on `search` and `serp action=capture` now reaches Google: a canonical
  place name (`City,Region,Country`) or `City, ST` for a US city. The browser route sends Google's `uule` parameter;
  the SERP APIs get the name as their location setting. A United States name sets `gl=us` when no country is given.
- **A default location.** `RESEARCH_GOOGLE_LOCATION` places every Google search that names none, so place-dependent
  queries stop moving between runs. A named location wins; the default never leaves other engines out.
- Google's engine entry records `location`, `location_source` (`request` or `default`) and `location_method`
  (`uule` or `api_setting`). Each location is cached apart.

### Changed

- The browser service accepts a `uule` field and refuses a malformed one (`bad_uule`). A gateway that sends a location
  to an older browser service gets `unsupported` instead of an unplaced result.

### Fixed

- The shopper example's 1 December update gives the overnight link-resolution range as 1 to 6 of 9 (the 08:50 UTC run
  resolved 1 per page), not 2 to 6.

## [0.17.3] - 2026-12-01

### Changed

- **The Sarasota shopper example reports what the 1 December runs changed.** The server's short lists came from
  SerpVet (a parser bug and Google's withheld result links), not from Google: the parser now reads 7–9 results and,
  since 0.17.0, a capture kept 9 of 9. Google shows blocks around these results that vary from look to look (AI
  Overviews on the informational question, ads on listing queries). Without a fixed location, two captures of a
  place-dependent query minutes apart can share no page. The two first-pass bullets these findings overturn are
  marked, with their original data kept.

## [0.17.2] - 2026-12-01

### Fixed

- **Since 0.17.1, Google's own "did not match any documents" page would have been reported as `unrecognised_page`.**
  That page is a real empty result: it has a results container but no title links, headings or blocks. The browser
  service now flags Google's no-match notice (`page.no_match`), and the gateway also finds it in the page HTML; either
  way the capture stays `no_results`.

## [0.17.1] - 2026-12-01

### Fixed

- **A Google page that wasn't a results page passed for "no results".** Live, one capture got a 13 KB page with no
  results container, no title links and no headings, which Google hadn't marked as a captcha, and it was reported as
  `no_results`. Two cases are now caught: a page with no results container (the browser service reports it), and a
  page that has a container but nothing in it, with no title links, no headings, no blocks and no results (the gateway
  checks after parsing; the live page was this case). Either is reported as `challenge` when its text reads like one
  (blocked, with the captcha cooldown) or as `engine_unavailable` with reason `unrecognised_page`, as DuckDuckGo already
  does, with the page's title, path, layout and size and never its text. The browser service sends that title, path
  and challenge flag with every Google page; the Google engine entry now carries its failure `reason`.
- `citeToUrl` no longer accepts an IP-literal host (such as `10.0.0.12`): only names with a letter-led top-level domain.

## [0.17.0] - 2026-12-01

### Added

- **A Google result whose link can't be resolved keeps its place under the address its page showed** (its cite line,
  cut at the first shortened part), marked `url_exact: false`, instead of being dropped. Live, 1–7 of 7–9 links per page
  went unresolved overnight, and one capture came back with no results at all. The address is never a Google one; it
  can be a site's section page rather than the exact page, which the mark says. It is stored with segment
  `displayed_url`, returned with `url_exact: false` (also in `serp action=history with_results`), and cleared when
  another engine has the exact address. `link_resolution.displayed` counts them.

### Fixed

- **A link the browser had resolved could still be lost when its title didn't match the parser's.** The browser now
  returns the Google link each result started from, and the gateway matches on it before falling back to the title
  (live: 2 resolved, 1 kept).

## [0.16.2] - 2026-12-01

### Fixed

- **Google link resolution is back to 0.14.1's method, the last one measured live at 5–6 of 9 links per page.** The
  three changes since resolved fewer: 2 per page (0.14.2, 0.14.3, 0.16.0) and 1 per page (0.16.1), and one 0.16.1
  capture returned no results. Per link again: one request; if it fails, scroll the result into view and retry; then the
  click fallback, within the same budget. The cause of the low counts is not yet known, so no further change to this
  path ships without a live measurement.

## [0.16.1] - 2026-12-01

### Fixed

- **Since 0.14.2, Google captures on the server kept only the 2 results already on screen.** Google activates a result's
  link only once it has been in view. 0.14.2 and 0.14.3 sent every link's request before scrolling to any of them, so
  all but the top two hung until their time ran out and the scroll fallback never ran (live: exactly 2 resolved on each
  page, still 2 after a 2.5-hour pause, so not throttling as first thought). Each link is now brought into view and then
  asked once, in page order; the click fallback runs only for links that still failed. 0.14.1, which scrolled after a
  failed request, resolved 5–6 of 9.
- 0.16.0's `ping`/`data-href` decoding found no destinations on live pages (0 of 25); it stays for layouts that carry one.

## [0.16.0] - 2026-12-01

### Added

- **`JOB=crawl`** (ops): one page through the `crawl` tool twice, over plain HTTP and then rendered in a browser as a
  device (default mobile), reporting how each page was fetched and the crawler's browser counts. It needs a client
  token granted the `crawl` tool; without that grant both calls come back `http_403`, and the output says so.
- `page_shape.link_kinds`: how the parser found each organic result's address (`direct`, `decoded`, `decoded_ping`,
  `decoded_href`, `needs_resolution`).

### Fixed

- **Google result links that are opaque `/goto` tokens were resolved by asking Google, one request each, and dropped when
  Google didn't answer.** Live, that left 1–6 of 7–9 results per capture. The same anchor often names the destination in
  its `ping` or `data-href` attribute (`/url?…&url=<destination>`). The parser and the browser's extraction now read it
  from there when it decodes to a plain, non-Google address, so those results need no request at all; only the rest go
  through redirect resolution. A ping that names a Google page is never used.

## [0.15.0] - 2026-12-01

### Added

- **Rendered listing reads.** `crawl` (actions `site` and `listings`), `crawl_site` and `crawl_inventory` take
  `render: "browser"` and `device` (`desktop`, `mobile` or `tablet`; default desktop), so dealer inventory and marketplace
  pages built by JavaScript, which come back empty over plain HTTP, are rendered by the crawler first. This needs
  crawlee-server's browser image (2.3.1-browser or later). A crawler on the standard image answers
  `browser_not_configured`, and SerpVet passes that on with the reason. `render` defaults to `http` and is then not sent,
  so older crawlers keep working; a `device` without `render: "browser"` is refused before the crawler is called.

### Fixed

- A tool argument named `render` that wasn't the page-read flag (`true`) was refused as `rendering_unavailable`; only
  `render: true` needs the page renderer now.

## [0.14.3] - 2026-12-01

### Fixed

- **0.14.2's concurrent redirect requests resolved fewer Google result links, not more.** Live, with 4 redirect requests
  in flight from one browser context, 2 of 7–9 links resolved on each query (0.14.1, one at a time: 5–6). The first pass
  is one request at a time again, but it still asks every link before any fallback (scroll and retry, a click), so one
  stubborn link can't use up the budget, and each request now waits at most 4 s instead of 6 s.

## [0.14.2] - 2026-12-01

### Fixed

- **Google captures on the server kept only the links the browser resolved before its 25 s budget ran out.** Live
  `link_resolution` showed 5–6 of 7–9 opaque result links resolved and 2–4 dropped; the gateway can't resolve them
  without the browser. Each unresolved link ran every fallback in turn, so one stubborn link used up the budget. The
  browser now sends each link's own redirect request at once (at most 4 in flight; still one request per link, the
  destination never fetched) and spends the rest of the budget on fallbacks only for links that failed.

### Changed

- Docs: drift on place-dependent queries can show near-zero overlap from Google's per-request location (DEPLOY);
  crawlee-server is 2.3 or later and its browser image is not used yet (ARCHITECTURE).

## [0.14.1] - 2026-12-01

### Fixed

- **Google captures on the server kept 3–4 of the 7–9 results the parser read, and nothing said why.** Opaque result
  links that the browser can't resolve within its budget are dropped (a google.com address is never stored), and the
  browser's resolver counts were thrown away. Each Google engine entry now carries `link_resolution`: what the browser
  and then the gateway resolved, what stayed unresolved, how many candidates there were and how many were kept.
  `JOB=drift` rows show it under `page.links`, with the capture's own result count (`got`) and both lists' lengths.

## [0.14.0] - 2026-12-01

### Added

- **Each kind of non-organic block on a Google page gets its own count:** `videos`, `top_stories`, `discussions` and
  `related_searches` join `people_also_ask` in `left_out`, each counted once per block. On the browser route they set
  `serp_features.present.<kind>`.
- **`JOB=mcp`** (ops): a read-only check of the MCP endpoint on both protocol eras: `server/discover` and `tools/list`
  on 2026-07-28 with no `initialize`, then a 2025-era `initialize` and `tools/list`.

### Fixed

- **`serp` captures could be answered from the 6-hour Google search cache.** A capture within six hours of an earlier
  one saved the cached page as a new search, so repeated looks and drift compared copies (seen live: three shopper
  queries re-captured three minutes apart showed top-10 overlap 1.0, after 0.0 against a fresh capture 15 minutes
  earlier). Every capture and every look now asks for a fresh page; ordinary searches still use the cache. No
  published figure used repeated looks.
- **The browser route reported any answer block as a featured snippet.** Video carousels, related searches and other
  labelled blocks set `featured_snippet` although none of them is one. They are now counted by kind, and the browser
  route no longer guesses a featured snippet.

## [0.13.0] - 2026-12-01

### Added

- **MCP 2026-07-28 on the HTTP endpoint.** Clients on the current spec can call `/mcp` with no session and no
  `initialize`: `server/discover`, `tools/list` and `tools/call` each carry the protocol version and client capabilities
  in `_meta`. Every result has `resultType: "complete"` and names the server in `_meta`; tool lists carry `ttlMs` and
  `cacheScope: "private"` (each client sees its own granted tools). A header that disagrees with the body is refused
  with `-32020`, and an unsupported version with `-32022` naming the supported ones. Per-client tool grants, rate limits
  and the request size limit are unchanged.

- `serp action=history` takes `with_results: true` to include each saved search's top 10 result URLs.

### Changed

- Clients that start with the 2025-era `initialize` handshake are still served exactly as before. The stdio entry
  already spoke both (the SDK's `serveStdio`); tests now cover the HTTP path for both.

### Fixed

- **`JOB=drift` never compared two captures.** History rows carry no results, and drift skipped every row without them,
  so each query reported `no_previous_capture` however often it was captured (seen live on three shopper queries
  captured four times). Drift now asks history for results; its test double now matches the real tool.

## [0.12.3] - 2026-12-01

### Fixed

- **Answer blocks were counted once per result inside them.** A live page with one video carousel and a People also ask
  box reported `answer_block: 14`. AI Overviews, People also ask and other answer blocks are now counted once per block.
- **People also ask was filed as a generic answer block.** It now has its own count, `people_also_ask`, so
  `serp_features.present.people_also_ask` is set from the browser route too.
- **An AI Overview with no title links was not counted.** It is now counted as a block the page showed (`ai_overview: 1`),
  whether or not it holds titled links.

## [0.12.2] - 2026-12-01

### Fixed

- **Google's header tabs made the parser reject every result on live pages.** The tab labels "AI Mode", "Images" and
  "Videos" matched the AI Overview and answer-block labels, and their block was the wrapper around the whole page, so
  every organic result was left out and the browser's simpler extraction was used instead. Block labels now count only
  inside the results container, for left-out blocks and for the AI Overview capture.

- **When the parser found no organic result on a page, its reasons were thrown away.** Live server pages now arrive with
  their HTML (440–770 KB after slimming, 9–12 title links each), yet the parser accepted none of them and the browser's
  simpler extraction was used. The page's `left_out` counts are now kept whatever the parser found, and
  `page_shape.parser_results` says how many organic results it accepted, so a rejected page shows why.

## [0.12.1] - 2026-12-01

### Fixed

- **Google pages over 1.5 MB came back without their HTML**, so the browser route fell back to the browser's simpler
  extraction: fewer results, no block counts, no page shape. The browser service now returns the page without its
  scripts, styles and inline image data (results and their markup intact), up to 3 MB, and says `html_omitted` when it
  still can't. Every capture records `engines.google.extraction` (`parser` or `browser`), and a withheld page shows as
  `page_shape.omitted` with the reason, instead of passing silently.
- **The page shape clashed with the results-page number** (`page`); it is now `engines.google.page_shape`.
- `JOB=drift` rows carry the page shape and the extraction.

## [0.12.0] - 2026-12-01

### Added

- **Page shape for signed-out Google captures** (`engines.google.page`): size and SHA-256, layout, number of title links,
  short block headings and `data-attrid` markers, without the page's text. It shows whether a short results list came
  from a plainer page or from blocks the parser skipped. Never kept for signed-in pages.

### Fixed

- **A Google page's own blocks never reached captures, history or drift.** The browser route counted the AI Overview,
  ads, map packs, listings and panels, but the search kept only the registry's `left_out` (engines not asked). The
  counts now ride on the Google engine's entry (`engines.google.blocks`), imported pages fill the same field, and
  `JOB=drift` reads its `blocks` and its AI Overview check from there. Before, drift's AI Overview change could never
  fire on a live capture.

## [0.11.1] - 2026-12-01

### Fixed

- **`JOB=drift` dropped what the new page showed.** Each row (and each changed row in a drift alert) now carries
  `blocks`: the capture's non-zero `left_out` counts, such as a map pack, listing carousels, ads or a business panel.
  The capture already returned them; the job threw them away.

## [0.11.0] - 2026-12-01

### Added

- **More result blocks recognised on Google pages.** Map packs (`local_pack`), listing carousels for a vertical such as
  vehicles, homes, jobs or hotels (`listings`), paid carousels such as "Sponsored vehicles" (`sponsored_listings`, also
  counted as ads) and entity or business panels (`knowledge_panel`) are counted in `left_out` and shown as present in
  the SERP features, like Shopping blocks. Their links are never read as organic results. Before, a "Sponsored
  vehicles" carousel or a map pack went uncounted, so a short results list had no visible reason.
- **An n8n workflow that emails SerpVet alerts** (`docs/examples/alerts/`): import it, set a random webhook path and
  your address, and point `ALERT_WEBHOOK` at it.

### Changed

- `docs/SEARCH.md`: DuckDuckGo's browser route answers the server with a bot challenge; it is not worked around and
  stays out of the scheduled engine check.

## [0.10.1] - 2026-11-30

### Fixed

- **DuckDuckGo's browser route answered "no results" for a page it did not recognise.** On the live server every
  DuckDuckGo search came back empty, while the same search in an ordinary browser matched all ten results, so the
  server was being shown another page. The renderer now reports a page with no results and no "no results" message as
  `unrecognised_page`, with its title, its `data-testid` markers and whether its text reads like a bot challenge
  (never the page text). The gateway treats challenge wording as a challenge (blocked, then cooled down) and anything
  else as `unrecognised_page`; both reasons reach the engine's entry and `JOB=engines`.

## [0.10.0] - 2026-11-30

### Added

- **Why an engine failed.** A named engine that fails carries SearXNG's reason (`upstream_rate_limited`,
  `upstream_captcha`, `cooldown`, ...) and `retry_at` in its `engines` entry, and `JOB=engines` puts both in its rows
  and alerts.
- **Site overlap in `JOB=compare3`**, next to page overlap, plus each list's length. Two lists that show different
  pages of the same sites agree by site even when they share no page (`www`, `m` and language subdomains count as one
  site).
- **The Sarasota shopper example** (`docs/examples/f150-sarasota/README.md`): the shopper's eight searches (no accidents,
  a clean CARFAX report, under 50,000 miles, original paint) signed in, with personalisation off and signed out from
  the server, on desktop, mobile and tablet, with a research job on the same question. Domains, counts and claim types
  only.

### Fixed

- `JOB=report` showed every source's id and type as empty (it read the wrong field names).
- A research planner that can't be reached is labelled `local_planner_unavailable:unreachable` (or `timeout`), not
  `TypeError`.

## [0.9.2] - 2026-11-30

### Fixed

- **Naming an open engine in `search` returned `no_engines`.** `engines: ["bing"]` (or `brave`, `yahoo`, any engine in
  `RESEARCH_ENGINES`) now asks SearXNG for that engine alone, with no routing or expansion. `free` and `all` still ask
  SearXNG once, so no engine is queried twice. Found by `JOB=engines` on the live server, which reported every open
  engine as failing; the job now also reports why an engine was left out.
- **SearXNG kept its old settings after a deploy.** Compose does not recreate a service when only an inline config
  changes, so Yahoo (added in 0.9.0) never reached the running SearXNG. The Komodo stack labels the searxng service
  with a hash of its settings (a test checks the two match), so a settings change now recreates it.

## [0.9.1] - 2026-11-30

### Fixed

- **A job that stopped with an error sent no alert.** `bench/ops_jobs.py` now catches the error, POSTs it to
  `ALERT_WEBHOOK` (status `error`) and exits 1, so a scheduler marks the run as failed. A gateway that is down or a
  missing input no longer passes silently.

### Changed

- Every alert from `bench/ops_jobs.py` carries the same fields: `source`, `job`, `status` (`changed`, `failing` or
  `error`), `summary` (one line, usable as an email subject), `at` (UTC time) and `out` (the run directory), plus the
  job's details. The earlier fields are unchanged.
- The `serpvet-ops` stack's `REF` can be a release tag or a commit as well as a branch, so a scheduled job
  can be pinned to the version that is deployed. `QFILE` can be relative to the repository root
  (`docs/examples/...`), so it no longer depends on `REF`.

## [0.9.0] - 2026-11-30

### Added

- **Repeated looks** (`serp` capture `looks: 2-5`): each condition is captured several times and reported as a rate,
  not a single look: AI Overview presence with a 95% Wilson interval, mean top-10 overlap between looks, and each
  page's best and worst rank. Every look is saved.
- **Drift and engine checks** in `bench/ops_jobs.py`: `JOB=drift` compares each query's new desktop capture with its
  previous one (overlap, pages that came and went, AI Overview change); `JOB=engines` runs one search per engine. Both
  POST a summary to `ALERT_WEBHOOK` (for example an n8n webhook) when something changed or failed.
- **Yahoo** as an open engine through SearXNG, last in every routing list (a fallback when Brave is rate-limited). It
  draws largely on Bing's index, so its agreement with Bing is not independent. Every other candidate was tested from
  the live server first; the results are in `docs/SEARCH.md` ("Open engines, tested from the server").
- **MCP Registry metadata:** `server.json` (the gateway image as an OCI package) and the image label the registry
  checks. `check-release-numbering` verifies its version and image tag.
- `docs/examples/f150-sarasota/queries-shopper.txt`: the searches of a Sarasota shopper who wants no accidents, a
  clean CARFAX report, under 50,000 miles and original paint.

### Fixed

- **Listing pages for another state got through** when the state code is also a common address word (an Atlanta, GA
  page in a live run). Those codes now count when the word before them is a place-like word ("atlanta-ga"), never in
  addresses such as `/sign-in`, `/near-me` or `/check-in`.

## [0.8.2] - 2026-11-30

### Fixed

- **Komodo stack files contained double-square-bracket variable names in comments.** Komodo fills those names anywhere
  in a stack file, comments included: the jobs stack's placeholder failed its first live deploy, and the main stack's
  comment wrote secret values into the compose file on the server's disk. Both files now describe the secret
  variables in words, and a test fails if a stack file contains one again.

## [0.8.1] - 2026-11-30

### Fixed

- **NHTSA recall data arrived unshaped when a fallback reader fetched it.** On the live server NHTSA's API refused the
  native reader, and the Firecrawl fallback returned the JSON inside a Markdown code fence with no raw body, so the
  0.8.0 reshaping never ran and the page was cut at the budget. The JSON is now also taken from the reader's text.

### Changed

- `deploy/komodo/serpvet.stack.yaml` is now the exact compose the live stack runs, including the one-time state seed;
  server-specific values (directories, internal addresses, allowed hosts) come from the stack's Environment.
- New `deploy/komodo/serpvet-ops.stack.yaml`: the run-once jobs stack, with the job code in `bench/ops_jobs.py`
  (check, research run with exports and live verify, SERP study, page import, three-way signed-in comparison, …).

## [0.8.0] - 2026-11-30

### Added

- **NHTSA recall data read from NHTSA's public API.** A vehicle-recall question that names a make, a model and model
  years (at most three) reads `api.nhtsa.gov/recalls/recallsByVehicle` once per year, ahead of other pages. NHTSA's
  recall web page needs JavaScript and was read live with no recall list. The reader reshapes the JSON into one short
  block per recall, newest first, in NHTSA's words (campaign, report date, component, opening sentence of the
  summary): all 29 recalls for a 2021 F-150 fit one page budget, where the raw JSON fitted 3.
- **Listings for another city are skipped.** When the question names a city, pages whose address names a different
  city and state are not read (`skipped_other_place`). Seen live: Hudson, FL and Machesney Park, IL listings for a
  Sarasota question.

## [0.7.2] - 2026-11-30

### Fixed

- **A rejected oversize request left a half-read connection open.** The server answered 413 without reading the rest
  of the body, so a client reusing the connection could get a broken answer to its next request (seen once in CI, on
  the test after the 1 MB import test). Every 413 now closes the connection.

### Changed

- The F-150 example adds the signed-in comparison (signed in, personalisation off, signed out; 8 queries) and the
  0.7.1 research run.

## [0.7.1] - 2026-11-30

### Fixed

- **Pages found by a primary-site search were not read.** In a live run the `site:nhtsa.gov` search found six NHTSA
  pages, but recall-aggregator pages filled the page budget first. Pages from the site a site-limited search asked for
  now go first in the reading order.

### Changed

- The F-150 example adds the 0.6.1 run.

## [0.7.0] - 2026-11-30

### Added

- **Import a results page captured elsewhere: `serp` action `import`.** Saves a Google results page captured in a
  browser signed in to the dedicated test account, or with Chrome's DevTools device mode, under the device and session
  given, so it can be compared with live captures. The page goes through the browser route's parser. The session is
  checked against the page: a page with Google's "Sign in" link is never saved as signed in, and a page with the account
  menu is never saved as signed out. A signed-in import must say `account: "dedicated_test"`. Pages may be sent gzipped
  (`html_gz_b64`), the one call allowed past the 16 KB request cap (up to 1 MB).
- `bench/import_serp.py`: sends saved pages to the import (strips scripts, styles and images, gzips, reads the query
  from the title). Standard library only.

## [0.6.1] - 2026-11-30

### Fixed

- **Official record pages were skipped as off-topic.** NHTSA recall PDFs, titled with record numbers, share no word
  with the question. Pages on an official site, and pages found by a search limited to one site, are no longer skipped.
- **A maker's front pages still used the page budget.** Front pages such as `/homepage/`, `/home/default.aspx`,
  `/us/en/home.html` and `/showroom/` now drop back like a bare home page, and the two-pages-first limit applies to the
  organisation (`corporate.ford.com`, `shop.ford.com` and `shareholder.ford.com` count as one site).

### Changed

- The F-150 example adds the 0.6.0 run (8 findings, 3 citing NHTSA recall records; primary share 0.44) and lists what
  is still open.

## [0.6.0] - 2026-11-30

### Added

- **Primary-source searches in research jobs.** A question about vehicle recalls, fuel economy or a drug also
  searches the official site that publishes them (nhtsa.gov, fueleconomy.gov, fda.gov). When the first round finds
  only home or navigation pages of the organisation named in the question, its own site is searched once for the
  specific page. Each search is recorded as a `primary_site_search` event. Found live: four runs of the F-150
  question never reached a Ford spec page or an NHTSA recall page.

### Changed

- The F-150 example now leads with the 0.5.1 research run (four cited findings, two recalls) and shows all four live
  runs of the same question with what each release fixed.

## [0.5.1] - 2026-11-30

### Fixed

- A research write-up that the model cuts off at its output limit, or returns as something other than one JSON object,
  is retried once with a request for a shorter answer. Before, the job finished with sources but no answer
  (`synthesis_failed:invalid_json`). A retried write-up is marked `synthesis_retried:<reason>`; if the retry fails too,
  the reason is reported (`output_cut_off` or `invalid_json`). Both tries count as model calls.

## [0.5.0] - 2026-11-30

### Added

- **Google fallback for weak results.** When an automatic search (research jobs included) fails or returns fewer than
  three on-topic results from the open engines, the gateway asks Google through the browser route, puts its results
  first and leaves the open engines' off-topic results out. The answer records why (`routing.browser.fallback`). A
  rate-limited Google is waited for once. `RESEARCH_BROWSER_FALLBACK_ENGINES` (default `google`; empty is off).
- **Komodo deployment:** a ready stack file ([deploy/komodo](deploy/komodo/serpvet.stack.yaml)) and a guide section
  for deploying, upgrading and rolling back from Komodo's UI with secrets held as Komodo variables.

### Security

- The release check's private-name list now includes the server owner's name, so a server or host name like the one
  that reached `docs/EVALS.md` in 0.4.0 stops the release; that mention is removed.

## [0.4.0] - 2026-11-30

### Added

- **SERP study runner** (`bench/serp_study.py`): a set of related queries, each captured on Google desktop, mobile and
  tablet, asked of the open engines, and checked for SERP features (AI Overview and its cited domains, People Also Ask
  and other blocks). Writes which cells were observed and why not, top domains by page type, pages shared between
  devices, the biggest rank moves and each open engine's agreement with Google. Pages are reported by domain only.
- **Redirect steps in `read`:** each hop (address, HTTP status, where it pointed) is listed in the answer's
  `redirects`, next to the final address.
- **AI Overview citations on mobile and tablet:** citations behind Google's opaque links (the basic layout) are
  resolved with one redirect request each, so the AI Overview audit and SERP features get real addresses on every
  device; a citation that can't be resolved is dropped, never shown as a google.com address.
- **Kagi result blocks:** the typed blocks Kagi returns besides organic results (news, adjacent questions, infobox and
  the rest) are counted on its engine entry. Contents are not kept. Kagi stays off without a key.
- **Example: one buyer's searches on every device** ([docs/examples/f150-sarasota](docs/examples/f150-sarasota/)):
  eight searches for a used F-150 in Sarasota, captured live on Google desktop, mobile and tablet with the open engines
  and SERP features, plus a research job with exact-quote citations, a live re-check and one failed read.
- **Evaluation Run 1a** ([docs/EVALS.md](docs/EVALS.md)): all 15 benchmark questions on the live service, with every
  loss listed and the scores pushed to Langfuse and read back.

### Changed

- Research reading order weighs names and model codes in the query double ("Ford", "F-150", "FX4", "Sarasota") and
  uses four relevance bands, so a maker's site pages and generic listing pages for another town come after product
  pages.
- Research no longer reads a page whose title (three or more words) shares no word with the query that found it; the
  skip is recorded as an event and a warning.
- Google redirect links are resolved three at a time instead of all at once.

### Fixed

- Langfuse scores are read back through Scores API v3. Langfuse v4 answers the older reads and legacy trace events with
  410 Gone; a refused trace event no longer fails the push.

## [0.3.2] - 2026-11-30

### Fixed

- Research jobs read the pages that answer the question first. A live job on a used-truck question read six
  manufacturer home and shop pages and five "events of 2021" pages before the model-year guides, then ran out of page
  budget. Candidates are now ordered by how much of the query their title and address match (a page that matches only
  a number, or a site's home page, drops back), then source type, then rank, and no site gets a third page before
  every other site has had one.
- Open-engine results lose tracking parameters (Bing's `msockid`, `utm_*` and the rest) before they are saved, read or
  compared; the same page with two click IDs is one page.
- A site's "page unavailable" stub is treated as blocked, so the fallback readers try it, instead of being saved as a
  complete page.

## [0.3.1] - 2026-11-30

### Fixed

- Free mobile and tablet Google captures return results. Google answers the Firefox for Android user agent with its basic
  layout (results under `#main`, opaque `/url?q=` links), and the parser counted that whole page as one AI Overview
  block, so every mobile and tablet search came back empty. The parser now reads the basic layout, takes the snippet
  from outside the title link, and the gateway resolves each link with one redirect request.

## [0.3.0] - 2026-11-30

### Added

- **Comparison case runner** (`bench/comparison_case.py`): one query captured under every device and session; each of
  the nine cells is marked observed or not observed with the gateway's reason, never filled in from another cell.
- **Scores in Langfuse** (`bench/langfuse_scores.py`): benchmark scores written to a local file first, then sent to
  Langfuse and read back to confirm each value; aggregate numbers only.

### Fixed

- The open engines work on a fresh install: `deploy/searxng/settings.yml` turns Bing and Brave on. Current SearXNG
  ships them off, so `search` with the open engines answered `engine_unavailable` and combined searches had Google only.
- SearXNG now loads its Wikipedia engine: `deploy/searxng/settings.yml` sets `general.contact_url`, which current
  SearXNG requires for Wikipedia (without it the engine was dropped at start-up).
- Research jobs no longer fail with `internal_error` when a model mode is set. The report's output check treated the
  model summary's token counts (`context_tokens`, `max_output_tokens`) as secret fields and refused every report; it
  now refuses credential names only.
- Search results whose address has a single-label host (engine redirect stubs such as `http://go/v1/...`) are dropped;
  they can't be read and used up research page budget.
- `read` reports `page_http_error` with the source's status when a page is gone (404 or 410) and the fallback reader
  only fetched the same error page. It used to return that error page as a successful read. A fallback that sees a
  4xx or 5xx is never accepted.
- The comparison case shows each observed cell's result count, so a page that didn't parse (0 results) is visible.

## [0.2.0] - 2026-11-30

### Added
- **Signed in with personalisation off** (`session: signed_in_unpersonalized`): the dedicated account's results with
  Google's personalisation switched off for that search, saved and compared apart from `signed_in` and `signed_out`.
  It shares the signed-in daily cap. Signed-out captures already use a fresh browser context each time, which is what a
  private window gives.
- **A worked account example** ([docs/examples/account-signals](docs/examples/account-signals/)): two fictional
  companies, one advanced on a dated quote and one held because a condition is unknown, with what would reverse each.
- **Paste a page address into the search box** in the web app to read and check that page instead of searching: final
  address, time checked, an excerpt, and the source's HTTP status when the page cannot be read.
- **AI Overview audit** (`serp` actions `audit` and `audit_report`): the AI Overview captured as shown (from the browser
  page or a SerpApi answer) and every claim graded against the pages it cites, then independently without Google;
  verdicts, citation fidelity and support rate, with an optional blind LLM judge for borderline claims.
- **Search refinements:** lenses, per-client domain rules (block, lower, raise, pin, host rewrites), listicle grouping,
  small-web tagging, Wayback archive links, and Marginalia Search as an opt-in engine.
- **Keyword-list import** (`track` action `keywords`): plain, CSV or TSV lists, including Ahrefs and Semrush exports.
- **AI Overview audit page** in the web app, and an "AI Overview audits" section in tracked-set reports.
- **Ad/tracker-heavy site penalty** (`search` with `penalize_trackers`), from the gateway's own page reads, with a
  homegrown host list; `RESEARCH_TRACKER_SIGNALS=false` turns recording off. `ops/fetch-smallweb.sh` builds the
  small-web host list.
- **Kagi** as an optional paid engine (off without a key; daily cap; only URL, title and rank kept).
- **Google Shopping blocks** in SERP features (SerpApi and Serper; presence on the browser route), and shopping share in
  tracked-set reports.
- **PageVet guard:** with `RESEARCH_PAGEVET_URL` set, every page a model reads (research synthesis, live re-checks,
  `analyze_page`, `ask_saved_page`, the audit's scorer and judge) is cleaned by PageVet first; blocked pages stay out of
  the model's context, and each capture keeps the guard record and receipt.
- **Optional YaCy engine:** point SearXNG at your own YaCy index, a search engine you run yourself with its own crawler
  (not a front end for Google or Bing), as one more independent source ([docs/SEARCH.md](docs/SEARCH.md#your-own-index-yacy)).

### Changed
- **The project is now SerpVet:** repository `j-zulick/serpvet`, images `ghcr.io/j-zulick/serpvet-{gateway,app,nli-scorer,camoufox-reader}`,
  compose project `serpvet`, deploy variables `SERPVET_VERSION`, `SERPVET_REGISTRY` and `SERPVET_TOKEN`. The Tavily-compatible
  `/search` extension key is now `serpvet`, and guard records use the schema id `serpvet.guard/1`.
- **Releases tag themselves:** merging a release PR to `main` tags the newest CHANGELOG version once CI passes and starts the
  release workflow (`tag-on-merge`).

## [0.1.0] - 2026-11-30

First public release.

### Added
- **One search layer.** `search` puts Google and the open engines in one list, links first, with no AI Overview and no
  ads. Every page appears once, with its rank on each engine, a fused rank (reciprocal-rank fusion), how many engines
  found it and how many independent indexes that is (several routes to Google count once, as do DuckDuckGo and Bing).
- **Capture tags on every result:** device (`desktop`, `mobile`, `tablet`), location, language, session
  (`signed_out`, `signed_in`) and time. Every engine reports its state (`results`, `zero_results`, `failed`), its route,
  how the device was produced (`browser_emulation` or `api_setting`) and cache age; engines that cannot honour a request
  are listed in `left_out` with the reason, and the answer counts coverage.
- **Source status kept apart from the error code.** A failed `read` / `read_page` returns the source's `http_status`
  beside `page_http_error`. `page_changes` reports `page_gone` only for 404 or 410, `blocked_now` for 401, 403, 429 or
  451, and `unreachable_now` otherwise, so a page that is briefly down is never reported as removed.
- **Mobile and tablet Google results** from the free browser route (Firefox for Android user agent and viewport) or a
  SerpApi key. The Google parser reads mobile layouts.
- **Signed-in vs signed-out Google results,** off by default: a dedicated account's cookies on the browser route, a
  check that the page really is signed in, a daily cap and a pause when the session expires.
- **A SERP store** (SQLite, built into Node) for saved searches, keyed by their conditions, with history and
  side-by-side comparison of devices and sessions.
- **`serp`:** capture a query under several devices and sessions in one call, compare saved captures, look back at a
  query's history, and read the AI Overview, its cited sources, People Also Ask and other blocks.
- **`track`:** search-visibility tracking over time for a site and its competitors (visibility, share of voice, AI
  Overview citation share), by device, plus page-change checks for cited sources.
- **`research`, `verify` and `export`:** answers where every claim quotes a saved, SHA-256-hashed WARC copy of its
  source; quotes re-checked against the saved and live page with an NLI support score; exports as Markdown, JSON,
  Word, or a package with an Ed25519-signed manifest that anyone can verify offline.
- **`read` and `crawl`:** a reading ladder (native fetch, Firefox-based browser, optional Firecrawl) for pages, PDFs and
  images; site crawls, site maps and vehicle listings through the crawlee-server image.
- **Nine core tools** over MCP and HTTP, one token per client with per-tool grants and daily limits, OAuth 2.1 for
  remote MCP clients, self-service sign-up by invite, and a Tavily-compatible `POST /search`.
- **A web app** with a links-first search page, live research progress and a re-check button on every citation.
- **Release images** for every service (multi-arch where supported) with an SBOM and provenance.
- **Guides:** a quickstart for other projects, search and SERPs, tracking, the evidence format, deployment, architecture
  and design decisions, and evaluations.

### Security
- SSRF protection on every hop, including browser redirects and sub-resources; read-only, capability-dropped
  containers; tokens stored only as SHA-256 hashes; metadata-only logs and traces.
