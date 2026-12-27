// The core tools: nine tools that cover the whole flow, built on the detailed tools.
//   search   - Google and the open engines in one list (or either alone). Links only; AI Overview and ads left out.
//   serp     - capture, compare and look back at results pages by device and session; SERP features (AI Overview, PAA).
//   read     - clean text of one page, PDF or image.
//   research - ask a question, get a cited answer. Waits for the result (up to wait_seconds), else returns a job_id.
//   export   - a finished answer as Markdown, JSON, Word or a signed evidence package.
//   verify   - is a quote still on the saved page (and the live page), and does it support the claim?
//   crawl    - crawl a site, map its pages, or read its listings.
//   track    - search-visibility tracking over time (GEO), and page-change checks for cited sources.
//   status   - what is working right now, in one short summary.
// The detailed tools from earlier releases stay callable under their old names (aliases) for clients granted them.
import { urlKey, googleRefusal } from './google-results.mjs';
import { gridUrl } from './device-grid.mjs';
import { geoSetShape } from './geo-tracker.mjs';
import { lensShape, rulesShape } from './search/refine.mjs';
import { parseKeywords } from './serp/keywords.mjs';
import { parseCsv, normalizeRows, gscReport, reportMarkdown, detectExport, generativeAiReport, generativeAiMarkdown } from './gsc-report.mjs';
import { importSerp } from './serp-import.mjs';
import { ANSWER_ENGINES, DEFAULT_ANSWER_ENGINES } from './answers/answers.mjs';

const host = u => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };
const domain = /^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i;

