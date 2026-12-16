// GEO / search-visibility tracker.
// A tracked set is a target domain, optional competitor domains, a list of queries and optional target pages.
// Each run searches every query through the gateway's own engines (SearXNG routes, browser routes), records where the
// target and competitors rank and which domains fill the top results, and hashes the tracked pages to spot changes.
// With serp_features on, each query also gets a Google SERP-features look (serp-features.mjs, via the SerpApi/Serper
// key): AI Overview shown or not, whether the target and competitors are cited in it, featured snippet and People Also
// Ask ownership. Runs are appended per client, so the report shows visibility, share of voice and AI Overview
// citations over time.
// With answer_engines set, each query is also asked of answer engines (Google AI Mode, ChatGPT, Perplexity, Gemini through
// OpenRouter): whether the target and competitors are cited or named, which domains are cited, and how many citations
// the cited pages actually support (answers/answers.mjs). Gemini there uses OpenRouter's Exa search, not Google grounding.
// Gemini grounded results are never collected or analyzed here (the Gemini API terms forbid it; see docs/SEARCH.md#google-grounded-answers).
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { mergeRecords, captureTags } from './search/record.mjs';

// One Markdown table cell: backslashes and pipes escaped, line breaks folded.
const cell = v => String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
const DOMAIN = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const geoSetShape = z => z.object({
  name: z.string().regex(SLUG),
  target_domain: z.string().toLowerCase().regex(DOMAIN),
  competitors: z.array(z.string().toLowerCase().regex(DOMAIN)).max(10).default([]),
  queries: z.array(z.object({ query: z.string().trim().min(2).max(300), engines: z.array(z.string().min(1).max(40)).max(5).optional() }).strict()).min(1).max(50),
  track_pages: z.array(z.string().url().max(2048)).max(20).default([]),
  top_n: z.number().int().min(3).max(20).default(10),
  serp_features: z.boolean().default(false),
  serp_samples: z.number().int().min(1).max(3).default(1),
  country: z.string().regex(/^[a-z]{2}$/).optional(),
  language: z.string().regex(/^[a-z]{2}$/).default('en'),
  // each query runs once per device, under one session and an optional market.
  devices: z.array(z.enum(['desktop', 'mobile', 'tablet'])).min(1).max(3).default(['desktop']),
  session: z.enum(['signed_out', 'signed_in', 'signed_in_unpersonalized']).default('signed_out'),
  location: z.string().trim().min(2).max(80).optional(),
  // answer engines asked each query once (on the first device); brand names count as a mention of the target
  answer_engines: z.array(z.enum(['google_ai_mode', 'chatgpt', 'perplexity', 'gemini'])).max(4).default([]),
  check_citations: z.boolean().default(true),
  brands: z.array(z.string().trim().min(3).max(60)).max(5).default([]),
}).strict();

const hostOf = u => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const inDomain = (h, d) => h === d || h.endsWith('.' + d);
const round = (n, p = 3) => Math.round(n * 10 ** p) / 10 ** p;

// Pure: one query's search results → ranks and top domains.
export function scoreResults(results, set) {
  const top = (results || []).slice(0, set.top_n).map((r, i) => ({ rank: i + 1, host: hostOf(r.url), url: r.url }));
  const rankOf = d => top.find(t => inDomain(t.host, d))?.rank ?? null;
  const countOf = d => top.filter(t => inDomain(t.host, d)).length;
  const domains = [...new Set(top.map(t => t.host).filter(Boolean))];
  return {
    target: { rank: rankOf(set.target_domain), results_in_top: countOf(set.target_domain), url: top.find(t => inDomain(t.host, set.target_domain))?.url ?? null },
    competitors: Object.fromEntries(set.competitors.map(c => [c, { rank: rankOf(c), results_in_top: countOf(c) }])),
    top_domains: domains.slice(0, set.top_n), results_counted: top.length,
  };
}

