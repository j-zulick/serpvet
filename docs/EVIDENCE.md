# Evidence and citation verification

## What gets stored per read

| Field | Meaning |
|---|---|
| `urls.requested`, `urls.final` | What was asked for and where redirects ended. |
| `captured_at`, `renderer` | When the page was read, and by which tier (native / firecrawl / camoufox). |
| `hashes.cleaned_text_sha256` | Hash of the exact text the agent read. |
| WARC/1.1 file | `warcinfo` + `response` (native HTTP) or `resource` (rendered DOM) + `conversion` (cleaned text) + `metadata`, gzip per record, SHA-256 block and payload digests. Readable by standard tools such as `warcio`. |

## Guarding pages before a model reads them

Pages are untrusted: a page can carry text aimed at an AI model (indirect prompt injection), often in channels a
person never sees. When `RESEARCH_PAGEVET_URL` points at a PageVet server (`pagevet-serve`, loopback by default), the
gateway sends each page to its `POST /guard` before any model reads it and hands the model only the guard's cleaned
text: the text a person sees, with hidden channels dropped and instruction-like paragraphs replaced by a marker.
PageVet is deterministic (no model, no key). Off by default; with the variable unset nothing changes. Use
PageVet 0.5.0 or later: earlier versions refuse a request that carries both `url` and `html`. The gateway also
accepts the older answer shapes (`removed` as counts per channel, `max_severity: null`). In the Komodo stack, add
`pagevet` to `COMPOSE_PROFILES` and set `RESEARCH_PAGEVET_URL=http://pagevet:8790`: the `pagevet` service (PageVet 1.0.5,
pinned) runs read-only with no published port, on an internal network the gateway shares and nothing else reaches. In the stack file the guard is required by default (`RESEARCH_PAGEVET_REQUIRED=true`): a page PageVet can't check is
kept out of model context and listed as `guard_unavailable`; set it to `false` to fail open.

| Where page text reaches a model | What the model gets with the guard on |
|---|---|
| Research job synthesis (`research`, `research_start`) | Each source's cleaned text. The evidence record's `text` is that cleaned text, so quotes are checked against what the model read. |
| `analyze_page` / `ask_saved_page` | The cleaned page. The saved snapshot is the cleaned one, so follow-ups read it too. |
| AI Overview audit (NLI scorer and blind judge) | Passages from the cleaned text. Exact and word-overlap matching still use the page as read. |
| `verify_citation` support scorer | The cited quote, which comes from the cleaned evidence text. With `RESEARCH_PAGEVET_REQUIRED=true`, an unguarded source is not scored. |

`read_page`, `read`, `search_and_read` and crawls return pages as read, unchanged: they hand text to the caller, and
the caller decides what reads it.

What is sent: the bytes the server sent (`input: raw_html` or `raw_text`) when the plain HTTP reader kept them. Pages
that only exist as rendered text (browser, Firecrawl markdown, Byparr, PDF/OCR) are sent as that text and marked
`input: rendered_text`.

Decisions:

- `allowed: true`: the model reads the guard's `text`.
- `allowed: false`: the page is kept out of model context. Research jobs record it as a failure with
  `stage: guard`, `status: guard_blocked` and the finding kinds and ids; `analyze_page` answers `guard_blocked` with
  the same list in `guard_findings`.
