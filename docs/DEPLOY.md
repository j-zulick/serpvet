# Deploying a release

Every release tag publishes ready-built images to GHCR, one per service, so a deploy pulls them instead of
building:

| Image | Platforms |
|---|---|
| `ghcr.io/j-zulick/serpvet-gateway` | amd64, arm64 |
| `ghcr.io/j-zulick/serpvet-app` | amd64, arm64 |
| `ghcr.io/j-zulick/crawlee-server` (the crawler, published from its own repo) | amd64, arm64 |
| `ghcr.io/j-zulick/serpvet-nli-scorer` | amd64 |
| `ghcr.io/j-zulick/serpvet-camoufox-reader` | amd64 |

Each image carries an SPDX SBOM and SLSA provenance (BuildKit `mode=max`). Once the repository is public, it also
gets a GitHub artifact attestation (`gh attestation verify oci://… --owner j-zulick`).

## First install

```bash
git clone https://github.com/j-zulick/serpvet && cd serpvet
V=$(git describe --tags --abbrev=0 --exclude '*-rc.*') && git checkout -q "$V"   # the latest release tag
bash scripts/setup.sh you                        # .env, clients.json, app and crawl tokens
echo "SERPVET_VERSION=${V#v}" >> deploy/.env     # use the released images for that tag
docker login ghcr.io                             # only while the packages are private (token with read:packages)
cd deploy && docker compose pull && docker compose up -d --no-build
```

Optional profiles can be added to both commands:

| Profile | Adds |
|---|---|
| `--profile local-llm` | llama.cpp |
| `--profile crawl` | Crawlee crawler; also set `CRAWLEE_URL=http://crawlee:8794` |
| `--profile observability` | Jaeger; also set `RESEARCH_OTLP_ENDPOINT=http://jaeger:4318` |

## Upgrade and rollback

```bash
NEW=X.Y.Z; OLD=$(sed -n 's/^SERPVET_VERSION=//p' deploy/.env)   # X.Y.Z: the release to move to
sed -i "s/^SERPVET_VERSION=.*/SERPVET_VERSION=$NEW/" deploy/.env
cd deploy && docker compose pull && docker compose up -d --no-build      # upgrade
sed -i "s/^SERPVET_VERSION=.*/SERPVET_VERSION=$OLD/" .env && docker compose up -d --no-build          # roll back (still in deploy/)
```

State lives in the `gateway-state` volume: jobs.db, evidence and WARC files. It is untouched by image changes.
Back it up with `scripts/deploy.sh`, which saves a copy before every upgrade.

## Publishing a release

1. Bump every version field and add the CHANGELOG entry (`## [X.Y.Z] - YYYY-MM-DD`, Keep a Changelog).
2. Check: `scripts/check-local.sh` (the release check among others) and
   `node scripts/check-release-numbering.mjs --next X.Y.Z --tags` must both pass, and CI on `main` must be green.
3. Merge the release PR. Once CI passes on `main`, the `tag-on-merge` workflow tags that commit `vX.Y.Z` (the newest
   CHANGELOG version, if it has no tag yet) and starts the `release` workflow. You can also push the tag yourself.
   The `release` workflow builds every service image (multi-arch where supported) with an SBOM and provenance, pushes
   it to GHCR as `X.Y.Z`, `X.Y` and `latest` (`latest` is skipped for `-rc.N` pre-releases), and creates the GitHub
   release titled `vX.Y.Z` with the CHANGELOG section as its notes. A release created this way does not start the
   `deploy` workflow on its own (GitHub doesn't let one workflow's token trigger another), so run step 4 or
   Actions › deploy.
4. Deploy with `bash scripts/deploy.sh --check --version X.Y.Z`, then `--go` (below).

## Deploying from GitHub Actions