// Pure: aggregate one run's per-query scores.
export function summarize(queries, set) {
  const ok = queries.filter(q => q.status === 'ok');
  const slots = ok.reduce((n, q) => n + q.results_counted, 0) || 0;
  const vis = d => ok.length ? round(ok.filter(q => (d === set.target_domain ? q.target : q.competitors[d])?.rank != null).length / ok.length) : null;
  const sov = d => slots ? round(ok.reduce((n, q) => n + ((d === set.target_domain ? q.target : q.competitors[d])?.results_in_top || 0), 0) / slots) : null;
  const ranks = ok.map(q => q.target.rank).filter(r => r != null);
  return {
    queries_ok: ok.length, queries_failed: queries.length - ok.length,
    target: { visibility: vis(set.target_domain), share_of_voice: sov(set.target_domain), avg_rank: ranks.length ? round(ranks.reduce((a, b) => a + b, 0) / ranks.length, 2) : null },
    competitors: Object.fromEntries(set.competitors.map(c => [c, { visibility: vis(c), share_of_voice: sov(c) }])),
  };
}

// Pure: one serp_features result → what the tracker keeps for a query (no raw text, just the facts that trend).
export function serpOf(r, set) {
  if (!r || r.status !== 'ok') return { status: r?.status || 'serp_failed' };
  const last = r.snapshots.at(-1), aio = r.summary.ai_overview;
  const citedBy = d => last.ai_overview?.citations === 'listed' ? last.ai_overview.cited_domains.some(h => inDomain(h, d)) : null;
  return { status: 'ok', provider: r.provider, coverage: r.coverage, samples: r.summary.samples,
    ai_overview_trigger_rate: aio.trigger_rate, ai_overview_segment: r.target?.ai_overview_segment ?? null,
    target_cited_samples: aio.target_cited ?? null, citations_listed_samples: aio.citations_listed,
    competitors_cited: Object.fromEntries(set.competitors.map(c => [c, citedBy(c)])),
    ai_overview_cited_domains: aio.cited_domains.slice(0, 8).map(d => d.domain),
    featured_snippet_owner: last.featured_snippet?.domain ?? null, target_owns_snippet: r.target?.featured_snippet_owner ?? null,
    paa_questions: last.people_also_ask.map(q => q.question).slice(0, 8), target_paa_answers: r.target?.paa_answers_owned ?? 0,
    features: Object.entries(last.present).filter(([, v]) => v).map(([k]) => k),
    shopping_shown: Boolean(last.present.shopping || r.summary.feature_rates?.shopping > 0), raw_sha256: last.raw_sha256 };
}

// Pure: one answers() result -> what the tracker keeps per engine for a query (no answer text, just facts that trend).
export function answersOf(r, set) {
  const out = {};
  for (const a of r?.answers || []) {
    if (a.status !== 'ok') { out[a.engine] = { status: a.status }; continue; }
    const v = a.visibility || {}, c = a.citation_check || null;
    out[a.engine] = { status: 'ok', target_cited: Boolean(v.target?.cited), target_mentioned: Boolean(v.target?.mentioned),
      competitors_cited: Object.fromEntries(set.competitors.map(d => [d, Boolean(v.competitors?.[d]?.cited)])),
      cited_domains: (v.cited_domains || []).slice(0, 8), citations: (a.citations || []).length,
      ...(c ? { checked: c.checked, supported: c.supported, partial: c.partial || 0, unsupported: c.unsupported, contradicted: c.contradicted || 0, unreachable: (c.unreachable || 0) + (c.page_gone || 0) + (c.blocked || 0), citation_fidelity: c.citation_fidelity } : {}),
      ...(a.answer_id ? { answer_id: a.answer_id } : {}) };
  }
  return out;
}

