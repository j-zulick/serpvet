import { readFileSync } from 'node:fs';
import { GRID_URI, GRID_MIME, GRID_HTML, gridText, appUrlFromEnv } from './device-grid.mjs';
import { join } from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/server';
import { SearchService, searchSchema } from './search.mjs';
import { htmlPolicy } from './html-provider.mjs';
import {ExtractionController,ExtendedReader} from './extraction.mjs';
import { loadConfig } from '../vendor/page-analysis/src/config.js';
import { schemas as pageSchemas } from '../vendor/page-analysis/src/schemas.js';
import { PublicReader } from '../vendor/page-analysis/src/reader.js';
import { Provider } from '../vendor/page-analysis/src/provider.js';
import { Store } from '../vendor/page-analysis/src/store.js';
import { AnalysisService } from '../vendor/page-analysis/src/service.js';
import { createFirecrawl, FirecrawlFallbackReader } from './firecrawl-fallback.mjs';
import { createCamoufox } from './camoufox-reader.mjs';
import { createPlanner } from './local-planner.mjs';
import { createClearance, ClearanceReader } from './byparr-clearance.mjs';
import { createGoogleDirect } from './google-direct.mjs';
import { createGoogleSearch } from './google-search.mjs';
import { compareSchema, compareSearch } from './compare-search.mjs';
import { simpleSchemas, simpleDescriptions, createSimpleTools, CORE_TOOLS } from './simple-tools.mjs';
export { CORE_TOOLS };
import { createDdgDirect } from './ddg-direct.mjs';
import { createEngineRouter } from './engine-router.mjs';
import { openOnlyClients, openOnlyRefusal } from './open-only.mjs';
import { SearchRegistry } from './search/registry.mjs';
import { createProviders } from './search/providers.mjs';
import { Tracer, telemetryPolicy, resultMeta } from './trace.mjs';
import { ResearchProfiles, profilePolicy } from './research-profiles.mjs';
import { CompanyProfiles, companyPolicy } from './company-profiles.mjs';
import { createResearchJobs, jobSchemas, jobDescriptions } from './research-jobs/jobs.mjs';
import { isPublicURL } from './url-guard.mjs';
import { applyModelMode } from './model-mode.mjs';
import { VERSION } from './version.mjs';
import { createGrounding } from './gemini-grounding.mjs';
import { GeoTracker, geoSetShape } from './geo-tracker.mjs';
import { SerpStore } from './search/store.mjs';
import { marginaliaProvider, smallWebHosts } from './search/refine.mjs';
import { TrackerSignalReader } from './search/trackers.mjs';
import { createKagi, kagiPolicy } from './search/kagi.mjs';
import { createYacy } from './search/yacy.mjs';
import { createBraveApi } from './search/brave-api.mjs';
import { AiOverviewAudit, auditPolicy } from './serp/ai-overview-audit.mjs';
import { createAnswerEngines } from './answers/openrouter-engines.mjs';
import { AnswerEngines, answerClients } from './answers/answers.mjs';
import { createSupportScorer, createJev } from './citations/nli-service.mjs';
import { llmSupportScorer } from './citations/support.mjs';
import { crawlToolSchemas, crawlToolDescriptions, CrawlClient, crawlPolicyFromEnv } from './crawl-tools.mjs';
import { guardPolicy, guardStatus, createPageGuard, guardForModel, guardSummary, guardReason, GuardedReader } from './read/pagevet-guard.mjs';
import { createHash } from 'node:crypto';
import { NHTSA_RECALLS, officialFromRead } from './read/official-data.mjs';