The `deploy` workflow runs `scripts/deploy.sh` on the server over SSH: automatically when a release is published, or
by hand (Actions › deploy › Run workflow, with `check` or `go`). It needs five repository secrets (`DEPLOY_HOST`,
`DEPLOY_USER`, `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`, `DEPLOY_DIR`) and an environment named `production`; add
required reviewers there to approve each deploy with one click. Use a limited user in the `docker` group with its own
key, never root. Without the secrets the job stops and names what's missing.

## Deploying with Komodo (no terminal)

[Komodo](https://komo.do) runs compose stacks on your servers from a web UI. The project's own live deployment runs
this way: the stack was created once for 0.2.0, and every release after it went live by changing a version number in Komodo,
with no SSH session.

| Step | Where | What |
|---|---|---|
| Secrets | Settings › Variables | `SERPVET_SEARXNG_SECRET`, `SERPVET_OPENROUTER_API_KEY` as secret variables (write-only in the UI) |
| Stack | Stacks › New Stack, Git or UI defined | [`deploy/komodo/serpvet.stack.yaml`](../deploy/komodo/serpvet.stack.yaml) (the file the live stack runs) |
| Environment | Stack › Environment | `SEARXNG_SECRET=[[SERPVET_SEARXNG_SECRET]]`, `OPENROUTER_API_KEY=[[SERPVET_OPENROUTER_API_KEY]]`, and your server's paths (`SERPVET_SECRETS_DIR`, …; listed at the top of the file) |
| Deploy | Stack › Deploy | Komodo pulls the public images and starts them; the gateway and app show **healthy** when `/healthz` answers |
| Upgrade | edit the three image versions, Deploy | done when both read healthy and `status` reports the new version |
| Roll back | put the previous versions back, Deploy | state stays in the `gateway-state` volume |

How the pieces fit:

- **Release on merge.** A merged release pull request is tagged by the `tag-on-merge` workflow once CI passes; the
  `release` workflow builds and publishes the images. Komodo only ever pulls published, public images.
- **Secrets stay in Komodo.** The compose file holds names (`${OPENROUTER_API_KEY:?…}`); Komodo fills them from secret
  variables at deploy time. Nothing secret is in the repository, the stack file or a chat.
- **The repository files are the deployed files.** Everything specific to one server (directories, internal addresses,
  allowed host names) comes from the stack's Environment, so the stack files in `deploy/komodo/` are exactly what the
  live stacks run, with no private value in git.
- **One-off jobs as a second stack.** [`deploy/komodo/serpvet-ops.stack.yaml`](../deploy/komodo/serpvet-ops.stack.yaml)
  runs one job per deploy (`JOB=check`, `auto`, `study`, `import`, `compare3`, … in
  [`bench/ops_jobs.py`](../bench/ops_jobs.py)) on the same Docker network (`serpvet_research`), with a client token
  that has only the tools it needs. Its output goes to a mounted folder; Komodo keeps the log. `JOB=guard` prints the
  page guard's status and the guard records of one research job's pages; `JOB=grounded` makes one grounded answer
  and prints only its status and counts (set `BENCH_PAID_TOOLS=grounded_answer` on the ops stack once, so the bench
  client gets that paid tool; the gateway's daily grounding cap still applies). `JOB=aicited` writes the pages
  Google's AI Overview cites for each topic in `QUERIES` (one Google search a topic, no answer engine, no grounded
  answer) as JSON files under `SERPVET_EXPORTS_DIR/EXPORT_NAME`, owned by `EXPORT_OWNER`, for another tool to read. The
  cited pages come only from a SERP API route (`RESEARCH_GOOGLE_SERPAPI_KEY` or `RESEARCH_GOOGLE_SERPER_KEY`); on the
  free browser route a file records whether an AI Overview showed and says the sources were `not_available_on_this_route`.
  `JOB=gsc` sends the synthetic Search Console and Bing exports in `docs/examples/search-console-synthetic` through
  `track` and fails unless each gives its known totals (no Google call, nothing stored; the bench client gets `track`).
- **Scheduled checks with alerts.** A copy of the ops stack with a fixed Environment (`JOB=engines` daily,
  `JOB=drift` weekly) run by a scheduled Komodo Procedure. With `ALERT_WEBHOOK` set (an n8n webhook that emails you,
  for example), an engine that fails, a query whose results changed, or any job that stops with an error is POSTed
  as JSON (`source`, `job`, `status`, `summary`, `at`, `out` plus details); a job error, or a job that ends
  without the success it states (a refused call, a failed capture, a child script that observed nothing), also exits 1,
  so the Procedure run fails. When `JOB=drift` finds a
  change or `JOB=engines` a failing engine, the run exits 1 only if the alert was not delivered. A question
  drift could not measure, an empty answer included, also fails the run. `JOB=drift` compares
  each question's top 10 with the week before on one engine, `DRIFT_ENGINE` (default `yahoo`), so a Google CAPTCHA doesn't
  stop it. It does not watch Google's rankings or its AI Overview. The next run compares with the pages in earlier runs'
  `drift.json`, so keep the results folder. A list from today or older than 35 days is not used.
  `DRIFT_ENGINE=google` watches Google and its AI Overview instead. It asks at most
  `DRIFT_PER_RUN` questions a week (default 4 there, all on the other engines) and takes a longer list in turns. Those captures send no location, so for place-dependent queries Google picks one per request:
  listing pages for different towns can make two captures minutes apart share no page (seen live for
  "f-150 lariat fx4 for sale florida"). Read a low overlap on such queries as location churn, not a ranking change.
- **A daily public-site check.** A third copy of the ops stack with a fixed Environment (`JOB=site`, `REF=main`,
  `SITE_URL=https://your.host`, `ALERT_WEBHOOK`) and a scheduled Procedure (once a day, at a quiet hour) runs the
  public site's full acceptance check against the public address:
  - **What it checks:** the pages (`/`, `/about`, `/privacy`, `/terms`) and `/healthz` answer; a search returns results
    from the open engines and YaCy, tagged with engines and device; an identical repeat comes from the cache; the
    signed-in app's routes answer 404; the visitor limits hold (a cached repeat costs no daily search, a fresh search
    costs one, and the app itself refuses request 31 in a minute with `Retry-After`); the signed-in app and the
    gateway are healthy; and the visitor's own token is refused by the gateway on every route to Google, the answer
    engines and paid models.
  - **When something is wrong:** the job reports `status: failed`, POSTs a `failing` alert to `ALERT_WEBHOOK` whose
    `summary` names the parts that failed (for example `SerpVet site check failed: limits, signed_in`), and exits 1.
    The alert is what reports the failure: Komodo marks the Procedure's deploy successful once the container starts,
    whatever the job's exit code. A job that cannot run at all (a missing token, an unreachable gateway) alerts
    `error` and also exits 1.
  - **Behind a proxy:** the job waits a fresh minute before the limit checks (the proxy sets `X-Real-IP`, so the
    job's own earlier requests count), and a `429` that is not the app's own JSON is reported as `refused_by: proxy`.
    Keep the proxy's `limit_req` for `/api/` at or above `APP_SITE_PER_MINUTE`.
  - **Testing the alert:** run the same stack once with `SITE_URL` pointing at a path that doesn't exist
    (`https://your.host/forced-failure-check`). Every page answers 404, so the job fails, sends one `failing` alert
    naming `pages` (the limit checks fail too, since they also go to the missing path) and exits 1. Put `SITE_URL`
    back afterwards.
  - **Timing:** each run makes about 40 requests to the site from the server's own address (one fresh search reaches
    the engines; the rest are pages, cached results and `/api/usage`). Schedule it away from other runs against the
    site, and never run two at once: they would share the per-minute allowance.