// Pure: answer-engine totals for one run, per engine.
export function summarizeAnswers(queries, set) {
  const engines = [...new Set(queries.flatMap(q => Object.keys(q.answers || {})))];
  const rate = (a, b) => b ? round(a / b) : null;
  return Object.fromEntries(engines.map(e => {
    const ok = queries.map(q => q.answers?.[e]).filter(x => x?.status === 'ok');
    const sup = ok.reduce((n, x) => n + (x.supported || 0), 0), judged = ok.reduce((n, x) => n + (x.supported || 0) + (x.partial || 0) + (x.unsupported || 0) + (x.contradicted || 0), 0);
    return [e, { queries_answered: ok.length, queries_failed: queries.filter(q => q.answers?.[e] && q.answers[e].status !== 'ok').length,
      target_cited_queries: ok.filter(x => x.target_cited).length, target_citation_share: rate(ok.filter(x => x.target_cited).length, ok.length),
      target_mentioned_queries: ok.filter(x => x.target_mentioned).length, target_mention_share: rate(ok.filter(x => x.target_mentioned).length, ok.length),
      competitors: Object.fromEntries(set.competitors.map(c => [c, { citation_share: rate(ok.filter(x => x.competitors_cited?.[c]).length, ok.length) }])),
      citations: ok.reduce((n, x) => n + (x.citations || 0), 0), citations_supported: sup, citation_support_rate: rate(sup, judged) }];
  }));
}

// Pure: AI Overview and SERP-feature totals for one run.
export function summarizeSerp(queries, set) {
  const ok = queries.filter(q => q.serp?.status === 'ok');
  const withAio = ok.filter(q => q.serp.ai_overview_trigger_rate > 0);
  const listed = withAio.filter(q => q.serp.citations_listed_samples > 0);
  const segments = {}; for (const q of ok) segments[q.serp.ai_overview_segment || 'unknown'] = (segments[q.serp.ai_overview_segment || 'unknown'] || 0) + 1;
  const rate = (a, b) => b ? round(a / b) : null;
  return {
    queries_checked: ok.length, queries_failed: queries.filter(q => q.serp && q.serp.status !== 'ok').length,
    ai_overview_queries: withAio.length, ai_overview_share: rate(withAio.length, ok.length),
    target_cited_queries: listed.filter(q => q.serp.target_cited_samples > 0).length,
    target_citation_share: rate(listed.filter(q => q.serp.target_cited_samples > 0).length, listed.length),
    competitors: Object.fromEntries(set.competitors.map(c => [c, { cited_queries: listed.filter(q => q.serp.competitors_cited[c]).length, citation_share: rate(listed.filter(q => q.serp.competitors_cited[c]).length, listed.length) }])),
    segments, snippets_owned: ok.filter(q => q.serp.target_owns_snippet).length, paa_answers_owned: ok.reduce((n, q) => n + (q.serp.target_paa_answers || 0), 0),
    shopping_queries: ok.filter(q => q.serp.shopping_shown).length, shopping_share: rate(ok.filter(q => q.serp.shopping_shown).length, ok.length),
  };
}

// a search answer in either shape (registry records, or the older engine list) -> one store record.
export function asStoreAnswer(r, { query, device = 'desktop', session = 'signed_out', location = null, language = 'en', engines = null, now = new Date() } = {}) {
  if (r?.request && Array.isArray(r.results) && r.results.every(x => x.url_key)) return r;
  const tags = captureTags({ device, session, location, language }, r?.fetched_at || now.toISOString());
  const items = Array.isArray(r?.results) ? r.results : [];
  return { status: r?.status || 'unknown', query, request: { engines: engines || 'free', device, location, language, session, num: items.length },
    results: mergeRecords([{ provider: 'searxng', items }], { limit: Math.max(1, items.length), tags }), engines: {}, left_out: {}, fetched_at: tags.fetched_at };
}

export class GeoTracker {
  // store: a SerpStore (search/store.mjs). Without one, runs stay in runs.jsonl only (as in v1.x).
  // storeFor: a function returning the store, so it is opened only when a run or report needs it.
  constructor({ root, now = () => Date.now(), store = null, storeFor = null }) { this.root = root; this.now = now; this._store = store; this._storeFor = storeFor; }
  get store() { return this._storeFor ? this._storeFor() : this._store; }
  #dir(clientID, name) { if (!/^[a-z0-9_-]{1,60}$/.test(clientID) || !SLUG.test(name)) throw Error('invalid_arguments'); const d = join(this.root, 'geo', clientID, name); mkdirSync(d, { recursive: true }); return d; }
  #jsonl(dir) { const f = join(dir, 'runs.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; }
  // Runs live in the SERP store; runs.jsonl is still appended so a rollback to the previous release keeps its history.
  #runs(dir, clientID, name) {
    if (!this.store) return this.#jsonl(dir);
    this.store.importGeoRuns(clientID, name, this.#jsonl(dir));
    return this.store.geoRuns(clientID, name);
  }