export function simpleSchemas(z) {
  return {
    search: z.object({
      query: z.string().trim().min(2).max(300).describe('What to search for.'),
      sources: z.enum(['both', 'google', 'open']).default('both').describe('both = Google next to the open engines (default); google = Google only; open = open engines only (Brave, Bing, DuckDuckGo, …).'),
      num: z.number().int().min(1).max(10).default(10),
      page: z.number().int().min(1).max(10).default(1),
      time_range: z.enum(['day', 'week', 'month', 'year']).optional(),
      site: z.string().trim().toLowerCase().regex(domain).optional().describe('Only results from this site, e.g. python.org'),
      exclude_sites: z.array(z.string().trim().toLowerCase().regex(domain)).max(10).optional().describe('Leave out results from these sites.'),
      filetype: z.enum(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt']).optional(),
      language: z.string().regex(/^[a-z]{2}$/).default('en'),
      safe: z.enum(['moderate', 'strict', 'off']).default('moderate'),
      engines: z.union([z.enum(['free', 'all']), z.array(z.string().trim().min(1).max(40)).min(1).max(8)]).optional().describe('Merge these engines into one record per page: free, all (adds paid fallbacks) or a list of engine names. Setting engines, device, location or session returns each page once with its rank on every engine and the capture tags.'),
      device: z.enum(['desktop', 'mobile', 'tablet']).optional().describe('Search as this device sees it. Engines that cannot do that are listed in left_out.'),
      location: z.string().trim().min(2).max(80).optional().describe('Search as seen from this place: a Google canonical name ("City,Region,Country") or "City, ST" for a US city. Google only; other engines are left out. "none" skips the configured default.'),
      session: z.enum(['signed_out', 'signed_in', 'signed_in_unpersonalized']).optional().describe('signed_out (default), signed_in, or signed_in_unpersonalized (signed in, personalisation off). Signed-in sessions need an engine with a signed-in profile.'),
      lens: z.union([z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/), lensShape(z)]).optional().describe('A saved lens by name, or one inline: sites_in, sites_out, keywords_in, keywords_out, filetype.'),
      save_lens: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/).optional().describe('Save the inline lens under this name.'),
      rules: rulesShape(z).optional().describe('Domain rules for this search: block, lower, raise, pin, rewrite (from_host -> to_host).'),
      save_rules: z.boolean().default(false).describe('Save rules as this client\'s default; they then apply to every search with engines set.'),
      listicles: z.enum(['keep', 'group', 'hide']).optional().describe('group = move "Top 10 ..." pages into their own block; hide = drop them.'),
      archive: z.boolean().default(false).describe('Add a Wayback Machine link to each result.'),
      penalize_trackers: z.boolean().default(false).describe('Move results from sites that loaded 5 or more known ad/tracker hosts when last read to the end (penalty: trackers).'),
    }).strict(),
    read: z.object({ url: z.string().min(1).max(4096), max_chars: z.number().int().min(500).max(12000).default(6000), start_char: z.number().int().min(0).max(2097152).default(0) }).strict(),
    research: z.object({
      question: z.string().trim().min(5).max(2000).describe('The question to answer with cited sources.'),
      depth: z.number().int().min(1).max(3).default(2).describe('1 = quick, 2 = default (one follow-up round), 3 = thorough.'),
      wait_seconds: z.number().int().min(0).max(300).default(120).describe('How long to wait for the answer. 0 = start and return a job_id at once.'),
      job_id: z.string().regex(/^rj_[a-f0-9]{24}$/).optional().describe('Check on (or collect) a job started earlier instead of starting a new one.'),
    }).strict(),
    verify: z.object({
      job_id: z.string().regex(/^rj_[a-f0-9]{24}$/), source_id: z.string().regex(/^S\d{1,4}$/), quote: z.string().min(12).max(600),
      claim: z.string().max(1500).optional(), check_live: z.boolean().default(true),
    }).strict(),
    status: z.object({}).strict(),
    serp: z.object({
      query: z.string().trim().min(1).max(300).describe('The query, exactly as a person would type it.'),
      action: z.enum(['capture', 'compare', 'history', 'features', 'audit', 'audit_report', 'import', 'answers']).default('capture').describe('answers = ask answer engines (Google AI Mode, ChatGPT, Perplexity, Gemini) the query and check every citation against the real page; import = save a results page or an AI Mode page captured elsewhere (the html, under one device and session); capture = search now under each condition, save and compare; compare = compare the latest saved searches; history = saved searches for this query; features = AI Overview, People Also Ask and other SERP blocks; audit = capture the AI Overview now (or take overview_id) and grade every claim against its cited pages and independent sources; audit_report = audit results over time.'),
      overview_id: z.number().int().positive().optional().describe('audit only: grade a saved AI Overview instead of capturing a new one.'),
      independent: z.boolean().default(true).describe('audit only: also search each claim without Google and the cited sites.'),
      format: z.enum(['markdown', 'json']).default('markdown').describe('audit_report only.'),
      devices: z.array(z.enum(['desktop', 'mobile', 'tablet'])).min(1).max(3).default(['desktop']),
      sessions: z.array(z.enum(['signed_out', 'signed_in', 'signed_in_unpersonalized'])).min(1).max(3).default(['signed_out']),
      engines: z.union([z.enum(['free', 'all']), z.array(z.string().trim().min(1).max(40)).min(1).max(8)]).default(['google']),
      location: z.string().trim().min(2).max(80).optional().describe('The market to ask for (where the searcher wants results for).'),
      language: z.string().regex(/^[a-z]{2}$/).default('en'),
      country: z.string().regex(/^[a-z]{2}$/).optional().describe('features only: Google country code.'),
      num: z.number().int().min(1).max(10).default(10),
      samples: z.number().int().min(1).max(3).default(1).describe('features only: looks per query (AI Overviews vary between looks).'),
      target_domain: z.string().toLowerCase().regex(domain).optional().describe('features only: is this domain cited in the AI Overview?'),
      limit: z.number().int().min(1).max(50).default(10).describe('history only.'),
      with_results: z.boolean().default(false).describe('history only: include each saved search\'s top 10 result URLs (for comparing captures over time).'),
      looks: z.number().int().min(1).max(5).default(1).describe('capture only: repeat each condition this many times (1-5) and report how stable it was: AI Overview presence as a rate with a 95% interval, and each page\'s rank spread.'),
      html: z.string().min(100).max(3_000_000).optional().describe('import only: the results page HTML.'),
      html_gz_b64: z.string().min(20).max(1_000_000).optional().describe('import only: the results page, gzipped and base64-encoded (for pages over 16 KB).'),
      captured_at: z.string().datetime().optional().describe('import only: when the page was captured (default: now).'),
      capture_method: z.enum(['browser_pane', 'devtools_save', 'other']).default('other').describe('import only: how the page was captured.'),
      account: z.enum(['dedicated_test']).optional().describe('import only, required for a signed-in page: the page was captured signed in with the dedicated test account.'),
      surface: z.enum(['results', 'ai_mode']).default('results').describe('import only: results = a results page; ai_mode = a Google AI Mode page (saved as an answer, its citations checked).'),
      answer_engines: z.array(z.enum(ANSWER_ENGINES)).min(1).max(4).optional().describe('answers only: which engines (default chatgpt, perplexity, gemini). google_ai_mode searches Google AI Mode from the server under the first device and session and the location, inside the hourly Google cap.'),
      check_citations: z.boolean().default(true).describe('answers and AI Mode import: read every cited page (up to 6 per engine) and check the claim it supports.'),
    }).strict(),
    export: z.object({
      job_id: z.string().regex(/^rj_[a-f0-9]{24}$/),
      format: z.enum(['markdown', 'json', 'docx', 'package']).default('markdown').describe('package = report, evidence and WARC captures with a signed manifest (needs a server signing key).'),
    }).strict(),
    crawl: z.object({
      url: z.string().url().max(2048).describe('Where to start. Crawling stays on this hostname.'),
      action: z.enum(['site', 'map', 'listings']).default('site').describe('site = crawl and return page records; map = list the site\'s pages without reading them; listings = vehicle listings as normalised records.'),
      follow: z.enum(['page', 'crawl', 'sitemap']).default('crawl').describe('site and listings: page = only url; crawl = follow links; sitemap = read /sitemap.xml.'),
      include_patterns: z.array(z.string().max(300)).max(20).optional(),
      exclude_patterns: z.array(z.string().max(300)).max(20).optional(),
      max_pages: z.number().int().min(1).max(300).default(50),
      max_depth: z.number().int().min(0).max(3).default(2),
      selectors: z.record(z.string(), z.string().max(300)).optional(),
      search: z.string().min(2).max(200).optional().describe('map only: keep pages matching this.'),
      limit: z.number().int().min(1).max(500).default(100).describe('map only.'),
      render: z.enum(['http', 'browser']).default('http').describe('site and listings: browser = render each page in a browser first (listing pages built by JavaScript); needs the crawler\'s browser image.'),
      device: z.enum(['desktop', 'mobile', 'tablet']).optional().describe('render=browser only: render as this device (default desktop).'),
    }).strict(),
    track: z.object({
      action: z.enum(['run', 'report', 'page_changes', 'keywords', 'search_console']).default('run').describe('run = run a tracked set now; report = trend report; page_changes = has a cited page changed since it was read?; keywords = import a keyword list (TXT, CSV, TSV, Ahrefs or Semrush export) and get queries for a set; search_console = report on a Search Console export: the Performance report (two periods) split by funnel stage and by whether SerpVet saw an AI Overview, or the Generative AI report (AI-feature impressions by page, country, device or date).'),
      content: z.string().max(2_000_000).optional().describe('keywords: the file content. search_console: the export as CSV (the current period when previous_content is given).'),
      previous_content: z.string().max(2_000_000).optional().describe('search_console only: the earlier period\'s Performance export as CSV.'),
      ai_content: z.string().max(2_000_000).optional().describe('search_console only: a Generative AI report export (one tab, as CSV) to join with content, a Performance export by the same page or date.'),
      ai_report: z.enum(['search', 'discover']).default('search').describe('search_console only: which Generative AI report the export is from (search = AI Overviews and AI Mode combined).'),
      list: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/).optional().describe('keywords: save the list under this name.'),
      set: geoSetShape(z).optional().describe('run: create or update a tracked set (target domain, competitors, queries, devices).'),
      name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/).optional().describe('run or report: a saved set.'),
      format: z.enum(['markdown', 'csv']).default('markdown'),
      runs: z.number().int().min(1).max(100).default(10),
      job_id: z.string().regex(/^rj_[a-f0-9]{24}$/).optional().describe('page_changes: the research job.'),
      source_id: z.string().regex(/^S\d{1,4}$/).optional().describe('page_changes: the source in that job.'),
    }).strict(),
  };
}