export const descriptions = {
  ...simpleDescriptions,
  research_search: 'Search public web sources through the existing SearXNG service, with caching, engine cooldowns and site-domain checks. When routing is enabled, automatically choose up to three compatible engines by query intent and health, then fuse ranks before limiting results. Explicit engines override automatic routing. When browser routing is enabled, the engine names google and duckduckgo use the private-browser tools (labelled google_direct / duckduckgo_direct, rate limited) and automatic searches may add duckduckgo_direct; see attempts. Optional allow_html_fallback requires operator enablement and applies only to general first-page searches without explicit engines when primary returns no useful results. HTML results have unknown engines. Independent external fallback requires allow_independent_fallback=true and safesearch=0; only general first-page English requests without explicit engines/time filters are eligible. Queries are shared with the external operator only on this opt-in. Inspect status, attempts and source relevance.',
  research_status: 'Read gateway engine cooldowns and deployment capabilities. This does not execute health checks or change the existing monitor.',
  analyze_page: 'Ask a focused question about public HTML/text, PDF or image text. Use render=true explicitly for JavaScript pages. Returns a saved snapshot and original evidence references. No Chrome session is used.',
  ask_saved_page: 'Ask a follow-up against this client’s saved snapshot. The snapshot is not freshly fetched.',
  read_evidence: 'Retrieve original supporting passages from this client’s saved analysis, without a model call.',
  search_and_read: 'Search like research_search, then read the top results (default 3, max 5) with the same safety checks as read_page, falling back to Firecrawl for thin or JavaScript pages when enabled. Returns each source separately with rank, engine, title, extractor and bounded text; failures are reported per source, never merged.',
  plan_research: 'Turn a research question into 1-5 search queries using the private local planner model, falling back to the configured provider. Returns queries only; it does not search or read. Check planner and limitations.',
  duckduckgo_search: 'Search DuckDuckGo through the private browser (used because DuckDuckGo challenges plain HTTP clients from this server). Rate limited (one query per ~10 s, daily cap, cooldown on challenge). Results are labelled engine=duckduckgo_direct, provenance=camoufox_browser.',
  research_profile_search: 'Search scholarly papers (profile=papers: OpenAlex + Semantic Scholar, merged by DOI, ranked by cross-source agreement then citations/year) or code repositories (profile=github: stars, license, archived, days since push), or a company (profile=company: Wikidata facts such as official site, HQ, founded, employees, industry, ticker, plus recent SEC EDGAR filings when RESEARCH_SEC_USER_AGENT is set), or open roles (profile=roles: query names job boards, e.g. "acme" or "acme, globex: seo manager"; Greenhouse, Lever and Ashby public boards, newest first, keyword-filtered). Fixed public APIs only (no caller URLs). Each source degrades to an attempt record; OpenAlex needs RESEARCH_OPENALEX_API_KEY. Read the open-access copy before citing a paper.',
  google_search: 'Search Google for organic results only (the AI Overview, ads and answer boxes are left out). Tries the free private browser first (rate limited), then any configured SERP API (Serper, SerpApi) within its daily cap; identical queries are served from a short cache. Results carry the real destination URL (tracking removed) and, when Google wrapped it, the original google_url. Supports page, time_range, country and safe; prefer=free never spends API budget. See provider and attempts.',
  compare_search: 'Run one query on Google and on the other engines and merge the results, showing each result\'s Google rank next to its rank on every other engine (agreement: both / google_only / others_only, rank_gap). No model and no AI summaries. Use it to see where Google and the open engines agree, or to get the widest set of links.',
  ...jobDescriptions,
  ...crawlToolDescriptions,
  grounded_answer: 'Ask Gemini with Grounding with Google Search and return the grounded answer verbatim: text, sources, text-to-source links and the Search Suggestions HTML. For display to the person who asked (web app). Must be shown unmodified with its Search Suggestions; never cached, crawled, analyzed or rewritten. Not available over MCP. Needs GEMINI_API_KEY.',
  geo_track_run: 'Run a search-visibility check for a tracked set: a target domain, optional competitors, up to 50 queries and up to 20 target pages. Searches each query with the gateway engines, records target and competitor ranks and the top domains, and flags tracked pages whose content changed since the previous run. Pass set to create or update it, or name to re-run a saved set. Runs are kept per client for geo_report.',
  serp_features: 'Google results-page features for one query as data: whether an AI Overview showed and which sources it cited, People Also Ask questions and who answers them, the featured snippet owner, local pack, knowledge panel, top stories, videos, shopping, discussions, ads and related searches, plus the organic ranks. With target_domain, says whether that domain is cited in the AI Overview, owns the snippet or PAA answers. samples (1-3) repeats the query and reports a trigger rate, since AI Overviews vary. Uses the SerpApi or Serper key (billed, daily caps); without one, the browser route reports presence only.',
  geo_report: 'Report a tracked set over its recent runs: visibility (share of queries where the domain ranks in the top results), share of voice, average rank, competitor comparison and tracked-page changes, as Markdown or CSV.',
  map_site: 'List the pages of one public site (sitemap and link discovery via the self-hosted Firecrawl) without reading them: URLs with titles where known, same hostname only. Optional search ranks URLs by relevance to a phrase. Use it to find the right page before read_page, or to scope crawl_site. Needs Firecrawl.',
  read_page: 'Read bounded public HTML/text, PDF or PNG/JPEG OCR without a model. PDF/OCR extraction is automatic when available. Use render=true explicitly for JavaScript pages; renderer permits same-origin public GET resources only. Inspect coverage/truncation and OCR limitations. Private addresses, credentials and nonstandard ports are blocked.',
};
export const toolSchemas = {
  research_search: searchSchema,
  research_status: z.object({}).strict(),
  ...pageSchemas,
  search_and_read: searchSchema.extend({ num_read: z.number().int().min(1).max(5).default(3), max_chars: z.number().int().min(500).max(8000).default(4000) }),
  plan_research: z.object({ question: z.string().min(3).max(2000) }).strict(),
  duckduckgo_search: z.object({ query: z.string().min(1).max(300), num: z.number().int().min(1).max(10).default(10), region: z.string().regex(/^[a-z]{2}-[a-z]{2}$/).default('us-en') }).strict(),
  research_profile_search: z.object({ query: z.string().trim().min(2).max(300), profile: z.enum(['papers', 'github', 'company', 'roles']), num_results: z.number().int().min(1).max(50).default(8) }).strict(),
  google_search: z.object({ query: z.string().min(1).max(300), num: z.number().int().min(1).max(10).default(10), language: z.string().regex(/^[a-z]{2}$/).default('en'), page: z.number().int().min(1).max(10).default(1), time_range: z.enum(['day', 'week', 'month', 'year']).optional(), country: z.string().regex(/^[a-z]{2}$/).optional(), safe: z.enum(['active', 'off']).default('active'), prefer: z.enum(['auto', 'free', 'api']).default('auto'), fresh: z.boolean().default(false) }).strict(),
  compare_search: compareSchema(z),
  ...simpleSchemas(z),
  ...jobSchemas,
  ...Object.fromEntries(Object.entries(crawlToolSchemas(z)).map(([k, shape]) => [k, z.object(shape).strict()])),
  grounded_answer: z.object({ question: z.string().trim().min(3).max(4000) }).strict(),
  geo_track_run: z.object({ set: geoSetShape(z).optional(), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/).optional() }).strict().refine(v => Boolean(v.set) !== Boolean(v.name), 'pass exactly one of set or name'),
  serp_features: z.object({ query: z.string().trim().min(1).max(300), language: z.string().regex(/^[a-z]{2}$/).default('en'), country: z.string().regex(/^[a-z]{2}$/).optional(), device: z.enum(['desktop', 'mobile', 'tablet']).default('desktop'), samples: z.number().int().min(1).max(3).default(1), target_domain: z.string().toLowerCase().regex(/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/).optional(), prefer: z.enum(['auto', 'free']).default('auto') }).strict(),
  geo_report: z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/), format: z.enum(['markdown', 'csv']).default('markdown'), runs: z.number().int().min(1).max(100).default(10) }).strict(),
  map_site: z.object({ url: z.string().url().max(2048), search: z.string().min(2).max(200).optional(), limit: z.number().int().min(1).max(500).default(100) }).strict(),
  read_page: z.object({ url: z.string().min(1).max(4096), start_char: z.number().int().min(0).max(2097152).default(0), max_chars: z.number().int().min(100).max(12000).default(6000), render:z.boolean().default(false), include_raw: z.boolean().default(false).describe('Also return the exact response bytes (base64, ≤ 2 MB; plain HTTP reads only). Used for WARC capture.') }).strict(),
};
// Tools reachable only through /v1/call, never registered on MCP (grounded answers must reach the asker verbatim).
export const HTTP_ONLY_TOOLS = new Set(['grounded_answer']);