- **A second server over the private network.** An index you run yourself (YaCy) or a local model can sit on another
  server in the same private network; the stack reaches it by private address, and its ports stay closed to the
  internet.
- **Least privilege.** Give the automation user Write on this one stack only, not on the server.

## Deploying a version on the server

`scripts/deploy.sh` runs on the server, next to `deploy/`:

```bash
bash scripts/deploy.sh --check --version 0.1.0   # read-only: tools, files, image available, disk, what runs now
bash scripts/deploy.sh --go --version 0.1.0      # back up state, pull, start, wait for /healthz; rolls back by itself on failure
bash scripts/deploy.sh --rollback                # go back to the version that ran before the last --go
```

- Before `--go` changes anything, it saves the `gateway-state` volume to `deploy/backups/state-<time>.tgz`.
- If the new version doesn't answer `/healthz` with its version within two minutes, the previous version is started
  again automatically, and the script stops with what to do next.
- Restore a backup by hand: stop the gateway, then
  `docker run --rm -v serpvet_gateway-state:/state -v "$PWD/deploy/backups:/b" alpine sh -c 'rm -rf /state/* && tar xzf /b/state-<time>.tgz -C /state'`,
  then start it again.
- Upgrading from an older install keeps everything: research jobs, evidence and WARC files stay in the volume; GEO
  runs are imported into the new SERP store the first time each set is used (their `runs.jsonl` files are kept); older
  tool names keep working as aliases, so existing clients and connectors need no change. Set `RESEARCH_MCP_TOOLS=core`
  once every MCP client uses the nine core tools.