- Guard down, timed out, or an answer that fails the schema (`guard_response_invalid`; never trusted):
  with `RESEARCH_PAGEVET_REQUIRED=false` (the gateway's default when the variable is unset; the Komodo stack file sets `true`) the page goes through as read, marked `guard.status: unavailable`
  with the reason; with `true` it is kept out (`guard_unavailable`).

Stored with each research evidence record when the guard ran (`guard`, schema `serpvet.guard/1`):

| Field | Meaning |
|---|---|
| `status`, `allowed`, `reason` | `ok`, `blocked` or `unavailable`, and why |
| `input`, `final_url`, `fetched_at`, `guarded_at` | what was sent, where the read ended and when |
| `findings`, `max_severity`, `removed`, `finding_refs` | counts and the first 20 finding ids / kinds / severities |
| `model_text_sha256` (also `hashes.model_text_sha256`) | SHA-256 of the exact evidence text handed to the model (equal to `hashes.cleaned_utf8_sha256`; synthesis may still cut each source to fit its input budget) |
| `receipt_json`, `receipt_sha256` | PageVet's receipt, stored verbatim as a JSON string (up to 32 KiB; larger ones keep only the hash, `receipt_dropped: too_large`) |

Report sources and `analyze_page` answers carry a short `guard` summary (`status`, `allowed`, `findings`,
`max_severity`, `input`). The WARC `conversion` record holds the cleaned text and the `response` record the raw bytes,
so `verify_citation` and signed packages verify as before. `page_changes` and live `verify_citation` re-read a guarded
source through the guard too, so like is compared with like. `research_status` shows `pagevet: { enabled, required,
policy }`, never the URL.

**To confirm:** the gateway expects PageVet's `/guard` answer as `{ allowed, text, findings[], removed?, receipt? }`.
The exact field names of PageVet's HTTP response have not been checked against a running server yet; confirm them
with one live call. The whole mapping is one function, `mapGuardResponse()` in `gateway/src/read/pagevet-guard.mjs`.

## Citation rules

The synthesizer must copy each quote character for character: 20–300 characters, with no ellipses. The gateway
locates each quote in the stored text and records its position in four units: UTF-16, code point, UTF-8 byte and
paragraph. That way any client can highlight it.

- A quote that isn't found is rejected.
- A finding with no valid citation is moved to `unsupported`.
- Semantic support is marked `unreviewed` unless a scorer is configured.

## `verify_citation`

| Check | Result |
|---|---|
| Integrity | The cleaned-text hash matches, the WARC digests are valid, and the WARC matches the evidence record. |
| Quote | `present_at_locator`, `moved` (with its new position) or `missing` |
| Drift (with `check_live=true`) | `unchanged`, `changed_quote_present`, `quote_removed`, `extraction_changed`, `page_gone`, `blocked_now`, `unreachable_now`, `not_checked` |
| Support | NLI verdict (entailment / neutral / contradiction with probabilities). An optional tie-break (a local LLM, or [Jev](#a-second-check-with-jev-optional)) runs only for borderline scores. |
| Availability | Whether the passage can still be retrieved live, from the local snapshot, or from a Wayback copy. |

## A second check with Jev (optional)

When the NLI scorer is unsure, the gateway can ask Jev, TypeSafe's decision model on OpenRouter, two yes/no questions:
does the passage support the claim, and does it contradict it? It is billed and off by default.

| Setting | Default | |
|---|---|---|
| `RESEARCH_SUPPORT_JEV_ENABLED` | `false` | Only `true` turns it on. It needs `RESEARCH_SUPPORT_NLI_URL` and `OPENROUTER_API_KEY`, and can't be combined with `RESEARCH_SUPPORT_LLM_URL`; otherwise the gateway refuses to start. |
| `RESEARCH_SUPPORT_JEV_DAILY_USD` | `0` | Spend cap per UTC day, kept across restarts (2 at most). At 0 it is never called. |
| `RESEARCH_SUPPORT_JEV_CALLERS` | `citations` | Any of `citations` (`verify_citation`), `ai_overviews` (the audit) and `answers` (answer-engine citations), comma-separated. They share the cap. |
| `RESEARCH_SUPPORT_UNSURE_RANGE` | empty | Which NLI results count as unsure, for Jev or the local LLM. Empty: the scorer's own `needs_llm`. `lo,hi` (for example `0.30,0.70`, 0 to 1): the gateway reads the scorer's scores with the scorer's rule, unsure when the larger of entailment and contradiction is in the range, or when a partial verdict has a part whose entailment is in it. An invalid value, or a range without `RESEARCH_SUPPORT_NLI_URL`, stops the gateway from starting. |

- **What leaves your server:** the claim and the cited passage, sent to OpenRouter. A passage over 4,000 characters (or
  a claim over 1,000) is not sent.
- **When it can't answer** (an error, a timeout, an unclear answer, the cap), the NLI verdict stands. It never retries.
- **When it decides,** `method` ends in `->jev:typesafe/jev-1.14`. The same question is answered from a saved result
  (hashes and probabilities only). `research_status` shows `support_jev`: the model, calls and spend today, and
  `since_start`: how often it was asked since the gateway started, how many answers came from saved results, how often it
  changed or agreed with the NLI verdict, and why the NLI verdict was kept (`cap`, `no_answer` for a timeout or an
  error, `bad_answer`, `other_model`, `both`, `partial_kept`, `too_long`, `nothing_to_check`, `error`).
- **To turn it off,** set `RESEARCH_SUPPORT_JEV_ENABLED=false` and restart the gateway.

Jev's accuracy on SerpVet's claims has not been measured.

## Wayback (opt-in)

`research_archive` asks the Internet Archive's Save Page Now API to capture the cited URLs. It is off by default
because Wayback copies are public. It has to be enabled on the server (`RESEARCH_WAYBACK=on` plus archive.org keys)
and then requested per report. Daily caps and polling limits apply.

## Signed packages

`research_export format=package` returns one `.tar` (base64 over the API; a download in the web app):

| File | |
|---|---|
| `report.json`, `report.md` | the report (JSON carries `report_sha256`) |
| `evidence/S<n>.json` | each source's evidence record: URLs, capture time, renderer, SHA-256 of the exact text read |
| `warc/S<n>.warc.gz` | the WARC/1.1 capture of that text |
| `signer.pub.pem`, `README.txt` | the signer's public key and verification instructions |
| `MANIFEST.json`, `MANIFEST.sig` | SHA-256 and size of every file, signed with Ed25519 |

The server needs `RESEARCH_SIGNING_KEY_FILE` (an Ed25519 PKCS#8 PEM; `openssl genpkey -algorithm ed25519`). Without
it the export is refused with `signing_not_configured`; there are no unsigned packages.

```bash
node gateway/bin/verify-package.mjs report.tar publisher.pub.pem   # PACKAGE OK / PACKAGE FAILED
tar -xf report.tar                                                 # it is a plain ustar archive
```

The verifier checks the signature, every hash, missing and unlisted files, and every WARC's digests. Without a key
argument it uses the package's own key, which proves integrity but not identity, so it prints the key fingerprint to
compare with the publisher's.