export function createPlatform(env = process.env, { searchService, pageFactory, groundingFetch, guardFetch } = {}) {
  // MODEL_MODE applies only when set, so an unset deployment behaves exactly as before (provider.env as configured).
  const modelMode = env.MODEL_MODE ? applyModelMode(env) : null;
  if (modelMode) env = modelMode.env;
  const modelSummary = modelMode ? modelMode.summary : { mode: 'unset', cost: env.PAGE_ANALYSIS_BASE_URL ? 'metered' : 'none' };
  const root = env.RESEARCH_STATE_DIR || './state';
  const search = searchService || new SearchService({ url: env.SEARXNG_URL || 'http://searxng:8080', stateDir: join(root, 'search'), engines: (env.RESEARCH_ENGINES || 'brave,bing').split(',').map(s=>s.trim()).filter(Boolean), htmlPolicy: htmlPolicy(env), independentEnabled:env.RESEARCH_INDEPENDENT_ENABLED==='true',routingEnabled:env.RESEARCH_ROUTING_ENABLED==='true' });
  const extraction=env.RESEARCH_WORKER_SOCKET ? new ExtractionController({workerSocket:env.RESEARCH_WORKER_SOCKET,brokerSocket:env.RESEARCH_BROKER_SOCKET}) : null;
  const extractionReady=extraction?.start();extractionReady?.catch(()=>{});
  const firecrawl=createFirecrawl(env); const camoufox=createCamoufox(env); const planner=createPlanner(env); const clearance=createClearance(env); const googleDirect=createGoogleDirect(env, clearance); const google=createGoogleSearch(env, googleDirect); const ddgDirect=createDdgDirect(env); const openOnly=openOnlyClients(env); const router=createEngineRouter({ env, search, google, ddg: ddgDirect, openOnly }); const tracer=new Tracer({ policy: telemetryPolicy(env) }); const profiles=env.RESEARCH_PROFILES_ENABLED === 'false' ? null : new ResearchProfiles({ policy: profilePolicy(env) }); const companyProfiles=profiles ? new CompanyProfiles({ policy: companyPolicy(env) }) : null;
  // Crawlee crawl tools exist only when CRAWLEE_URL points at a crawlee-server; otherwise they are not registered over MCP.
  const grounding = createGrounding(env, groundingFetch ? { fetchImpl: groundingFetch } : {});
  // one SERP store (SQLite, opened on first use) for saved searches, GEO runs and comparisons.
  let serpStore = null;
  const serpStoreEnabled = env.RESEARCH_SERP_STORE_ENABLED !== 'false';
  const storeFor = () => serpStoreEnabled ? (serpStore ||= new SerpStore({ file: join(root, 'serp', 'serp.sqlite') })) : null;
  const geo = env.RESEARCH_GEO_ENABLED === 'false' ? null : new GeoTracker({ root, storeFor });
  const crawlPolicy = crawlPolicyFromEnv(env); const crawler = crawlPolicy && new CrawlClient({ policy: crawlPolicy });
  // PageVet guard (off unless RESEARCH_PAGEVET_URL is set): every path that hands page text to a model uses its cleaned text.
  const pagevet = guardPolicy(env);
  const pageGuard = createPageGuard(pagevet, guardFetch ? { fetchImpl: guardFetch } : {});
  const jev = createJev(env);   // the optional billed support check: one cap and one cache for all three callers; null when off
  const jobs = env.RESEARCH_JOBS_ENABLED === 'false' ? null : createResearchJobs({ env, call: (c, n, a, s) => call(c, n, a, s), modelSummary, pageGuard, jev });
  if (jobs && env.RESEARCH_STATE_DIR) { try { jobs.init(); } catch {} }   // run startup recovery when a state dir is configured
  const pages = new Map();
  const maxActiveClients = Math.min(500, Math.max(1, Number(env.RESEARCH_MAX_ACTIVE_CLIENTS) || 64));   // was a fixed 16
  function pageFor(clientID) {
    if (!/^[a-z0-9_-]{1,60}$/.test(clientID)) throw Error('invalid_client');
    if (!pages.has(clientID)) {
      if (pages.size >= maxActiveClients) throw Error('client_limit');
      const config = loadConfig({ ...env, PAGE_ANALYSIS_NAMESPACE: clientID, PAGE_ANALYSIS_DATA_DIR: join(root, 'clients', clientID) });
      const store = new Store(config), baseReader = extraction ? new ExtendedReader(config,extraction) : new PublicReader(config), ladder = (firecrawl || camoufox) ? new FirecrawlFallbackReader(baseReader, firecrawl, { camoufox, urlCheck: isPublicURL }) : baseReader, cleared = clearance ? new ClearanceReader(ladder, clearance, { urlCheck: isPublicURL }) : ladder;
      // The analysis service (a model) reads through the PageVet guard when it is on; read_page and the other readers keep the raw ladder.
      const modelReader = pageGuard ? new GuardedReader(cleared, pageGuard) : cleared;
      const service = pageFactory ? pageFactory(config, store, modelReader) : new AnalysisService({ config, store, reader: modelReader, provider: new Provider(config) });
      // Direct reads (read_page, search_and_read, audits, GEO page checks) also record the domain's ad/tracker signal in
      // the SERP store when the page HTML is at hand; the read's answer is unchanged and recording never fails it.
      const reader = serpStoreEnabled && env.RESEARCH_TRACKER_SIGNALS !== 'false' ? new TrackerSignalReader(cleared, { record: (domain, hosts) => storeFor()?.saveDomainSignal(domain, hosts) }) : cleared;
      pages.set(clientID, { config, store, reader, modelReader, service });
    }
    return pages.get(clientID);
  }
  // telemetry-20261110: one metadata-only span per tool call (incl. research-job agent calls); no-op unless RESEARCH_OTLP_ENDPOINT is set.
  const simpleTools = simpleSchemas(z);
  // Free Kagi-style options: Marginalia (independent index; CC-BY-NC-SA data, so opt-in) and a small-web host list.
  const extraProviders = env.RESEARCH_MARGINALIA_ENABLED === 'true' ? [marginaliaProvider({ key: env.RESEARCH_MARGINALIA_KEY || 'public' })] : [];
  const kagiLimit = kagiPolicy(env).dailyLimit, kagi = createKagi(env);   // optional paid provider: registered only when a Kagi key is configured
  if (kagi) extraProviders.push(kagi);
  const yacy = createYacy(env);   // your own YaCy index (Digest login done by the gateway): registered only when configured
  if (yacy) extraProviders.push(yacy);
  const braveApi = createBraveApi(env);   // optional paid provider (Brave's Search API): registered only when a key is configured; display-only
  if (braveApi) extraProviders.push(braveApi);
  let smallWeb = null;
  if (env.RESEARCH_SMALLWEB_FILE) { try { smallWeb = smallWebHosts(readFileSync(env.RESEARCH_SMALLWEB_FILE, 'utf8')); } catch { smallWeb = null; } }
  const registry = new SearchRegistry({ providers: [...createProviders({ searchService: search, google, ddg: ddgDirect }), ...extraProviders], smallWeb, domainSignals: hosts => storeFor()?.domainSignals(hosts) ?? null });   // // AI Overview audit: captures go to the SERP store; the evaluator reads them read-only, reads cited pages with the
  // client's own reader, and searches independently without Google. NLI when configured; a blind LLM judge (any
  // OpenAI-compatible endpoint, e.g. OpenRouter with a non-Google model) only when RESEARCH_AIO_JUDGE_URL and _MODEL are set.
  const aioPolicy = auditPolicy(env);
  const aioScore = createSupportScorer(env, fetch, { caller: 'ai_overviews', jev })?.scorer || null;
  const answerScore = createSupportScorer(env, fetch, { caller: 'answers', jev })?.scorer || null;
  const aioJudge = env.RESEARCH_AIO_JUDGE_URL && env.RESEARCH_AIO_JUDGE_MODEL ? llmSupportScorer({ baseUrl: env.RESEARCH_AIO_JUDGE_URL, model: env.RESEARCH_AIO_JUDGE_MODEL, apiKey: env.RESEARCH_AIO_JUDGE_KEY || null }) : null;
  const audits = new Map();
  const auditFor = clientID => {
    const st = storeFor(); if (!st) return null;
    if (!audits.has(clientID)) audits.set(clientID, new AiOverviewAudit({ store: st, policy: aioPolicy, score: aioScore, judge: aioJudge,
      // Only the NLI scorer and the blind judge read through the guard; exact and word-overlap matching use the page as read.
      guard: pageGuard ? (url, page, s) => guardForModel(pageGuard, { url, page, fetchedAt: new Date().toISOString() }, s) : null,
      read: async (url, s) => { if (!(await isPublicURL(url))) throw Object.assign(Error('blocked_url'), { code: 'blocked_url' }); return pageFor(clientID).reader.read(url, s, { allowLargeText: true, ...(pageGuard ? { includeRaw: true } : {}) }); },
      search: (claim, { exclude_domains = [] } = {}, s) => registry.search({ query: [claim.slice(0, 250), ...exclude_domains.slice(0, 4).map(d => `-site:${d}`)].join(' '), engines: ['searxng', 'duckduckgo'], num: 5 }, { signal: s, clientID }) }));
    return audits.get(clientID);
  };
  // Answer engines: ChatGPT, Perplexity and Gemini through OpenRouter (daily dollar cap), Google AI Mode through the
  // Google browser route (its hourly cap); every citation read and checked with the client's own reader.
  const answers = new AnswerEngines({ openrouter: createAnswerEngines(env), googleDirect, store: storeFor, score: answerScore, allowClients: answerClients(env),
    readFor: clientID => async (url, s) => { if (!(await isPublicURL(url))) throw Object.assign(Error('blocked_url'), { code: 'blocked_url' }); return pageFor(clientID).reader.read(url, s, { allowLargeText: true, ...(pageGuard ? { includeRaw: true } : {}) }); },
    guardFor: () => pageGuard ? (url, page, s) => guardForModel(pageGuard, { url, page, fetchedAt: new Date().toISOString() }, s) : null });
  const simple = createSimpleTools({ call: (id, n, a, s) => call(id, n, a, s), registry, store: storeFor, audit: auditFor, answers, appUrl: appUrlFromEnv(env) });
  async function call(clientID, name, input, signal) {
    return tracer.span('tool.' + String(name).slice(0, 40), { tool: String(name).slice(0, 40), client: tracer.hashClient(clientID) }, () => callInner(clientID, name, input, signal), r => resultMeta(String(name), input, r));
  }
  async function callInner(clientID, name, input, signal) {
    try {
      if (!toolSchemas[name]) return { status: 'unknown_tool', error: true };
      const args = toolSchemas[name].parse(input);
      // Open-only clients (the public site's visitors): open engines and YaCy only, on every route (open-only.mjs).
      if (openOnly.has(clientID)) { const refused = openOnlyRefusal(name, args, e => registry.providers.get(e)?.kind ?? null); if (refused) return refused; }
      if(extractionReady)await extractionReady;
      if(args.render === true && !extraction)return {status:'rendering_unavailable',error:true};   // page reads' render flag; the crawl tools' render ('http' | 'browser') goes to the crawler
      if (Object.hasOwn(simpleTools, name)) return await simple.handle(clientID, name, args, signal);
      if (Object.hasOwn(jobSchemas, name)) return jobs ? await jobs.handle(clientID, name, args) : { status: 'jobs_disabled', error: true };
      if (name === 'map_site') {
        if (!firecrawl) return { status: 'firecrawl_disabled', error: true };
        if (!(await isPublicURL(args.url))) return { status: 'blocked_url', error: true };
        const r = await firecrawl.map(args.url, { signal, limit: args.limit, search: args.search || null });
        return r.status === 'ok' ? r : { status: 'map_failed', error: true, reason: r.outcome, ...(r.retry_at ? { retry_at: r.retry_at } : {}) };
      }
      if (name === 'crawl_site' || name === 'crawl_inventory') {
        if (!crawler) return { status: 'crawler_disabled', error: true };
        const r = await crawler.crawl(name === 'crawl_inventory' ? { ...args, profile: 'vehicle' } : args, signal);
        return r.error ? { status: r.error, error: true, ...(r.reason ? { reason: r.reason } : {}), ...(r.retry_after_s ? { retry_after_s: r.retry_after_s } : {}) } : r;
      }
      if (name === 'grounded_answer') return grounding ? await grounding.answer(args, { signal }) : { status: 'grounding_disabled', error: true };
      if (name === 'geo_track_run') {
        if (!geo) return { status: 'geo_disabled', error: true };
        const page = pageFor(clientID);
        // a device, session or market goes through the provider registry; the plain desktop path is unchanged.
        const search = (a, s) => (a.device || a.session || a.location)
          ? registry.search({ query: a.query, engines: a.engines, device: a.device || 'desktop', session: a.session || 'signed_out', location: a.location || null, language: args.set?.language || 'en', num: 10, store: true }, { signal: s, clientID })
          : router.search(searchSchema.parse(a), clientID, s);
        const read = async (url, s) => { if (!(await isPublicURL(url))) throw Object.assign(Error('blocked_url'), { code: 'blocked_url' }); return page.reader.read(url, s, { allowLargeText: true }); };
        const features = (a, s) => google.serpFeatures(a, { signal: s });
        return await geo.run(clientID, args, { search, read, features, answers: (a, s) => answers.run(clientID, a, { signal: s }), signal });
      }
      if (name === 'serp_features') return await google.serpFeatures(args, { signal });
      if (name === 'geo_report') return geo ? geo.report(clientID, args) : { status: 'geo_disabled', error: true };
      if (name === 'plan_research') return planner ? await planner.plan(args.question, { signal }) : { status: 'planner_disabled', error: true };
      if (name === 'duckduckgo_search') return ddgDirect ? await ddgDirect.search(args, { signal }) : { status: 'engine_unavailable', error: true };
      if (name === 'google_search') return await google.search(args, { signal });
      if (name === 'compare_search') return await compareSearch({ args, google, signal, searchOthers: (a, s) => a.engines ? router.search(searchSchema.parse(a), clientID, s) : search.search(searchSchema.parse(a), clientID, s) });
      if (name === 'research_profile_search') { if (!profiles) return { status: 'profiles_disabled', error: true }; if (args.profile === 'company') return await companyProfiles.company(args); if (args.profile === 'roles') return await companyProfiles.roles(args); return await profiles.search({ ...args, num_results: Math.min(args.num_results, 20) }); }
      if (name === 'research_search') return await router.search(args, clientID, signal);
      if (name === 'research_status') return { status: 'ok', service: 'personal-research-platform', version: VERSION, search: router.status(), page_formats: extraction ? ['html','utf8_text','pdf','png_ocr','jpeg_ocr'] : ['html','utf8_text'], browser: extraction ? 'isolated_network_none' : 'none', extraction:extraction?.status() || {enabled:false}, firecrawl:firecrawl?.status() || {enabled:false}, camoufox:camoufox?.status() || {enabled:false}, planner:planner?.status() || {enabled:false}, byparr:clearance?.status() || {enabled:false}, google:google.status(), google_direct:googleDirect?.status() || {enabled:false}, crawler: crawler ? { enabled: true } : { enabled: false }, google_grounded: grounding?.status() || { enabled: false }, answer_engines: answers.status(), pagevet: guardStatus(pagevet), geo_tracker: { enabled: Boolean(geo) }, serp_store: serpStore ? serpStore.status() : { enabled: serpStoreEnabled, opened: false }, ai_overview_audit: { enabled: serpStoreEnabled, daily_limit: aioPolicy.dailyLimit, nli: Boolean(aioScore), blind_judge: Boolean(aioJudge) }, duckduckgo_direct:ddgDirect?.status() || {enabled:false}, kagi: kagi ? kagi.status() : { enabled: false, used_today: 0, daily_limit: kagiLimit }, brave_api: braveApi ? braveApi.status() : { enabled: false }, research_jobs:jobs?.status() || {enabled:false}, ...(jev ? { support_jev: jev.status() } : {}), telemetry: tracer.status(), profiles: profiles ? { enabled: true, openalex: Boolean(profiles.policy.openalexKey), semantic_scholar_key: Boolean(profiles.policy.s2Key), github_token: Boolean(profiles.policy.githubToken), company: true, sec_edgar: Boolean(companyProfiles.policy.secUserAgent), roles: ['greenhouse', 'lever', 'ashby'] } : { enabled: false }, model_mode: modelSummary, deployment: env.RESEARCH_DEPLOYMENT || 'local', model: env.PAGE_ANALYSIS_MODEL || null };
      const page = pageFor(clientID);
      if (name === 'search_and_read') {
        const { num_read, max_chars, ...searchArgs } = args;
        const found = await router.search(searchSchema.parse(searchArgs), clientID, signal);
        const sources = [];
        for (const [i, r] of (found.results || []).slice(0, num_read).entries()) {
          const base = { rank: i + 1, url: r.url, title: r.title ?? null, engines: Array.isArray(r.engines) ? r.engines : (r.engine ? [r.engine] : []), published_date: r.published_date ?? null, snippet: r.content ?? null };
          if (signal?.aborted) { sources.push({ ...base, status: 'cancelled' }); continue; }
          try { const p = await page.reader.read(r.url, signal, { allowLargeText: true }); sources.push({ ...base, status: 'ok', final_url: p.final_url, extractor: p.coverage?.extractor || 'native', text: p.text.slice(0, max_chars), truncated: p.text.length > max_chars, limitations: p.limitations }); }
          catch (e) { sources.push({ ...base, status: e.code || 'read_failed' }); }
        }
        const ok = sources.filter(x => x.status === 'ok').length;
        return { status: !sources.length ? (found.status || 'no_results') : ok === sources.length ? 'ok' : ok ? 'partial' : 'failed', search_status: found.status, fetched_at: new Date().toISOString(), sources };
      }
      if (name === 'read_page') {
        const official = NHTSA_RECALLS.test(args.url);   // official data read from its API: see src/read/official-data.mjs
        const result = await page.reader.read(args.url, signal, { allowLargeText: true,render:args.render, includeRaw: args.include_raw || official });
        if (official) {
          const o = officialFromRead(result.final_url || args.url, Buffer.isBuffer(result.raw?.body) ? result.raw.body.toString('utf8') : null, result.text);
          if (o) Object.assign(result, { title: o.title, text: o.text, content_hash: createHash('sha256').update(o.text).digest('hex'),
            coverage: { ...(result.coverage || {}), returned_chars: o.text.length, total_chars: o.text.length, truncated: false, derived: 'official_data' },
            limitations: [...(result.limitations || []), 'Derived from the publisher\'s JSON: one block per record, newest first, opening sentence of each summary; the raw JSON is kept in the capture.'] });
        }
        const raw = args.include_raw && result.raw && Buffer.isBuffer(result.raw.body) && result.raw.body.length <= 2 * 1024 * 1024 ? { http_status: result.raw.http_status, headers: result.raw.headers, body_base64: result.raw.body.toString('base64') } : undefined;
        return { status: 'ok', ...(raw ? { raw } : {}), source_url: result.source_url, final_url: result.final_url, ...(result.redirects?.length ? { redirects: result.redirects } : {}), title: result.title, coverage:result.coverage, content_hash: result.content_hash, fetched_at: new Date().toISOString(), text: result.text.slice(args.start_char, args.start_char + args.max_chars), start_char: args.start_char, next_char: args.start_char + args.max_chars < result.text.length ? args.start_char + args.max_chars : null, limitations: result.limitations };
      }
      if (!pageGuard) return await page.service.call(name, args, signal);
      // Guard on: a snapshot saved before the guard was enabled has no guard record; with required=true it is not sent.
      if (name === 'ask_saved_page' && pagevet.required) {
        let saved = null; try { saved = page.store.getPage(args.page_id); } catch { /* the service reports not_found / expired */ }
        if (saved && saved.guard?.status !== 'ok') return { status: 'guard_unavailable', error: true, page_id: args.page_id, message: 'This snapshot was not checked by the page guard, which is required. Analyze the URL again.' };
      }
      const r = await page.service.call(name, args, signal);
      if (name === 'analyze_page' && ['guard_blocked', 'guard_unavailable'].includes(r?.status) && page.modelReader.last) {
        const why = guardReason(page.modelReader.last);
        return { ...r, guard: guardSummary(page.modelReader.last), guard_findings: why.findings };
      }
      if (r?.page_id && !r.error && name !== 'read_evidence') {
        try { const g = page.store.getPage(r.page_id).guard; return { ...r, guard: g ? guardSummary(g) : { status: 'not_checked' } }; } catch { return r; }
      }
      return r;
    } catch (e) {
      const codes = ['query_too_short', 'unknown_profile', 'engine_not_allowed', 'engine_unavailable', 'time_range_not_supported', 'category_not_supported', 'unsupported_site_operator', 'client_limit', 'backpressure', 'daily_job_limit', 'idempotency_conflict', 'report_tampered'];
      return { status: e instanceof z.ZodError ? 'invalid_arguments' : codes.includes(e.message) ? e.message : ['extraction_failed','worker_busy','blocked_url','page_too_large','page_http_error','unsupported_content','empty_page','read_error','dns_error','redirect_limit'].includes(e.code) ? e.code : e.name === 'TimeoutError' ? 'read_timeout' : 'operation_failed', ...(Number.isInteger(e?.http_status) ? { http_status: e.http_status } : {}), error: true, message: 'Request could not be completed. Check arguments and service availability; no raw upstream error or credential is included.' };
    }
  }
  // RESEARCH_MCP_TOOLS=core lists only the nine core tools on MCP; the older names stay callable over HTTP as
  // aliases. 'all' (the default, for one release) also lists the older names so existing MCP connectors keep working.
  const mcpTools = env.RESEARCH_MCP_TOOLS || 'all';
  if (!['all', 'core'].includes(mcpTools)) throw Error('invalid_mcp_tools');
  function mcp(clientID, allowedTools = Object.keys(toolSchemas)) {
    const server = new McpServer({ name: 'research-platform', version: VERSION }, { instructions: 'Start with search for links, read for one page and research for a cited answer; verify re-checks a citation. serp captures and compares Google results by device and session; track follows search visibility over time; crawl covers whole sites. Check each engine\'s state and the capture tags before comparing results. No personal browser or private accounts are used; signed-in Google results come only from a dedicated account when the operator enables it.' });
    let serpRegistered = false;
    for (const [name, inputSchema] of Object.entries(toolSchemas)) {
      if (!allowedTools.includes(name)) continue;
      if (mcpTools === 'core' && !CORE_TOOLS.includes(name)) continue;
      if (name === 'crawl' && !crawler && !firecrawl) continue;
      if (!crawler && (name === 'crawl_site' || name === 'crawl_inventory')) continue;
      if (!firecrawl && name === 'map_site') continue;
      if (HTTP_ONLY_TOOLS.has(name)) continue;   // grounded results must reach the asker verbatim, so never to an LLM client
      // serp links the device-grid view (MCP Apps); hosts without the extension ignore _meta and show the text grid
      if (name === 'serp') serpRegistered = true;
      server.registerTool(name, { inputSchema, description: descriptions[name], ...(name === 'serp' ? { _meta: { ui: { resourceUri: GRID_URI } } } : {}), annotations: { readOnlyHint: ['research_status','read_evidence','research_progress','research_report','research_export','status','verify','export'].includes(name), destructiveHint: false, openWorldHint: !['research_status','read_evidence','research_progress','research_cancel','research_report','research_export','status'].includes(name) } }, async (args, ctx) => {
        const result = await call(clientID, name, args, ctx?.mcpReq?.signal);
        const grid = name === 'serp' ? gridText(result) : null;
        return { isError: Boolean(result.error), content: [{ type: 'text', text: JSON.stringify(result) }, ...(grid ? [{ type: 'text', text: grid }] : [])] };
      });
    }
    if (serpRegistered) server.registerResource('device-grid', GRID_URI, { mimeType: GRID_MIME, description: 'Device grid for serp compare results: rank of each page under each device and session (MCP Apps view).' },
      async uri => ({ contents: [{ uri: uri.href, mimeType: GRID_MIME, text: GRID_HTML }] }));
    return server;
  }
  return { call, mcp, search, jobs, tracer, close() { void tracer.flush(); jobs?.close();extraction?.close();search.close(); serpStore?.close(); for (const p of pages.values()) p.store.close(); } };
}