## Public site (`APP_MODE=public`)

The web app can also run as a public search page: one search box, no sign-in, results from the open engines and
YaCy with each result's engines (and rank on each) and capture device, plus About, Privacy and Terms pages. It is a
second app service next to your signed-in app, with its own gateway client.

- **What visitors can reach:** the pages, `/api/search` and `/api/usage`. Research jobs, AI Overview audits,
  grounded answers, page reads, plan previews and the device grid answer `404 not_available_on_public_site` and
  never reach the gateway. Searches always ask `engines: ["searxng", "yacy"]`, desktop, signed out.
  `/api/search` includes `off_topic_dropped: { "<engine>": <count> }` only when off-topic results were left out: YaCy rows
  that miss the query, or the rows that miss it from an open engine that mostly answered a different question.
- **Never Google, never paid calls:** the app's gateway client uses the `public` preset (`search`, `status`) and is
  listed in `RESEARCH_OPEN_ONLY_CLIENTS`, so the gateway itself refuses anything that would reach Google or spend money,
  even if the app were misconfigured ([SEARCH.md](SEARCH.md#sharing-per-client-and-per-user-limits)).
- **Limits:** about 30 requests a minute per visitor (`APP_SITE_PER_MINUTE`, then `429` with `Retry-After`) and a
  daily number of searches per visitor (`APP_DAILY_SEARCHES`, default 200 in this mode), both by IP address
  (`APP_TRUST_PROXY=true` behind nginx so `X-Real-IP` is used). Identical searches within `APP_SITE_CACHE_SECONDS`
  (default 600) are answered from memory and don't reach the engines.

Turning it on with the Komodo stack:

1. Create the client and its token: `node gateway/bin/clients.mjs add public-site --preset public --per-day 5000 --per-minute 60`,
   and save the printed token as `app-public.token` in `SERPVET_APP_SECRETS_DIR` (next to `app.token`).
2. In the stack's Environment: `RESEARCH_OPEN_ONLY_CLIENTS=public-site`, `RESEARCH_ANSWER_CLIENTS=` your own client ids,
   and `COMPOSE_PROFILES=public` (the `app-public` service is in the `public` profile, so it stays off until then).
3. Deploy. `app-public` listens on `127.0.0.1:8793`; point the public hostname's nginx server block at it with
   `proxy_set_header X-Real-IP $remote_addr;` (and `Host $host`, `X-Forwarded-Proto $scheme`, so `/opensearch.xml`
   names the right address; or set `APP_SITE_ORIGIN=https://your.host`). No login on this block; keep the signed-in
   app behind its own.
4. If the server block has its own `limit_req` for `/api/`, keep it at or above `APP_SITE_PER_MINUTE` per IP (for
   example `rate=60r/m burst=30`). A stricter proxy limit answers before the app does, with nginx's HTML `429` and no
   `Retry-After`, so visitors see a generic error instead of the site's "try again in N seconds".
5. Check it from the server: `JOB=site` with `SITE_URL=https://your.host`. Behind a proxy the job waits a fresh minute
   before the limit checks (`SITE_LIMIT_PAUSE`, default 61 s), and reports `refused_by: proxy` if something in front of
   the app refuses first.

An API hostname for other projects (for example `api.your.host` in front of the gateway) also needs adding to
`RESEARCH_ALLOWED_HOSTS`, or the gateway answers `403 Invalid Host`.

**A client for another app, without the token passing through anyone's hands.** On the ops stack, set
`OPERATOR_CLIENT=create`, `OPERATOR_CLIENT_ID`, `OPERATOR_CLIENT_TOOLS`, `OPERATOR_CLIENT_PER_DAY` (and optionally
`OPERATOR_CLIENT_PER_MINUTE`, `OPERATOR_CLIENT_TOOL_LIMITS` such as `search=200`) and deploy once. The
`make-operator-client` service backs up `clients.json`, adds the client and writes a random token only to
`SERPVET_SECRETS_DIR/<id>.token` (mode 600, root); the log shows the token's length and the file's path, never the
token. Then clear `OPERATOR_CLIENT` and redeploy the serpvet stack (the gateway reads `clients.json` at start).
`OPERATOR_CLIENT=update` with the same inputs changes an existing client's tools and limits instead (backup first, token
unchanged), with the same rule for paid tools. `OPERATOR_CLIENT=grant` adds the listed tools to an existing client and
keeps its other tools, limits and token (`grounded_answer` also counts as paid). `OPERATOR_CLIENT=list` prints each
client's id, tools and limits, never a token.
- **What the tools can spend:** `search` (default `sources: both`) puts Google next to the open engines, so it uses
  the shared Google budget but never money. `serp` and `track` can also ask the answer engines, which spend
  OpenRouter money and Google AI Mode calls; the service refuses them (and `geo_track_run`, `all`) unless
  `OPERATOR_CLIENT_PAID=yes`. With `RESEARCH_ANSWER_CLIENTS` unset, any client granted `serp` or `geo_track_run` may
  ask the answer engines, so list only the clients that should in `RESEARCH_ANSWER_CLIENTS`.
- **Limits:** cap the client's whole day with `OPERATOR_CLIENT_PER_DAY`, and a tool with `OPERATOR_CLIENT_TOOL_LIMITS`
  (limits count the tool the client calls, such as `search`, not the engines behind it).

## Remote MCP over OAuth 2.1

By default each client gets a static bearer token from `deploy/clients.json`. For a hosted, multi-user setup the
gateway can also act as an **OAuth 2.1 resource server**, following the MCP authorization spec (2025-06-18 onward, including 2026-07-28). Users
sign in through your existing identity provider, and MCP clients discover it on their own.

### What the gateway does

| Standard | What it means here |
|---|---|
| RFC 9728, Protected Resource Metadata | `GET /.well-known/oauth-protected-resource/mcp` (and the root form) returns the resource URI, the authorization server, the supported scopes and the signing algorithms. Public, no token. |
| RFC 6750 challenge | A request without a valid token gets `401` with `WWW-Authenticate: Bearer resource_metadata="…"`, which is how MCP clients find the metadata and start the sign-in. Bad tokens add `error="invalid_token"`. A missing tool grant adds `error="insufficient_scope"`. |
| RFC 9068, JWT access tokens | Signatures are verified with `node:crypto` against the issuer's JWKS. Allowed algorithms are RS256, PS256, ES256 and EdDSA; `none` and HMAC are refused. The JWKS is discovered through RFC 8414 or OIDC metadata, cached for 10 minutes, and refreshed at most once a minute when a token names an unknown key (key rotation). |
| RFC 8707, audience binding | The token's `aud` must include this resource's URI, so a token issued for another API is rejected. |
| Claims | `iss` must match exactly. `exp`, `nbf` and `iat` are checked with 60 s of clock skew, and `sub` is required. A header `typ` other than `at+jwt` or `JWT` is refused, so ID tokens can't be used. |

Static tokens keep working beside OAuth. OAuth is off unless `RESEARCH_OAUTH_ISSUER` is set.

### Scopes become tool grants

| Scope | Tools |
|---|---|
| `research:search` | `research_search`, `research_status`, `google_search`, `duckduckgo_search`, `research_profile_search`, `plan_research` |
| `research:read` | `read_page`, `search_and_read`, `analyze_page`, `ask_saved_page`, `read_evidence`, `map_site` |
| `research:jobs` | `research_start`, `research_progress`, `research_cancel`, `research_report`, `research_export` |
| `research:evidence` | `verify_citation`, `page_changes`, `research_archive` |
| `research:crawl` | `crawl_site`, `crawl_inventory` |

Each subject (`iss` + `sub`) gets a stable, opaque client id, `oauth-<20 hex>`. Research jobs are isolated per user
in the same way they are for static clients, and the subject itself is never logged.

### Setup

1. In your identity provider (Keycloak, Auth0, Microsoft Entra ID, Authentik, Okta, …):
   - create an API or resource whose identifier is the public MCP URL, for example `https://research.example.com/mcp`;
   - add the five scopes above;
   - allow your MCP clients to request them.
2. In `deploy/.env`:
   ```
   RESEARCH_OAUTH_ISSUER=https://auth.example.com/realms/research
   RESEARCH_OAUTH_AUDIENCE=https://research.example.com/mcp
   RESEARCH_ALLOWED_HOSTS=research.example.com
   ```
3. Put the gateway behind HTTPS (nginx, Caddy or a cloud load balancer) and restart it.
4. Check the metadata:
   `curl https://research.example.com/.well-known/oauth-protected-resource/mcp`.
5. Add `https://research.example.com/mcp` as a remote MCP server in your client. It reads the `401` challenge,
   opens the sign-in and stores the token.

### Not included

- The gateway is not an authorization server. It doesn't issue tokens or run client registration; that stays with
  your identity provider.
- Opaque (non-JWT) access tokens and token introspection (RFC 7662) are not supported yet.
- Per-user quotas use the existing per-client limits: 2 active jobs, 50 jobs a day and 30 calls a minute.

## Self-service sign-up

Hosted deployments can let people create their own gateway token. Off by default.

| `RESEARCH_SIGNUP` | Who can sign up | Tools |
|---|---|---|
| `off` (default) | nobody; `POST /v1/signup` does not exist | — |
| `invite` | anyone with a valid invite code | the invite's preset (any preset) |
| `open` | anyone | `simple` or `search` only; open sign-up can never grant research jobs or all tools |

```bash
# invite mode: create an invite (the code is printed once and stored hashed)
node gateway/bin/clients.mjs invite --preset research --per-day 200 --uses 5 --days 14

# a user signs up
curl -fsS https://research.example.com/v1/signup -H 'content-type: application/json' \
  -d '{"name":"alice","invite":"<code>"}'
# → 201 {"client_id":"u-alice","token":"…","tools":[…],"limits":{"per_day":200}}   (token shown once)

# the user can delete their own client
curl -fsS -X POST https://research.example.com/v1/signup/revoke -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{}'
```

- The token works at once, no restart. Signed-up clients are kept in `<state>/signup-clients.json` (same format as
  `clients.json`, tokens stored as SHA-256 only). The service never writes the operator's `clients.json`.
- Manage them with the usual tool: `node gateway/bin/clients.mjs --file state/signup-clients.json list|limits|revoke`.
  Changes made this way apply after a restart; sign-ups and self-revokes apply at once.
- Ids are `u-<name>` (3–40 of `a-z 0-9 _ -`), so a sign-up can never take an operator's id.
- Limits: 5 sign-ups per IP per hour (`RESEARCH_TRUST_PROXY=true` behind nginx so `X-Real-IP` is used),
  `RESEARCH_SIGNUP_MAX` clients (default 100; 500 in total with operator clients), `RESEARCH_SIGNUP_PER_DAY` calls a
  day per client unless the invite says otherwise. Every call still goes through the per-client quotas.

| Variable | Default |
|---|---|
| `RESEARCH_SIGNUP` | `off` |
| `RESEARCH_SIGNUP_PRESET` | `simple` |
| `RESEARCH_SIGNUP_PER_DAY` | `100` |
| `RESEARCH_SIGNUP_MAX` | `100` |
| `RESEARCH_SIGNUP_CLIENTS_FILE` | `<state>/signup-clients.json` |
| `RESEARCH_SIGNUP_INVITES_FILE` | `<state>/signup-invites.json` |
| `RESEARCH_TRUST_PROXY` | `false` |

## Choosing models (`MODEL_MODE`)

SerpVet uses a language model for three jobs: planning search queries, answering focused questions about a
page, and writing the cited report. Search, reading, quote matching, hashing and WARC capture never need a model.

| `MODEL_MODE` | Where the model runs | Cost | Set |
|---|---|---|---|
| `local` (default) | Your own OpenAI-compatible server (llama.cpp, Ollama, vLLM) | $0 | `LOCAL_LLM_URL`, `LOCAL_LLM_MODEL` |
| `free-tier` | A provider's free API tier | $0 within its limits | `FREE_TIER_BASE_URL`, `FREE_TIER_MODEL`, `FREE_TIER_API_KEY` |
| `paid` | One OpenAI-compatible provider | Metered | `PAGE_ANALYSIS_BASE_URL`, `PAGE_ANALYSIS_MODEL`, `PAGE_ANALYSIS_API_KEY` |
| `openrouter` | Any model on [OpenRouter](https://openrouter.ai), one key | Metered | `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` |

An invalid or incomplete setting stops the gateway at startup instead of silently falling back to a paid provider.
`research_status.model_mode` shows the mode, model ids, endpoint host and cost class, and never a key.

### OpenRouter
One key, many vendors, so you can compare models or switch without code changes.

| Variable | Required | Meaning |
|---|---|---|
| `OPENROUTER_API_KEY` | yes | Your OpenRouter key (sent only as a Bearer token to `https://openrouter.ai/api/v1`) |
| `OPENROUTER_MODEL` | yes | Default model id, e.g. `vendor/model-name`. Used for page analysis and, unless overridden, the other roles |
| `OPENROUTER_SYNTHESIS_MODEL` | no | Model for writing the cited report (often a stronger reasoning model) |
| `OPENROUTER_PLANNER_MODEL` | no | Model the planner falls back to when the local planner is unavailable (a small, cheap model is enough) |
| `OPENROUTER_FALLBACK_MODELS` | no | Up to 3 comma-separated model ids, tried in order if the primary is unavailable |
| `OPENROUTER_APP_URL`, `OPENROUTER_APP_TITLE` | no | Optional app attribution headers (`HTTP-Referer`, `X-Title`) |
| `MODEL_CONTEXT_TOKENS` | no | Context window of the chosen model (default 128000); report input is sized to fit |

Notes:
- Requests go through OpenRouter, which forwards them to the model's vendor. Check both privacy policies before
  sending sensitive material, and use `MODEL_MODE=local` when nothing may leave your server.
- If `RESEARCH_PLANNER_URL` points at a local model, the local planner is still tried first.
- Model ids change often; pick them from OpenRouter's model list rather than from this page.