  async run(clientID, { set, name }, { search, read, features, answers = null, signal } = {}) {
    let dir;
    if (!set) { dir = this.#dir(clientID, name); const f = join(dir, 'set.json'); if (!existsSync(f)) return { status: 'geo_set_not_found', error: true }; set = JSON.parse(readFileSync(f, 'utf8')); }
    else { dir = this.#dir(clientID, set.name); writeFileSync(join(dir, 'set.json'), JSON.stringify(set, null, 2)); }
    const setName = set.name;
    const previous = this.#runs(dir, clientID, setName).at(-1);
    const devices = set.devices || ['desktop'], session = set.session || 'signed_out', location = set.location || null;
    const queries = [];
    for (const q of set.queries) for (const device of devices) {
      const tag = devices.length > 1 || device !== 'desktop' ? { device } : {};
      if (signal?.aborted) { queries.push({ query: q.query, ...tag, status: 'cancelled' }); continue; }
      const conditions = device !== 'desktop' || session !== 'signed_out' || location ? { device, session, ...(location ? { location } : {}) } : {};
      try {
        const r = await search({ query: q.query, ...(q.engines ? { engines: q.engines } : {}), ...conditions }, signal);
        const ok = Array.isArray(r?.results) && (r.status === 'ok' || r.status === 'partial' || r.results.length);
        if (this.store && Array.isArray(r?.results)) {
          try { this.store.saveSearch(clientID, asStoreAnswer(r, { query: q.query, device, session, location, language: set.language || 'en', engines: q.engines, now: new Date(this.now()) }), { source: 'geo', label: setName }); } catch {}
        }
        const engines = [...new Set(r?.results?.flatMap?.(x => x.engines || (x.engine ? [x.engine] : Object.keys(x.ranks || {}))) || [])];
        queries.push(ok ? { query: q.query, ...tag, status: 'ok', search_status: r.status, engines, ...scoreResults(r.results, set) } : { query: q.query, ...tag, status: r?.status || 'search_failed' });
      } catch (e) { queries.push({ query: q.query, ...tag, status: e?.code || 'search_failed' }); }
      if (device !== devices[0]) continue;   // SERP features and answer engines are asked once per query (both are billed or capped)
      if (set.answer_engines?.length && answers && !signal?.aborted) {
        try { queries.at(-1).answers = answersOf(await answers({ query: q.query, engines: set.answer_engines, device, session, location, language: set.language || 'en',
          check_citations: set.check_citations !== false, target_domain: set.target_domain, brands: set.brands || [], competitors: set.competitors }, signal), set); }
        catch (e) { queries.at(-1).answers = Object.fromEntries(set.answer_engines.map(x => [x, { status: e?.code || 'answer_failed' }])); }
      }
      if (set.serp_features && features && !signal?.aborted) {
        try { queries.at(-1).serp = serpOf(await features({ query: q.query, samples: set.serp_samples, target_domain: set.target_domain, language: set.language || 'en', ...(set.country ? { country: set.country } : {}) }, signal), set); }
        catch (e) { queries.at(-1).serp = { status: e?.code || 'serp_failed' }; }
      }
    }
    const pages = [];
    for (const url of set.track_pages) {
      const prev = previous?.pages?.find(p => p.url === url);
      try {
        const p = await read(url, signal);
        const hash = p.content_hash || createHash('sha256').update(p.text || '').digest('hex');
        pages.push({ url, status: 'ok', content_hash: hash, title: p.title ?? null, changed_since_last_run: prev?.content_hash ? prev.content_hash !== hash : null });
      } catch (e) { pages.push({ url, status: e?.code || 'read_failed', changed_since_last_run: null }); }
    }
    const first = queries.filter(q => (q.device || 'desktop') === devices[0]);
    const summary = summarize(first, set); if (set.serp_features) summary.serp = summarizeSerp(first, set);
    if (set.answer_engines?.length) summary.answers = summarizeAnswers(first, set);
    if (devices.length > 1) summary.by_device = Object.fromEntries(devices.map(d => [d, summarize(queries.filter(q => (q.device || 'desktop') === d), set)]));
    const record = { run_at: new Date(this.now()).toISOString(), set: set.name, target_domain: set.target_domain, ...(devices.length > 1 || devices[0] !== 'desktop' || session !== 'signed_out' || location ? { conditions: { devices, session, location } } : {}), summary, queries, pages };
    appendFileSync(join(dir, 'runs.jsonl'), JSON.stringify(record) + '\n');
    if (this.store) this.store.saveGeoRun(clientID, setName, record);
    return { status: record.summary.queries_ok ? (record.summary.queries_failed ? 'partial' : 'ok') : 'failed', ...record, previous_run_at: previous?.run_at ?? null };
  }

  // Saved AI Overview evaluations for each tracked query (newest first from the store); [] without a store.
  #audits(clientID, set) {
    const st = this.store; if (!st?.evaluations) return [];
    const out = [];
    for (const q of [...new Set(set.queries.map(x => x.query))]) {
      let evs = []; try { evs = st.evaluations(clientID, { query: q, limit: 50 }); } catch { evs = []; }
      if (evs.length) out.push({ query: q, latest: evs[0], count: evs.length });
    }
    return out;
  }

  report(clientID, { name, format = 'markdown', runs = 10 }) {
    const dir = this.#dir(clientID, name);
    const all = this.#runs(dir, clientID, name); if (!all.length) return { status: 'geo_no_runs', error: true };
    const set = JSON.parse(readFileSync(join(dir, 'set.json'), 'utf8'));
    const recent = all.slice(-runs);
    const pct = v => v == null ? '–' : Math.round(v * 100) + '%';
    if (format === 'csv') {
      const serp = Boolean(set.serp_features);
      const dev = recent.some(r => r.queries.some(q => q.device));
      const ae = [...new Set(recent.flatMap(r => r.queries.flatMap(q => Object.keys(q.answers || {}))))];
      const head = ['run_at', 'query', ...(dev ? ['device'] : []), 'target_rank', ...set.competitors.map(c => c + '_rank'), 'top_domains', ...(serp ? ['ai_overview_trigger_rate', 'ai_overview_segment', 'ai_overview_cited_domains', 'featured_snippet_owner', 'target_paa_answers', 'serp_features'] : []), ...ae.flatMap(e => [e + '_status', e + '_target_cited', e + '_target_named', e + '_citations', e + '_supported'])];
      const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      const sv = q => !serp ? [] : q.serp?.status === 'ok' ? [q.serp.ai_overview_trigger_rate, q.serp.ai_overview_segment, q.serp.ai_overview_cited_domains.join(' '), q.serp.featured_snippet_owner, q.serp.target_paa_answers, q.serp.features.join(' ')] : [q.serp?.status ?? '', '', '', '', '', ''];
      const av = q => ae.flatMap(e => { const a = q.answers?.[e]; return !a ? ['', '', '', '', ''] : [a.status, a.status === 'ok' ? a.target_cited : '', a.status === 'ok' ? a.target_mentioned : '', a.citations ?? '', a.supported ?? '']; });
      const rows = recent.flatMap(r => r.queries.map(q => [r.run_at, q.query, ...(dev ? [q.device || 'desktop'] : []), q.target?.rank, ...set.competitors.map(c => q.competitors?.[c]?.rank), (q.top_domains || []).join(' '), ...sv(q), ...av(q)].map(esc).join(',')));
      return { status: 'ok', format: 'csv', content: [head.join(','), ...rows].join('\n') + '\n', runs: recent.length };
    }
    const last = recent.at(-1);
    const lines = [`# Search visibility: ${set.target_domain}`, '', `Set \`${set.name}\` · ${set.queries.length} queries · top ${set.top_n} results · ${recent.length} run(s), latest ${last.run_at}`, '',
      '## Trend', '', `| Run | Visibility | Share of voice | Avg rank |${set.competitors.map(c => ` ${c} visibility |`).join('')}`, `|---|---|---|---|${set.competitors.map(() => '---|').join('')}`,
      ...recent.map(r => `| ${r.run_at.slice(0, 16).replace('T', ' ')} | ${pct(r.summary.target.visibility)} | ${pct(r.summary.target.share_of_voice)} | ${r.summary.target.avg_rank ?? '–'} |${set.competitors.map(c => ` ${pct(r.summary.competitors[c]?.visibility)} |`).join('')}`),
      '', '## Latest run by query', '', '| Query | Target rank | Top domains |', '|---|---|---|',
      ...last.queries.map(q => `| ${cell(q.query)}${q.device ? ` (${q.device})` : ''} | ${q.status !== 'ok' ? q.status : q.target.rank ?? 'not in top ' + set.top_n} | ${(q.top_domains || []).slice(0, 5).join(', ')} |`)];
    if (last.summary.by_device) {
      const bd = last.summary.by_device;
      lines.push('', '## By device (latest run)', '', '| Device | Visibility | Share of voice | Avg rank |', '|---|---|---|---|',
        ...Object.entries(bd).map(([d, v]) => `| ${d} | ${pct(v.target.visibility)} | ${pct(v.target.share_of_voice)} | ${v.target.avg_rank ?? '–'} |`),
        '', `_Session: ${last.conditions?.session || 'signed_out'}${last.conditions?.location ? `; market: ${last.conditions.location}` : ''}. Mobile and tablet are emulated (browser user agent and viewport, or the SERP API's device setting), not physical devices._`);
    }
    const SEG = { no_ai_overview: 'no AI Overview', ai_overview_cited: 'AI Overview, target cited', ai_overview_not_cited: 'AI Overview, target not cited', ai_overview_citations_unknown: 'AI Overview, citations unknown' };
    if (last.summary.serp) {
      const sp = last.summary.serp;
      lines.push('', '## AI Overviews and SERP features', '',
        `AI Overview shown for ${sp.ai_overview_queries} of ${sp.queries_checked} queries (${pct(sp.ai_overview_share)}). ${set.target_domain} cited in ${sp.target_cited_queries} of the AI Overviews that listed sources (${pct(sp.target_citation_share)}).` +
        (set.competitors.length ? ' ' + set.competitors.map(c => `${c}: ${pct(sp.competitors[c]?.citation_share)}`).join(', ') + '.' : ''),
        `Featured snippets owned: ${sp.snippets_owned}. People Also Ask answers owned: ${sp.paa_answers_owned}.` +
        (sp.shopping_queries > 0 ? ` Shopping results shown for ${sp.shopping_queries} of ${sp.queries_checked} queries (${pct(sp.shopping_share)}).` : ''), '',
        '| Run | AI Overview share | Target citation share |', '|---|---|---|',
        ...recent.filter(r => r.summary.serp).map(r => `| ${r.run_at.slice(0, 16).replace('T', ' ')} | ${pct(r.summary.serp.ai_overview_share)} | ${pct(r.summary.serp.target_citation_share)} |`),
        '', '| Query | Segment | AI Overview cites | Snippet | PAA answers owned | Features |', '|---|---|---|---|---|---|',
        ...last.queries.map(q => q.serp?.status !== 'ok' ? `| ${cell(q.query)} | ${q.serp?.status ?? '–'} | | | | |` :
          `| ${cell(q.query)} | ${SEG[q.serp.ai_overview_segment] || '–'}${q.serp.samples > 1 ? ` (${pct(q.serp.ai_overview_trigger_rate)} of ${q.serp.samples} looks)` : ''} | ${q.serp.ai_overview_cited_domains.slice(0, 4).join(', ') || '–'} | ${q.serp.featured_snippet_owner || '–'} | ${q.serp.target_paa_answers} | ${q.serp.features.join(', ') || 'organic only'} |`));
    }
    if (last.summary.answers && Object.keys(last.summary.answers).length) {
      const sa = last.summary.answers, LABEL = { google_ai_mode: 'Google AI Mode', chatgpt: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };
      const eng = Object.keys(sa);
      lines.push('', '## Answer engines', '',
        `Each query asked of ${eng.map(e => LABEL[e] || e).join(', ')}. Cited = ${set.target_domain} is one of the answer's links; named = the answer text names it${set.brands?.length ? ` (or ${set.brands.join(', ')})` : ''}. Supported = the cited page, read live, backs the sentence it is attached to.`, '',
        `| Engine | Answered | ${set.target_domain} cited | Named |${set.competitors.map(c => ` ${c} cited |`).join('')} Citations | Supported by the page |`, `|---|---|---|---|${set.competitors.map(() => '---|').join('')}---|---|`,
        ...eng.map(e => { const v = sa[e]; return `| ${LABEL[e] || e} | ${v.queries_answered} of ${v.queries_answered + v.queries_failed} | ${pct(v.target_citation_share)} | ${pct(v.target_mention_share)} |${set.competitors.map(c => ` ${pct(v.competitors[c]?.citation_share)} |`).join('')} ${v.citations} | ${pct(v.citation_support_rate)} |`; }));
      const trend = recent.filter(r => r.summary.answers);
      if (trend.length > 1) lines.push('', `| Run |${eng.map(e => ` ${LABEL[e] || e} cites target |`).join('')}`, `|---|${eng.map(() => '---|').join('')}`,
        ...trend.map(r => `| ${r.run_at.slice(0, 16).replace('T', ' ')} |${eng.map(e => ` ${pct(r.summary.answers[e]?.target_citation_share)} |`).join('')}`));
      lines.push('', `| Query |${eng.map(e => ` ${LABEL[e] || e} |`).join('')}`, `|---|${eng.map(() => '---|').join('')}`,
        ...last.queries.filter(q => q.answers).map(q => `| ${cell(q.query)} |${eng.map(e => { const a = q.answers[e]; return ' ' + (!a ? '–' : a.status !== 'ok' ? a.status : `${a.target_cited ? 'cited' : a.target_mentioned ? 'named' : 'absent'}; ${a.citations} links${a.checked ? `, ${a.supported}/${(a.supported || 0) + (a.partial || 0) + (a.unsupported || 0)} supported` : ''}`) + ' |'; }).join('')}`),
        '', '_ChatGPT, Perplexity and Gemini are asked through OpenRouter (Gemini with Exa web search, not Google grounding); their APIs have no device, location or signed-in state. Google AI Mode is captured in a browser under the set\'s first device, session and location. Answers vary between asks: compare several runs._');
    }
    // AI Overview audits (serp action audit) saved for the set's queries: latest per query, and how to open the full report.
    const audits = this.#audits(clientID, set);
    if (audits.length) lines.push('', '## AI Overview audits', '',
      'Claims in the AI Overview graded against the pages it cites and against independent sources. Open the full audit with the `serp` tool, `action: "audit_report"` and the query.', '',
      '| Query | Latest captured | Audits | Claims | Citation fidelity | Support rate | Open with |', '|---|---|---|---|---|---|---|',
      ...audits.map(a => `| ${cell(a.query)} | ${a.latest.captured_at.slice(0, 16).replace('T', ' ')} | ${a.count}${a.count >= 50 ? '+' : ''} | ${a.latest.summary?.claims ?? '–'} | ${pct(a.latest.summary?.citation_fidelity)} | ${pct(a.latest.summary?.support_rate)} | \`serp\` action \`audit_report\`, query "${cell(a.query).replace(/[`"]/g, '')}" |`));
    if (last.pages.length) lines.push('', '## Tracked pages', '', '| Page | Status | Changed since previous run |', '|---|---|---|', ...last.pages.map(p => `| ${p.url} | ${p.status} | ${p.changed_since_last_run == null ? '–' : p.changed_since_last_run ? 'yes' : 'no'} |`));
    lines.push('', '_Visibility: share of queries where the domain appears in the top results. Share of voice: share of all top-result slots it holds.' +
      (set.serp_features ? ' AI Overview data comes from a SERP API response (hash kept per query); AI Overviews vary between looks, so use serp_samples ≥ 3 for rates._' : ' SERP features (AI Overviews, PAA) are off for this set; set serp_features: true to add them._'));
    return { status: 'ok', format: 'markdown', content: lines.join('\n') + '\n', runs: recent.length };
  }
}