export const simpleDescriptions = {
  search: 'Search Google and the open web together (default) or either one alone. Returns links, titles and snippets only: no AI Overview, no ads. Each result shows its Google rank and its rank on the other engines. Filters: time_range, site, exclude_sites, filetype, language, safe. Optional engines, device, location and session return each page once with its rank on every engine and the capture tags; lens, rules (block, lower, raise, pin, rewrite), listicles, archive and penalize_trackers refine the list.',
  read: 'Read one web page, PDF or image and return its clean text (saved as evidence). Use start_char to continue a long page.',
  research: 'Answer a question with cited sources: searches, reads the best pages and returns findings where every claim quotes a saved page. Waits up to wait_seconds; if not finished, returns job_id - call research again with that job_id to collect the answer.',
  verify: 'Re-check one citation from a research answer: is the quote still in the saved copy and on the live page, and does it support the claim?',
  status: 'What is working right now: search engines, Google, reading and research, in one short summary.',
  serp: 'Google results pages as data, by device (desktop, mobile, tablet) and session (signed out, signed in). capture searches now under every condition, saves each and returns them side by side; import saves a page captured elsewhere (a signed-in browser, DevTools device mode; surface ai_mode for a Google AI Mode page), checked against the session it claims; answers asks Google AI Mode, ChatGPT, Perplexity and Gemini and checks every citation against the real page; compare and history read saved searches; features returns the AI Overview, its cited sources, People Also Ask and other blocks; audit grades every AI Overview claim against the pages it cites and against independent sources found without Google.',
  export: 'Export a finished research answer as Markdown, JSON, Word or a signed evidence package that anyone can verify offline.',
  crawl: 'Crawl one public site and return page records, map its pages without reading them, or read its vehicle listings as normalised records.',
  track: 'Track search visibility over time: run a tracked set (target domain, competitors, queries, devices), report its trend, import a keyword list (TXT, CSV, TSV, Ahrefs or Semrush export) as its queries, report on a Search Console export (Performance by funnel stage and AI Overview, or the Generative AI report), or check whether a cited page changed since it was read.',
};

