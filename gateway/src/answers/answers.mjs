// Answer engines in one place: ask Google AI Mode, ChatGPT, Perplexity and Gemini the same question, keep each answer
// with its citations, and check every citation against the real page (check.mjs).
//   google_ai_mode - the server's Google browser route (google-direct.mjs aiMode), inside the 6-per-hour Google cap, under
//                    the device, session and location asked for; or a page captured in a browser and imported.
//   chatgpt, perplexity, gemini - through OpenRouter (openrouter-engines.mjs), under its daily dollar cap. These APIs
//                    have no device or signed-in state, so those conditions are recorded as not applied.
import { createHash } from 'node:crypto';
import { parseAiMode, isAiModePage } from './ai-mode.mjs';
import { checkCitations } from './check.mjs';
import { decodeImport } from '../serp-import.mjs';
import { isSignedIn } from '../search/record.mjs';

export const ANSWER_ENGINES = Object.freeze(['google_ai_mode', 'chatgpt', 'perplexity', 'gemini']);
export const DEFAULT_ANSWER_ENGINES = Object.freeze(['chatgpt', 'perplexity', 'gemini']);
// RESEARCH_ANSWER_CLIENTS: unset or empty = any client with the serp or geo_track_run grant; "none" = nobody; else ids.
export function answerClients(env = {}) {
  const v = String(env.RESEARCH_ANSWER_CLIENTS ?? '').trim();
  if (!v) return null;
  if (v === 'none') return new Set();
  const ids = v.split(',').map(x => x.trim()).filter(Boolean);
  if (ids.some(x => !/^[a-z0-9_-]{1,60}$/.test(x))) throw Error('invalid_answer_clients');
  return new Set(ids);
}
const hostOf = u => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const inDomain = (h, d) => h === d || h.endsWith('.' + d);
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Pure: is the target cited, and is it named in the answer text (its domain, or one of the brand names given)?
export function targetIn({ answer, citations }, { target_domain = null, brands = [], competitors = [] } = {}) {
  const hosts = (citations || []).map(c => hostOf(c.url)).filter(Boolean);
  const named = (d, extra = []) => [d, ...extra].filter(x => x && x.length >= 3).some(x => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(x)}($|[^\\p{L}\\p{N}])`, 'iu').test(answer || ''));
  const one = (d, extra) => ({ cited: hosts.some(h => inDomain(h, d)), citations: hosts.filter(h => inDomain(h, d)).length, mentioned: named(d, extra) });
  return { ...(target_domain ? { target: one(target_domain, brands) } : {}), competitors: Object.fromEntries(competitors.map(c => [c, one(c, [])])),
    cited_domains: [...new Set(hosts)].slice(0, 12) };
}

export class AnswerEngines {
  // openrouter: OpenRouterAnswerEngines or null. googleDirect: GoogleDirectSearch or null. store: () => SerpStore or null.
  // readFor(client) -> read(url, signal). score / guardFor(client): as in the AI Overview audit (optional).
  // allowClients: null = every client granted serp or geo_track_run may ask (sign-up presets have neither); a Set = only
  // those client ids (RESEARCH_ANSWER_CLIENTS="a,b"; "none" = nobody). Asking spends OpenRouter money and Google calls.
  constructor({ openrouter = null, googleDirect = null, store = () => null, readFor, score = null, guardFor = () => null, maxChecks = 6, allowClients = null, now = () => new Date() }) {
    this.openrouter = openrouter; this.googleDirect = googleDirect; this.store = store; this.readFor = readFor; this.score = score; this.guardFor = guardFor; this.maxChecks = maxChecks; this.allowClients = allowClients; this.now = now;
  }
  allowed(client) { return !this.allowClients || this.allowClients.has(client); }
  available() { return ANSWER_ENGINES.filter(e => e === 'google_ai_mode' ? Boolean(this.googleDirect) : Boolean(this.openrouter?.policy?.engines?.[e])); }
  status() { return { enabled: this.available().length > 0, engines: this.available(), clients: this.allowClients ? (this.allowClients.size ? 'allowlist' : 'none') : 'any_with_serp_or_geo', openrouter: this.openrouter ? this.openrouter.status() : { enabled: false }, google_ai_mode: { enabled: Boolean(this.googleDirect), budget: 'shared with the Google browser route (hourly cap)' } }; }

  async #check(client, citations, signal) {
    return checkCitations(citations, { read: this.readFor(client), score: this.score, guard: this.guardFor(client), max: this.maxChecks, signal });
  }
  #save(client, row, conditions, source) {
    const st = this.store(); if (!st) return null;
    try { return st.saveAnswer(client, { query: row.query, engine: row.engine, model: row.model ?? null, ...conditions, captured_at: row.asked_at || row.fetched_at, source, status: row.status, answer: row.answer,
      citations: row.citations, checks: row.checks || null, summary: row.check_summary || null, cost_usd: row.cost_usd ?? null }); } catch { return null; }
  }

  async run(client, { query, engines = DEFAULT_ANSWER_ENGINES, device = 'desktop', session = 'signed_out', location = null, language = 'en', check_citations = true, target_domain = null, brands = [], competitors = [] }, { signal } = {}) {
    const conditions = { device, session, location, language };
    if (!this.allowed(client)) return { status: 'answer_engines_not_allowed', error: true, query, reason: 'this client is not in RESEARCH_ANSWER_CLIENTS', answers: [...new Set(engines)].map(engine => ({ engine, status: 'answer_engines_not_allowed' })) };
    const rows = [];
    for (const engine of [...new Set(engines)]) {
      if (signal?.aborted) { rows.push({ engine, status: 'cancelled' }); continue; }
      let r;
      if (engine === 'google_ai_mode') {
        r = this.googleDirect ? await this.googleDirect.aiMode({ query, language, device, session, location }, { signal }) : { status: 'engine_unavailable', reason: 'google_browser_route_disabled' };
        if (r.status === 'ok') r = { ...r, citations: r.sources, conditions_applied: true }; delete r.sources;
      } else if (!this.openrouter?.policy?.engines?.[engine]) r = { status: 'answer_engines_disabled', reason: 'needs OPENROUTER_API_KEY' };
      else {
        r = await this.openrouter.ask({ engine, question: query }, { signal });
        // an API answer has no device, signed-in state or place: say so instead of labelling it with conditions it never had
        r.conditions_applied = device === 'desktop' && session === 'signed_out' && !location ? true : false;
      }
      const row = { engine, query, ...r };
      if (row.status === 'ok' && check_citations && row.citations?.length) {
        const c = await this.#check(client, row.citations, signal); row.checks = c.checked; row.check_summary = c.summary;
      }
      if (row.status === 'ok' || row.status === 'empty_answer') {
        row.visibility = targetIn(row, { target_domain, brands, competitors });
        row.answer_id = this.#save(client, row, engine === 'google_ai_mode' ? conditions : { device: 'desktop', session: 'signed_out', location: null, language }, 'live');
      }
      rows.push(row);
    }
    const ok = rows.filter(r => r.status === 'ok');
    return { status: ok.length ? (ok.length === rows.length ? 'ok' : 'partial') : 'failed', query, conditions, answers: rows.map(shorten),
      summary: summarizeAnswers(rows, { target_domain }), ...(this.openrouter ? { budget: this.openrouter.budget() } : {}) };
  }

  // A Google AI Mode page captured somewhere else (the Claude app's browser pane, a saved page), saved as an answer.
  async importAiMode(client, a, { signal } = {}) {
    const device = a.devices?.[0] || 'desktop', session = a.sessions?.[0] || 'signed_out';
    if ((a.devices || []).length > 1 || (a.sessions || []).length > 1) return { status: 'invalid_arguments', error: true, reason: 'import takes one device and one session' };
    if (isSignedIn(session) && a.account !== 'dedicated_test') return { status: 'invalid_arguments', error: true, reason: 'a signed-in import must set account: "dedicated_test" (signed-in captures use a dedicated test account only)' };
    const d = decodeImport(a); if (d.error) return d;
    if (!isAiModePage(d.html)) return { status: 'not_ai_mode_page', error: true, reason: 'this does not look like a Google AI Mode page (no answer column)' };
    const p = parseAiMode(d.html);
    const captured = a.captured_at || this.now().toISOString();
    const row = { engine: 'google_ai_mode', query: a.query, status: p.status, answer: p.answer, citations: p.sources, fetched_at: captured, provenance: 'imported_html', capture_method: a.capture_method || 'other',
      page: { sha256: createHash('sha256').update(d.html).digest('hex'), chars: d.html.length }, ...(isSignedIn(session) ? { account: 'dedicated test account' } : {}) };
    if (p.status === 'ok' && a.check_citations !== false && p.sources.length) { const c = await this.#check(client, p.sources, signal); row.checks = c.checked; row.check_summary = c.summary; }
    row.visibility = targetIn(row, { target_domain: a.target_domain || null });
    row.answer_id = this.#save(client, row, { device, session, location: a.location ?? null, language: a.language || 'en' }, `import:${row.capture_method}${isSignedIn(session) ? ':dedicated_test' : ''}`);
    return { status: row.status, query: a.query, condition: `${device}/${session}`, ...shorten(row) };
  }
}

// What a caller gets back: the answer cut to 4,000 characters (the full text is in the store), citations with their checks.
function shorten(r) {
  const out = { ...r };
  if (typeof out.answer === 'string' && out.answer.length > 4000) { out.answer = out.answer.slice(0, 4000); out.answer_truncated = true; }
  if (Array.isArray(out.citations)) out.citations = out.citations.map(c => { const k = (out.checks || []).find(x => x.url === c.url); return { index: c.index, url: c.url, title: c.title ?? null, ...(c.inline !== undefined ? { inline: c.inline, listed: c.listed } : {}), claims: (c.claims || []).slice(0, 2), ...(k ? { check: { verdict: k.verdict, status: k.status, ...(k.excerpt_on_page ? { excerpt_on_page: k.excerpt_on_page } : {}), ...(k.quote ? { quote: k.quote } : {}) } } : {}) }; });
  delete out.checks; if (out.check_summary) { out.citation_check = out.check_summary; delete out.check_summary; }
  return out;
}

export function summarizeAnswers(rows, { target_domain = null } = {}) {
  const ok = rows.filter(r => r.status === 'ok');
  const sum = k => ok.reduce((n, r) => n + (r.check_summary?.[k] || 0), 0);
  const judged = sum('supported') + sum('partial') + sum('unsupported') + sum('contradicted');
  return { engines_asked: rows.length, engines_answered: ok.length, citations: ok.reduce((n, r) => n + (r.citations?.length || 0), 0), citations_checked: sum('checked'),
    supported: sum('supported'), partial: sum('partial'), unsupported: sum('unsupported'), contradicted: sum('contradicted'), unreachable: sum('unreachable') + sum('page_gone') + sum('blocked'),
    citation_fidelity: judged ? Math.round(sum('supported') / judged * 1000) / 1000 : null,
    ...(target_domain ? { target_cited_by: ok.filter(r => r.visibility?.target?.cited).map(r => r.engine), target_mentioned_by: ok.filter(r => r.visibility?.target?.mentioned).map(r => r.engine) } : {}),
    cost_usd: Math.round(ok.reduce((n, r) => n + (r.cost_usd || 0), 0) * 10000) / 10000 };
}
