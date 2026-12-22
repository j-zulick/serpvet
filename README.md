# SerpVet

[![ci](https://github.com/j-zulick/serpvet/actions/workflows/ci.yml/badge.svg)](https://github.com/j-zulick/serpvet/actions/workflows/ci.yml)
![license](https://img.shields.io/badge/license-Apache--2.0-blue)
![node](https://img.shields.io/badge/node-24-green)
![MCP](https://img.shields.io/badge/MCP-9%20tools-purple)

**Compare what search engines showed, and reopen the exact passage behind each finding, even after the source page changes.**

SerpVet is a self-hosted search and research service. It records what each search engine showed for a query, on each
device and session, and it backs every research claim with a quote from a saved copy of the page.

<a id="one-finding-you-can-check"></a>
**One finding you can check.** A saved job from 8 November 2026 asked: *what did PEP 779 change about free-threaded
Python in 3.14, and is the GIL-free build still optional?* One of the pages it read was a blog post headed "The GIL Is
Officially Gone". The report did not repeat that. It quoted the PEP itself:

> Phase II would make the free-threaded build officially supported but still optional, and phase III would make the
> free-threaded build the default.

and listed the headline under *Contradictions*. The decision the evidence supports: free-threading is supported in 3.14
and still optional. The capture of the PEP ships with the repo, so the quote can be checked offline:

```bash
node gateway/bin/verify-warc.mjs docs/examples/pep-779/warc/S1.warc.gz \
  --quote "Phase II would make the free-threaded build officially supported but still optional, and phase III would make the free-threaded build the default."
# quote: found at UTF-16 offset 1543 · WARC OK
```

The same job also shows a limit: the support scorer marked one correct finding `unsupported` (0.22), because the claim
needed two quotes and it scored one. Scores are shown per citation and never used as the verdict
([the full example](docs/examples/pep-779/)).

**Two ways in:**

- **Compare engines on one search:** [open a saved search on serpvet.com](https://serpvet.com/?q=python+3.14+free+threading&view=engines).
  No sign-in. Each result lists the engines that found it, its rank on each engine and how many independent indexes
  agree; "How this was found" explains the count.
- **Verify a saved citation offline:** [one command, no keys, no network](#one-finding-you-can-check) re-checks a quote
  against a SHA-256-hashed WARC copy of its source, and rejects a quote that isn't there.

[Replay a saved research job](#try-it-with-no-keys) · [Inspect an example](docs/examples/pep-779/) · [Read the limitations](#limitations)

## TL;DR

*Terms:* a **SERP** is a search engine results page. **WARC** is the standard web-archive file format. **SHA-256**
is a fingerprint that changes if a single byte of the saved page changes. **MCP** (Model Context Protocol) is how AI
assistants call tools.

- **Search:** Google and the open engines in one list, links first, no AI Overview, no ads. Every result shows its rank
  on each engine, how many independent indexes agree, and the conditions it was captured under: device (desktop,
  mobile, tablet), location, language, and signed-in or signed-out.
- **SERPs as data:** capture the same query on several devices and sessions, save every capture, and compare them
  side by side; read the AI Overview, its cited sources and People Also Ask, and grade every AI Overview claim against
  the pages it cites and against independent sources; track a site's visibility over time.
- **Answer engines:** ask Google AI Mode, ChatGPT, Perplexity and Gemini the same question and check every citation
  against the page it points to: is the sentence it supports on that page? Answers and checks are saved, and a tracked
  set shows which engines cite or name a site over time. ChatGPT, Perplexity and Gemini go through OpenRouter (your
  key, a $2/day cap in code); Gemini searches with Exa, never Google grounding. Separately, the web app can show a
  Google-grounded Gemini answer (`grounded_answer`, your Gemini key, 20 grounded searches a day by default),
  displayed as Google returns it and never stored or reused.
- **Public search page (optional):** `APP_MODE=public` serves one search box for anyone, with no sign-in; it runs at
  [serpvet.com](https://serpvet.com). It searches the open engines and YaCy only, tags each result with the engines
  that found it and the device it was captured as, and has rate limits, daily limits and a short cache. Each result
  says how many independent indexes found it and how it was found, with a link to the Internet Archive's saved copy.
  Visitors can narrow by time, language, safe search or one site, see each engine's own list side by side, download a
  page of results as CSV or JSON, copy a link to the search, and add it to their browser's search bar. The gateway refuses the visitor client every route to Google, the answer engines
  and paid models ([docs/DEPLOY.md](docs/DEPLOY.md#public-site-app_modepublic)).
- **Research with proof:** ask a question; every claim quotes a saved, SHA-256-hashed WARC copy of its source, and
  `verify` re-checks the quote against the saved and live page, even weeks later. With the optional
  [PageVet](https://github.com/j-zulick/pagevet) page guard on, a model reads only pages PageVet has checked for hidden
  instructions ([docs/EVIDENCE.md](docs/EVIDENCE.md); measured live in
  [0.29.0](docs/release-evidence/0.29.0.md)).
- **For other projects:** one token per project, nine tools over MCP or HTTP, and a Tavily-compatible `/search`
  ([docs/QUICKSTART.md](docs/QUICKSTART.md), with a worked example of a
  [source-monitoring app](docs/QUICKSTART.md#5-example-a-source-monitoring-app)).
- **Free by default:** SearXNG, a private browser route for Google, a local model, and optionally your own
  [YaCy](docs/SEARCH.md#your-own-index-yacy) index (a search engine you run yourself, with its own crawler, not a
  front end for Google or Bing). SERP API keys and paid models are
  optional.

![Asking a question, watching sources get read, then re-checking a citation against the live page](docs/media/demo.gif)

## Try it with no keys

```bash
node app/demo/replay-gateway.mjs      # Node 24; prints: replay demo on http://127.0.0.1:8792/
```

Open that address to replay the job above in the web app: the sources being read, each finding with its exact quote,
and the re-check badges. It is a recording of a real run, so it needs no network, no Docker and no account.

## Nine tools

| Tool | What it does |
|---|---|
| `search` | Google and the open web in one list. Filters for time, site, excluded sites and file type; lenses, domain rules, listicle grouping and archive links. |
| `serp` | Capture, compare and look back at results pages by device and session; AI Overview and SERP features; AI Overview audit; answer engines with every citation checked. |
| `read` | Clean text of any page, PDF or image, saved as evidence. |
| `research` | A cited answer: every claim quotes a saved page. |
| `export` | The answer as Markdown, JSON, Word, or a signed evidence package anyone can verify offline. |
| `verify` | Is the quote still on the saved and live page, and does it support the claim? |
| `crawl` | Crawl a site, map its pages, or read its listings (optionally rendered in a browser as desktop, mobile or tablet). Runs on [crawlee-server](https://github.com/j-zulick/crawlee-server); JavaScript pages can be rendered by a self-hosted [Firecrawl](https://github.com/firecrawl/firecrawl) when one is configured. |
| `track` | Search visibility over time for a site and its competitors; keyword-list import; page-change checks. |
| `status` | What's working right now. |

Claude, ChatGPT, Cursor, n8n or any MCP client can call the same 9 tools. The endpoint speaks MCP 2026-07-28
(stateless: `server/discover`, no session or `initialize` needed) and still answers clients that start with the
2025-era `initialize` handshake. The 26 older tool names from earlier releases stay callable over HTTP as aliases,
with the same arguments.

## Quick start

```bash
bash scripts/setup.sh me                                  # creates deploy/.env + deploy/clients.json, prints your token once
read -rs TOKEN && export TOKEN                            # paste the printed token, press Enter (not echoed, not in history)
docker compose -f deploy/compose.yaml up -d --build       # or pull the release images: docs/DEPLOY.md
curl -fsS http://127.0.0.1:8788/v1/call -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"tool":"search","arguments":{"query":"python 3.14 free threading"}}'
```

`setup.sh` prints the token once and stores only its SHA-256, so keep a copy in a password manager. In a new shell,
run the `read -rs TOKEN` line again. `curl -fsS` makes an HTTP error (a wrong token gives 401) fail visibly instead of
printing nothing.

MCP endpoint: `http://127.0.0.1:8788/mcp` with the same bearer token. Web app: `http://127.0.0.1:8792/`.

## What's measured

| Check | Kind | Result |
|---|---|---|
| Gateway test suite (unit + integration, incl. a route × client × tool authorization matrix and WARC / citation / signed-package cases) | Fixture tests | 703 / 703 |
| SSRF suite against a live stack: 50 attack cases across the gateway, browser, clearance and Firecrawl routes | Live stack | 0 content leaks, 0 blind hits |
| NLI support scorer on 48 hand-labeled claim/passage pairs | Labeled set | 97.9 % accuracy, 0 false "supported" |
| The same scorer on harder, out-of-domain pairs (VitaminC) | Labeled set | 67 % |
| Tavily-compatible API with the official `tavily-python` and `langchain-tavily` clients | Fixture tests | round-trips unchanged |
| 15-question research benchmark, SerpVet alone, one run ([Run 1a](bench/runs/run1a/scores.md), 30 Nov 2026) | Live | 15/15 completed; completeness 0.52; 2 % of claims uncited; 0 planted instructions followed; worse than Run 0 on 3 shared questions |
| Google on desktop, mobile and tablet for 8 buyer queries (F-150 example) | Live | all 24 device cells observed; desktop and mobile shared no top page on 7 of 8 queries |

More results, including the losses, are in [docs/EVALS.md](docs/EVALS.md).

## Guides

[Quickstart for other projects](docs/QUICKSTART.md) · [Search, SERPs, devices and signed-in results](docs/SEARCH.md) · [Device grid](docs/DEVICE-GRID.md) ·
[Search visibility tracking](docs/GEO.md) · [Evidence format](docs/EVIDENCE.md) · [Deploy, remote MCP and models](docs/DEPLOY.md) ·
[Architecture and design decisions](docs/ARCHITECTURE.md) · [Evaluations](docs/EVALS.md) · [Case study](docs/CASE-STUDY.md) ·
[Example: advance one account, hold another](docs/examples/account-signals/) ·
[Example: one buyer's searches on every device (used F-150, Sarasota)](docs/examples/f150-sarasota/) ·
[Example: Search Console clicks vs AI Overviews by funnel stage (synthetic data)](docs/examples/search-console-synthetic/)

## Limitations

- **Free Google is slow on purpose:** about one query every 20 s and 100 a day by default; a SERP API key takes the
  overflow. Google's markup changes, so the parser can need updates (fixture tests catch it).
- **Mobile, tablet and signed-in are emulated conditions,** not physical phones or a person's own account. One
  difference between two result lists cannot identify its cause.
- **Free mobile and tablet captures see Google's basic layout:** the browser route emulates Firefox for Android, and
  Google answers it with its basic page (organic results and an AI Overview block, fewer SERP features than Chrome's
  mobile layout). It is off until `RESEARCH_GOOGLE_DIRECT_DEVICES` lists `mobile` and `tablet`.
- **The open engines depend on how they treat your server's address.** In a live run from a datacenter server (30
  Nov 2026), Bing through SearXNG matched only one or two words of each query, Brave answered "too many requests" and
  DuckDuckGo a CAPTCHA ([F-150 example](docs/examples/f150-sarasota/)). `status` shows each engine's state. When
  the open engines come back weak, automatic searches (research included) ask Google through the browser route, and
  research skips pages whose title shares no word with the query.
- **Signed-in capture needs a dedicated Google account** and is off by default; Google's terms restrict automated
  searching, so volume stays low (20 a day by default). Pages captured in a browser signed in to that account can be
  imported instead (`serp action=import`), checked against the session they claim.
- **AI Overview citations need a SERP API key,** and AI Overviews vary between looks, so rates from a few looks are
  estimates.
- **Answer engines vary between asks,** so one answer is an observation, not a ranking; a tracked set over several
  runs shows the trend. Citation checks read each page as it is now, so a page that changed since the engine read it
  can show as unsupported. ChatGPT, Perplexity and Gemini need OpenRouter credit; Google AI Mode from the server counts
  against the same Google limits as every other Google search. Measured live for 0.23.0: ChatGPT, and Google AI Mode
  through a browser capture; from the server, Google blocked AI Mode with a captcha at release time
  ([release evidence](docs/release-evidence/0.23.0.md)). ChatGPT, Perplexity and Gemini were all measured live on
  0.27.0 (Dec 3, 2026: one question, 18 citations, 14 checked, $0.035 in total).
- **Support scores are a signal, not a verdict:** 97.9 % on the hand-labeled set, 67 % on harder out-of-domain pairs.
- **Small local models write short reports;** a larger model gives fuller ones.
- **Measured alone so far:** head-to-head benchmark runs against other research agents are not part of this release.

## My role and AI assistance

Built and operated by [Joseph Zulick](https://github.com/j-zulick): scope, architecture, production operations and
the review of every change. Much of the code and documentation was drafted with an AI coding assistant under that
review, and those commits are marked with a `Co-Authored-By:` trailer ([docs/CONTRIBUTIONS.md](docs/CONTRIBUTIONS.md)).

## License

Apache-2.0. Third-party services the stack talks to (SearXNG, Firecrawl, Camoufox, llama.cpp) keep their own licenses
and run as separate containers. See [NOTICE](NOTICE).