export const CORE_TOOLS = Object.freeze(['search', 'serp', 'read', 'research', 'export', 'verify', 'crawl', 'track', 'status']);

function withOperators(a) {
  return [a.query, a.site ? `site:${a.site}` : '', ...(a.exclude_sites || []).map(s => `-site:${s}`), a.filetype ? `filetype:${a.filetype}` : ''].filter(Boolean).join(' ');
}
function keep(a) {   // post-filter: engines that ignore operators still honour the request
  return url => {
    const h = host(url); if (!h) return false;
    if (a.site && !(h === a.site || h.endsWith('.' + a.site))) return false;
    if ((a.exclude_sites || []).some(s => h === s || h.endsWith('.' + s))) return false;
    if (a.filetype && !new URL(url).pathname.toLowerCase().endsWith('.' + a.filetype)) return false;
    return true;
  };
}
const SAFE = { moderate: '1', strict: '2', off: '0' };

export function createSimpleTools({ call, registry = null, store = () => null, audit = () => null, answers = null, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now, appUrl = null }) {
  const withGrid = (r, a) => { const u = r && Array.isArray(r.conditions) && r.conditions.length >= 2 ? gridUrl(appUrl, a) : null; return u ? { ...r, grid_url: u } : r; };
  // Rebuild S1: engines / device / location / session switch search to the provider registry (one record per page).
  async function unified(id, a, signal) {
    if (!registry) return { status: 'engines_unavailable', error: true };
    const ok = keep(a);
    // Lenses and domain rules: inline, saved by name, or the client's saved default rules.
    const st = store();
    let lens = a.lens;
    if (typeof lens === 'string') { lens = st?.pref(id, 'lens', lens); if (!lens) return { status: 'lens_not_found', error: true }; }
    if (a.save_lens) { if (!st || typeof a.lens !== 'object') return { status: 'invalid_arguments', error: true, reason: 'save_lens needs an inline lens and the SERP store' }; st.setPref(id, 'lens', a.save_lens, a.lens); }
    if (a.save_rules) { if (!st || !a.rules) return { status: 'invalid_arguments', error: true, reason: 'save_rules needs rules and the SERP store' }; st.setPref(id, 'rules', 'default', a.rules); }
    const rules = a.rules || st?.pref(id, 'rules', 'default') || null;
    let r;
    try {
      r = await registry.search({ query: withOperators(a), engines: a.engines, device: a.device, location: a.location, language: a.language,
        session: a.session, num: a.num, page: a.page, safe: a.safe, ...(a.time_range ? { time_range: a.time_range } : {}),
        ...(lens ? { lens } : {}), ...(rules ? { rules } : {}), ...(a.listicles ? { listicles: a.listicles } : {}), ...(a.archive ? { archive: true } : {}), ...(a.penalize_trackers ? { penalizeTrackers: true } : {}) }, { signal, clientID: id });
    } catch (e) { return { status: e?.code || 'search_failed', error: true }; }
    const results = r.results.filter(x => ok(x.url)).map((x, i) => ({ ...x, fused_rank: (a.page - 1) * a.num + i + 1 }));
    return { ...r, query: a.query, page: a.page, status: results.length ? r.status : (r.status === 'ok' || r.status === 'partial' ? 'no_results' : r.status), results };
  }
  async function search(id, a, signal) {
    if (a.engines !== undefined || a.device !== undefined || a.location !== undefined || a.session !== undefined || a.lens !== undefined || a.rules !== undefined || a.listicles !== undefined || a.archive || a.penalize_trackers) return unified(id, a, signal);
    const query = withOperators(a), ok = keep(a);
    if (a.sources === 'google') {
      const r = await call(id, 'google_search', { query, num: a.num, page: a.page, language: a.language, safe: a.safe === 'off' ? 'off' : 'active', ...(a.time_range ? { time_range: a.time_range } : {}) }, signal);
      const results = (r.results || []).filter(x => ok(x.url)).map((x, i) => ({ rank: (a.page - 1) * a.num + i + 1, title: x.title, url: x.url, snippet: x.snippet ?? x.content ?? null, google_rank: x.rank, other_ranks: {}, found_by: ['google'], ...(x.google_url ? { google_url: x.google_url } : {}) }));
      return { status: r.error ? r.status : results.length ? 'ok' : 'no_results', query: a.query, sources: 'google', page: a.page, google: { status: r.status, provider: r.provider || null, cached: Boolean(r.cached), ...googleRefusal(r) }, left_out: r.left_out || {}, results, ...(r.hint ? { hint: r.hint } : {}) };
    }
    if (a.sources === 'open') {
      const r = await call(id, 'research_search', { query, pageno: a.page, language: a.language, safesearch: SAFE[a.safe], num_results: Math.min(20, a.num * 2), ...(a.time_range ? { time_range: a.time_range === 'week' ? 'month' : a.time_range } : {}) }, signal);
      const seen = new Set(), results = [];
      for (const x of r.results || []) {
        const k = urlKey(x.url); if (!k || seen.has(k) || !ok(x.url)) continue; seen.add(k);
        const obs = x.ranking?.observations?.length ? x.ranking.observations : (x.engines || []).map(e => ({ engine: e, rank: x.source_rank || results.length + 1 }));
        const other = Object.fromEntries(obs.filter(o => !/^google/i.test(o.engine)).map(o => [o.engine, o.rank]));
        results.push({ rank: (a.page - 1) * a.num + results.length + 1, title: x.title, url: x.url, snippet: x.content ?? x.snippet ?? null, google_rank: null, other_ranks: other, found_by: Object.keys(other) });
        if (results.length >= a.num) break;
      }
      return { status: results.length ? 'ok' : (r.error ? r.status : 'no_results'), query: a.query, sources: 'open', page: a.page, engines: [...new Set(results.flatMap(x => x.found_by))], left_out: {}, results };
    }
    const r = await call(id, 'compare_search', { query, num: a.num, page: a.page, language: a.language, safesearch: SAFE[a.safe], ...(a.time_range ? { time_range: a.time_range } : {}) }, signal);
    const results = (r.results || []).filter(x => ok(x.url)).slice(0, a.num).map((x, i) => ({ rank: (a.page - 1) * a.num + i + 1, title: x.title, url: x.url, snippet: x.snippet ?? null, google_rank: x.google_rank ?? null, other_ranks: x.ranks || {},
      found_by: [...(x.google_rank != null ? ['google'] : []), ...Object.keys(x.ranks || {})], agreement: x.agreement, ...(x.google_url ? { google_url: x.google_url } : {}) }));
    return { status: results.length ? (r.status === 'partial' ? 'partial' : 'ok') : (r.status === 'failed' ? 'failed' : 'no_results'), query: a.query, sources: 'both', page: a.page,
      google: { status: r.google?.status ?? 'unknown', provider: r.google?.provider ?? null, cached: Boolean(r.google?.cached), ...googleRefusal(r.google), ...(r.google?.hint ? { hint: r.google.hint } : {}) },
      engines: r.others?.engines || [], summary: r.summary, left_out: r.google?.left_out || {}, results };
  }

  // Failed and cancelled jobs save a report too, so the answer carries the report's own outcome. A report that could not
  // be fetched, or that has no findings list, is an error. 'ok' with no findings must only ever mean "nothing was found".
  function answer(rep, jobId) {
    if (rep?.error) return { ...rep, job_id: jobId };
    const r = rep?.report;
    if (!r || !Array.isArray(r.findings)) return { status: 'invalid_report', error: true, job_id: jobId, next: 'call research again with this job_id' };
    const sources = Object.fromEntries((r.sources || []).map(s => [s.source_id, { title: s.title || null, url: s.url, captured_at: s.captured_at }]));
    const ended = ['failed', 'cancelled'].includes(r.status) ? { status: r.status, stop_reason: r.stop_reason ?? null } : { status: 'ok' };
    return { ...ended, job_id: r.job_id, question: r.objective, summary: r.summary || null,
      findings: (r.findings || []).map(f => ({ claim: f.claim, citations: (f.citations || []).map(c => ({ source_id: c.source_id, url: c.url, quote: c.quote, support: c.semantic_support?.label || null })) })),
      sources, gaps: r.gaps || [], contradictions: r.contradictions || [], limitations: r.limitations || [], report_sha256: rep.report_sha256,
      next: 'verify any citation with verify(job_id, source_id, quote); export with research_export if granted.' };
  }
  async function research(id, a, signal) {
    let jobId = a.job_id;
    if (!jobId) {
      const s = await call(id, 'research_start', { objective: a.question, depth: a.depth }, signal);
      if (s.error || !s.job_id) return s;
      jobId = s.job_id;
    }
    const deadline = now() + a.wait_seconds * 1000;
    for (;;) {
      const p = await call(id, 'research_progress', { job_id: jobId, after_seq: 1e9 }, signal);
      if (p.error) return p;
      if (p.report_ready) return answer(await call(id, 'research_report', { job_id: jobId }, signal), jobId);
      if (['failed', 'cancelled'].includes(p.state)) return { status: p.state, job_id: jobId, stop_reason: p.stop_reason, warnings: p.warnings };
      if (now() >= deadline || signal?.aborted) return { status: 'running', job_id: jobId, state: p.state, elapsed_seconds: p.elapsed_seconds, usage: p.usage, next: 'call research with this job_id to collect the answer' };
      await sleep(Math.min(2000, Math.max(200, deadline - now())));
    }
  }
  async function status(id, signal) {
    const s = await call(id, 'research_status', {}, signal);
    if (s.error) return s;
    const g = s.google || {}, sr = s.search || {};
    const providers = Object.fromEntries(Object.entries(g.providers || {}).filter(([, v]) => v.configured).map(([k, v]) => [k, { used_today: v.used_today, daily_limit: v.daily_limit }]));
    return { status: 'ok', version: s.version,
      search: { engines: sr.engines || sr.configured_engines || null, cooling_down: sr.cooldowns || sr.cooling_down || null },
      google: { providers, cached_queries: g.cache_entries ?? 0 },
      reading: { formats: s.page_formats, firecrawl: Boolean(s.firecrawl?.enabled), browser: Boolean(s.camoufox?.enabled) },
      research: { enabled: Boolean(s.research_jobs?.enabled), model: s.model_mode ?? s.model ?? null },
      crawler: Boolean(s.crawler?.enabled),
      answer_engines: s.answer_engines ? { engines: s.answer_engines.engines, ...(s.answer_engines.openrouter?.enabled ? { spent_usd_today: s.answer_engines.openrouter.spent_usd_today, daily_usd_cap: s.answer_engines.openrouter.daily_usd_cap } : {}) } : null };
  }
  // serp, export, crawl and track — one entry point each over the detailed tools and the SERP store.
  async function serp(id, a, signal) {
    if (a.action === 'features') return call(id, 'serp_features', { query: a.query, language: a.language, device: a.devices[0], samples: a.samples,
      ...(a.country ? { country: a.country } : {}), ...(a.target_domain ? { target_domain: a.target_domain } : {}) }, signal);
    if (a.action === 'answers') {
      if (!answers) return { status: 'answer_engines_disabled', error: true };
      return answers.run(id, { query: a.query, engines: a.answer_engines || DEFAULT_ANSWER_ENGINES, device: a.devices[0], session: a.sessions[0], location: a.location ?? null,
        language: a.language, check_citations: a.check_citations, target_domain: a.target_domain ?? null }, { signal });
    }
    if (a.action === 'import' && a.surface === 'ai_mode') return answers ? answers.importAiMode(id, a, { signal }) : { status: 'answer_engines_disabled', error: true };
    const st = store();
    if (!st) return { status: 'serp_store_disabled', error: true };
    if (a.action === 'audit' || a.action === 'audit_report') {
      const au = audit(id); if (!au) return { status: 'serp_store_disabled', error: true };
      if (a.action === 'audit_report') return au.report(id, { query: a.query, format: a.format });
      let overviewId = a.overview_id;
      if (!overviewId) {
        const f = await call(id, 'serp_features', { query: a.query, language: a.language, device: a.devices[0], samples: 1, ...(a.country ? { country: a.country } : {}) }, signal);
        if (f?.error) return f;
        const c = au.capture(id, f, { device: a.devices[0], session: 'signed_out', location: a.location ?? null, language: a.language });
        if (c.status !== 'ok') return { ...c, provider: f.provider, coverage: f.coverage };
        overviewId = c.overview_id;
      }
      return au.evaluate(id, overviewId, { independent: a.independent, signal });
    }
    if (a.action === 'import') return importSerp(id, a, { store: st });
    if (a.action === 'history') {
      const searches = st.history(id, { query: a.query, limit: a.limit });
      // with_results: each search's top 10 (rank, url, url_key), so two captures can be compared without another call
      if (a.with_results) for (const s of searches) s.results = (st.results(id, s.id) || []).slice(0, 10).map(r => ({ rank: r.fused_rank, url: r.url, url_key: r.url_key, ...(r.url_exact === false ? { url_exact: false } : {}) }));
      return { status: 'ok', query: a.query, searches };
    }
    const conditions = a.devices.flatMap(device => a.sessions.map(session => ({ device, session, location: a.location ?? null, language: a.language })));
    if (a.action === 'compare') return conditions.length < 2 ? { status: 'invalid_arguments', error: true, reason: 'compare needs at least two devices or sessions' } : withGrid(st.compare(id, { query: a.query, conditions }), a);
    if (!registry) return { status: 'search_unavailable', error: true };
    const captured = [];
    for (const c of conditions) {
      if (signal?.aborted) break;
      const runs = [];
      for (let look = 0; look < (a.looks || 1) && !signal?.aborted; look++) {
        let r;
        // a capture is a new observation: never answered from the search cache (repeated looks and drift would compare copies)
        try { r = await registry.search({ query: a.query, engines: a.engines, device: c.device, session: c.session, location: c.location, language: c.language, num: a.num, fresh: true, store: true }, { signal, clientID: id }); }
        catch (e) { runs.push({ status: e?.code || 'search_failed' }); continue; }
        // An empty capture is saved only when every engine asked really answered; otherwise a later compare would read a
        // failed engine as every page having disappeared.
        const empty = r.status === 'no_results' && !Object.values(r.engines || {}).some(e => e?.state === 'failed');
        const search_id = r.results.length || empty ? st.saveSearch(id, r, { source: 'serp', label: a.looks > 1 ? `look ${look + 1}/${a.looks}` : null }) : null;
        runs.push({ status: r.status, search_id, r });
      }
      const last = [...runs].reverse().find(x => x.r) || runs[runs.length - 1] || { status: 'cancelled' };
      captured.push({ condition: `${c.device}/${c.session}`, status: last.status, search_id: last.search_id ?? null, coverage: last.r?.coverage, engines: last.r?.engines, left_out: last.r?.left_out,
        ...(a.looks > 1 ? { looks: lookStats(runs) } : {}), ...(conditions.length === 1 && last.r ? { results: last.r.results } : {}) });
    }
    if (conditions.length === 1) return { status: captured[0]?.status || 'cancelled', query: a.query, ...captured[0] };
    return withGrid({ ...st.compare(id, { query: a.query, conditions }), captured }, a);
  }
  async function crawl(id, a, signal) {
    if (a.action === 'map') return call(id, 'map_site', { url: a.url, limit: a.limit, ...(a.search ? { search: a.search } : {}) }, signal);
    const shared = { start_urls: [a.url], mode: a.follow, max_pages: a.max_pages, max_depth: a.max_depth,
      ...(a.include_patterns ? { include_patterns: a.include_patterns } : {}), ...(a.exclude_patterns ? { exclude_patterns: a.exclude_patterns } : {}), ...(a.selectors ? { selectors: a.selectors } : {}),
      ...(a.render === 'browser' ? { render: 'browser' } : {}), ...(a.device ? { device: a.device } : {}) };
    return call(id, a.action === 'listings' ? 'crawl_inventory' : 'crawl_site', shared, signal);
  }
  // A Search Console export: nothing is stored; the AI Overview column comes from overviews SerpVet saved for the same queries.
  function searchConsole(id, a) {
    if (!a.content) return { status: 'invalid_arguments', error: true, reason: 'search_console needs content (a Search Console export as CSV)' };
    const cur = parseCsv(a.content), kind = detectExport(cur);
    const unknown = { status: 'unknown_export', error: true, reason: 'expected a Search Console Performance export (query, clicks, impressions) or a Generative AI report export (page, country, device or date, impressions)' };
    if (!kind) return unknown;
    if (a.ai_content) {
      const ai = parseCsv(a.ai_content);
      if (detectExport(ai) !== 'generative_ai' || kind !== 'performance') return { ...unknown, reason: 'ai_content must be a Generative AI report export and content a Performance export by the same page or date' };
      const r = generativeAiReport(ai, { performance: cur, surface: a.ai_report }); return r.error ? r : { ...r, markdown: generativeAiMarkdown(r) };
    }
    if (kind === 'generative_ai') { const r = generativeAiReport(cur, { surface: a.ai_report }); return r.error ? r : { ...r, markdown: generativeAiMarkdown(r) }; }
    const rows = a.previous_content ? [...normalizeRows(parseCsv(a.previous_content), 'previous'), ...normalizeRows(cur, 'current')] : normalizeRows(cur);
    if (!rows.length) return { status: 'no_usable_rows', error: true, reason: 'need query, clicks and impressions for two periods: a period column (previous, current) or previous_content plus content' };
    const st = store(), looks = [];
    if (st) for (const q of [...new Set(rows.map(r => r.query))].slice(0, 500)) for (const o of st.aiOverviews(id, { query: q, limit: 20 })) looks.push({ query: q, device: o.device, blocks: { ai_overview: 1 } });
    const report = gscReport(rows, looks);
    return { status: 'ok', export: 'performance', ai_overview_source: st ? 'AI Overviews SerpVet saved for these queries (serp features, audit); other queries show as not looked at' : 'serp store disabled: AI Overview not known',
      ...report, markdown: reportMarkdown(report) };
  }
  async function track(id, a, signal) {
    if (a.action === 'keywords') {
      if (!a.content) return { status: 'invalid_arguments', error: true, reason: 'keywords needs content' };
      const k = parseKeywords(a.content);
      if (k.format === 'unrecognized_table') return { status: 'unrecognized_file', error: true, format: k.format, header: k.header,
        reason: 'no keyword column: name it keyword, query, top queries, search term or grounding query (or send one keyword per line)' };
      if (!k.rows.length) return { status: 'no_keywords', error: true, format: k.format };
      if (a.list) { const st = store(); if (!st) return { status: 'serp_store_disabled', error: true }; st.saveKeywords(id, a.list, k.rows); }
      return { status: 'ok', format: k.format, provider: k.provider, rows: k.rows.length, queries: k.queries.length, duplicates_dropped: k.duplicates_dropped, ...(a.list ? { saved_as: a.list } : {}),
        set_queries: k.queries.slice(0, 50).map(query => ({ query })), sample: k.rows.slice(0, 10),
        next: 'pass set_queries as the queries of a tracked set: track { set: { name, target_domain, queries } }' };
    }
    if (a.action === 'search_console') return searchConsole(id, a);
    if (a.action === 'page_changes') return a.job_id && a.source_id ? call(id, 'page_changes', { job_id: a.job_id, source_id: a.source_id }, signal) : { status: 'invalid_arguments', error: true, reason: 'page_changes needs job_id and source_id' };
    if (a.action === 'report') return a.name ? call(id, 'geo_report', { name: a.name, format: a.format, runs: a.runs }, signal) : { status: 'invalid_arguments', error: true, reason: 'report needs name' };
    if (Boolean(a.set) === Boolean(a.name)) return { status: 'invalid_arguments', error: true, reason: 'run needs exactly one of set or name' };
    return call(id, 'geo_track_run', a.set ? { set: a.set } : { name: a.name }, signal);
  }
  return {
    async handle(id, name, args, signal) {
      if (name === 'search') return search(id, args, signal);
      if (name === 'serp') return serp(id, args, signal);
      if (name === 'export') return call(id, 'research_export', args, signal);
      if (name === 'crawl') return crawl(id, args, signal);
      if (name === 'track') return track(id, args, signal);
      if (name === 'read') return call(id, 'read_page', { url: args.url, max_chars: args.max_chars, start_char: args.start_char }, signal);
      if (name === 'research') return research(id, args, signal);
      if (name === 'verify') return call(id, 'verify_citation', args, signal);
      if (name === 'status') return status(id, signal);
      return { status: 'unknown_tool', error: true };
    },
  };
}

// 95% Wilson score interval for k successes in n trials.
export function wilson(k, n, z = 1.96) {
  if (!n) return null;
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)].map(x => Math.round(x * 1000) / 1000);
}

// Several looks at one condition -> how stable it was. Pages are compared by their saved url_key.
export function lookStats(runs) {
  const ok = runs.filter(x => x.r);
  const n = ok.length, shown = ok.filter(x => (x.r.left_out?.ai_overview || 0) > 0).length;
  const byPage = new Map();
  ok.forEach((x, i) => (x.r.results || []).forEach(res => {
    const key = res.url_key || res.url, rank = res.fused_rank ?? res.rank ?? null;
    const e = byPage.get(key) || { url: res.url, ranks: Array(n).fill(null) }; e.ranks[i] = rank; byPage.set(key, e);
  }));
  const pages = [...byPage.values()].map(e => {
    const seen = e.ranks.filter(r => r !== null);
    return { url: e.url, seen_in: seen.length, ranks: e.ranks, best: Math.min(...seen), worst: Math.max(...seen) };
  }).sort((a, b) => b.seen_in - a.seen_in || a.best - b.best);
  const sets = ok.map(x => new Set((x.r.results || []).slice(0, 10).map(r => r.url_key || r.url)));
  const pairs = [];
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) {
    const u = new Set([...sets[i], ...sets[j]]); pairs.push(u.size ? [...sets[i]].filter(k => sets[j].has(k)).length / u.size : 1);
  }
  return {
    requested: runs.length, completed: n, search_ids: ok.map(x => x.search_id),
    ai_overview: { shown, of: n, rate: n ? Math.round(shown / n * 1000) / 1000 : null, interval_95: wilson(shown, n) },
    top10_overlap_mean: pairs.length ? Math.round(pairs.reduce((a, b) => a + b, 0) / pairs.length * 1000) / 1000 : null,
    in_every_look: pages.filter(p => p.seen_in === n).length, pages: pages.slice(0, 20),
  };
}
