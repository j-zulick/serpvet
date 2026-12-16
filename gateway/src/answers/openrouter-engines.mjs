// Answer engines through OpenRouter: ChatGPT (OpenAI's own web search), Perplexity (search is built into its models)
// and Gemini (Exa web search through OpenRouter, see below). One question in, the answer and its cited links out.
//
// Spend: a hard daily cap in US dollars, kept across restarts (RESEARCH_ANSWER_ENGINES_DAILY_USD, default 2, and it can
// only be lowered: 2 is the ceiling in code). Before each call a reserve (RESEARCH_ANSWER_ENGINES_RESERVE_USD, default
// 0.05) must fit under the cap; afterwards the call is charged what OpenRouter reports in usage.cost, or the whole
// reserve when it reports nothing. A daily call limit (default 60) keeps volume low on top of that.
//
// Gemini: OpenRouter's native search for Google models is Google Search grounding, and the Gemini API terms for grounded
// results forbid storing, crawling or analysing them (docs/SEARCH.md#google-grounded-answers). So Gemini runs here with
// OpenRouter's Exa engine, whose results SerpVet may check and keep; the Google-grounded route stays display-only in the
// grounded_answer tool. RESEARCH_ANSWER_GEMINI_SEARCH can't be set to native.
import { join } from 'node:path';
import { DailyUsd } from '../daily-usd.mjs';
import { llmExtras } from '../llm-extras.mjs';

export const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const DAILY_USD_CEILING = 2;
export const ENGINES = Object.freeze({
  chatgpt: { label: 'ChatGPT', model_env: 'RESEARCH_ANSWER_MODEL_CHATGPT', model: 'openai/gpt-5-mini', search: 'native', reasoning: 'low' },
  perplexity: { label: 'Perplexity', model_env: 'RESEARCH_ANSWER_MODEL_PERPLEXITY', model: 'perplexity/sonar', search: 'built_in' },
  gemini: { label: 'Gemini', model_env: 'RESEARCH_ANSWER_MODEL_GEMINI', model: 'google/gemini-3.5-flash', search: 'exa', reasoning: 'low' },
});
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,60}\/[a-z0-9][a-z0-9._:-]{0,80}$/i;

export function answerEnginePolicy(env = {}) {
  if (!env.OPENROUTER_API_KEY || env.RESEARCH_ANSWER_ENGINES_ENABLED === 'false') return null;
  const num = (v, d, min, max) => { const n = v === undefined || v === '' ? d : Number(v); if (!Number.isFinite(n) || n < min || n > max) throw Error('invalid_answer_engines_configuration'); return n; };
  const engines = {};
  for (const [name, e] of Object.entries(ENGINES)) {
    const model = env[e.model_env] || e.model;
    if (!MODEL_ID.test(model)) throw Error('invalid_answer_engines_configuration');
    engines[name] = { ...e, model };
  }
  if (env.RESEARCH_ANSWER_GEMINI_SEARCH && env.RESEARCH_ANSWER_GEMINI_SEARCH !== 'exa') throw Error('invalid_answer_engines_configuration');
  return {
    key: env.OPENROUTER_API_KEY, engines,
    dailyUsd: num(env.RESEARCH_ANSWER_ENGINES_DAILY_USD, DAILY_USD_CEILING, 0, DAILY_USD_CEILING),
    reserveUsd: num(env.RESEARCH_ANSWER_ENGINES_RESERVE_USD, 0.05, 0.001, 1),
    dailyCalls: num(env.RESEARCH_ANSWER_ENGINES_DAILY_CALLS, 60, 0, 500),
    maxTokens: num(env.RESEARCH_ANSWER_ENGINES_MAX_TOKENS, 1500, 100, 4000),
    maxResults: num(env.RESEARCH_ANSWER_ENGINES_MAX_RESULTS, 5, 1, 10),
    timeoutMs: num(env.RESEARCH_ANSWER_ENGINES_TIMEOUT_MS, 90000, 5000, 180000),
    env,
  };
}

const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : null;
const safeHref = url => { try { return new URL(url).href; } catch { return null; } };
// A sentence ends at . ! or ? followed (after any closing quotes, brackets or [n] markers) by whitespace or the end, or
// at a line break. A dot inside "3.14" or "e.g.x" is not an end (measured live: claims were cut at "3.14").
const AFTER = String.raw`["\u201d'\u2019)\]]*(?:\[\d{1,3}\])*`;
const BOUNDARY = new RegExp(String.raw`[.!?]${AFTER}\s+|\n`, 'g');
const END = new RegExp(String.raw`[.!?](?=${AFTER}(?:\s|$))|\n`, 'g');
function sentenceStart(text, pos) { let s = 0, m; BOUNDARY.lastIndex = 0; const before = text.slice(0, pos); while ((m = BOUNDARY.exec(before))) s = m.index + m[0].length; return s; }
function cleanClaim(raw) {
  const c = raw.replace(/\[([^\]]{0,200})\]\((https?:[^)]{0,2000})\)/g, '$1').replace(/\[\d{1,3}\]/g, '').replace(/[*_#>`]/g, '').replace(/\s+/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim().replace(/^(?:[-•+]|\d{1,2}[.)])\s+/, '');
  return c.length >= 12 ? c.slice(0, 600) : null;
}

// The sentence(s) of the answer that a citation span covers: the span widened to sentence boundaries. Markdown link
// syntax and bracketed reference numbers are left out, so the claim reads as plain text.
export function claimFor(text, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || start >= text.length) return null;
  const s = sentenceStart(text, start);
  END.lastIndex = Math.max(end - 1, s); const m = END.exec(text);
  const e = !m ? text.length : text[m.index] === '\n' ? m.index : m.index + 1;
  return cleanClaim(text.slice(s, e));
}

// The sentence that ends where a [n] marker group starts ("... experimental.\u201d[1][3]" -> that sentence).
export function claimBefore(text, k) { return k > 0 ? cleanClaim(text.slice(sentenceStart(text, k), k)) : null; }

// Pure: one chat completion -> answer text and citations (OpenRouter url_citation annotations; Perplexity's top-level
// citations list as a fallback, without spans).
export function parseCompletion(body) {
  const msg = body?.choices?.[0]?.message || {};
  const answer = typeof msg.content === 'string' ? msg.content.slice(0, 40000) : Array.isArray(msg.content) ? msg.content.map(p => typeof p?.text === 'string' ? p.text : '').join('').slice(0, 40000) : '';
  const seen = new Map(), citations = [];
  const add = (url, extra) => {
    let u; try { u = new URL(url); } catch { return; }
    if (!['http:', 'https:'].includes(u.protocol)) return;
    const k = u.href;
    let c = seen.get(k);
    if (!c) { c = { index: citations.length, url: k, title: null, excerpt: null, spans: [], claims: [] }; seen.set(k, c); citations.push(c); }
    if (extra.title && !c.title) c.title = extra.title;
    if (extra.excerpt && !c.excerpt) c.excerpt = extra.excerpt;
    if (Number.isInteger(extra.start) && Number.isInteger(extra.end)) {
      c.spans.push([extra.start, extra.end]);
      const claim = claimFor(answer, extra.start, extra.end);
      if (claim && !c.claims.includes(claim) && c.claims.length < 5) c.claims.push(claim);
    }
  };
  // the n-th source in the response (1-based) -> its citation, for answers that mark claims with [n] instead of spans
  const byRef = [];
  for (const a of (Array.isArray(msg.annotations) ? msg.annotations : []).slice(0, 100)) {
    if (a?.type !== 'url_citation') continue;
    const u = a.url_citation || a;
    const zero = u.start_index === u.end_index;   // some providers send 0/0 for "no span"
    add(u.url, { title: str(u.title, 300), excerpt: str(u.content, 2000), ...(zero ? {} : { start: u.start_index, end: u.end_index }) });
    byRef.push(seen.get(safeHref(u.url)));
  }
  if (!citations.length) for (const url of (Array.isArray(body?.citations) ? body.citations : []).slice(0, 50)) if (typeof url === 'string') { add(url, {}); byRef.push(seen.get(safeHref(url))); }
  // Perplexity-style markers: "... optional.[1][3]" -> the sentence before the marker group is a claim of sources 1 and 3
  for (const m of answer.matchAll(/(?:\[\d{1,3}\])+/g)) {
    const k = m.index;
    const claim = claimBefore(answer, k);
    if (!claim) continue;
    for (const n of m[0].match(/\d{1,3}/g)) {
      const c = byRef[Number(n) - 1];
      if (c && !c.claims.includes(claim) && c.claims.length < 5) c.claims.push(claim);
    }
  }
  const cost = Number(body?.usage?.cost);
  return { answer, citations: citations.slice(0, 50), model_used: str(body?.model, 120), cost_usd: Number.isFinite(cost) && cost >= 0 ? cost : null,
    web_search_requests: Number.isInteger(body?.usage?.server_tool_use_details?.web_search_requests) ? body.usage.server_tool_use_details.web_search_requests : null };
}

export class OpenRouterAnswerEngines {
  constructor({ policy, fetchImpl = fetch, now = () => Date.now(), stateFile = null }) {
    this.policy = policy; this.fetch = fetchImpl; this.now = now;
    this.money = new DailyUsd({ capUsd: policy.dailyUsd, callLimit: policy.dailyCalls, stateFile, now });
    this.counters = { ok: 0, failed: 0, refused_budget: 0 };
  }
  get names() { return Object.keys(this.policy.engines); }
  budget() { const { spent, calls } = this.money.today(); return { spent_usd_today: Math.round(spent * 10000) / 10000, daily_usd_cap: this.policy.dailyUsd, calls_today: calls, daily_call_limit: this.policy.dailyCalls }; }
  status() { return { enabled: true, engines: Object.fromEntries(Object.entries(this.policy.engines).map(([k, e]) => [k, { model: e.model, search: e.search }])), ...this.budget(), counters: { ...this.counters } }; }

  async ask({ engine, question }, { signal } = {}) {
    const e = this.policy.engines[engine];
    if (!e) return { status: 'unknown_engine', error: true, engine };
    // the reserve is charged up front (and kept on failure), so concurrent calls can't overrun the cap
    const hold = this.money.reserve(this.policy.reserveUsd);
    if (!hold) { this.counters.refused_budget++; return { status: 'answer_budget_exhausted', error: true, engine, budget: this.budget() }; }
    const extras = llmExtras(OPENROUTER_CHAT_URL, this.policy.env, e.model);
    // reasoning models spend max_tokens on hidden reasoning first (measured: gpt-5-mini returned an empty answer at 700):
    // ask for low effort and leave the reasoning out of the response
    const body = { model: e.model, messages: [{ role: 'user', content: String(question).slice(0, 2000) }], max_tokens: this.policy.maxTokens, usage: { include: true },
      ...(e.reasoning ? { reasoning: { effort: e.reasoning, exclude: true } } : {}),
      ...(e.search === 'built_in' ? {} : { tools: [{ type: 'openrouter:web_search', parameters: { engine: e.search, max_results: this.policy.maxResults } }] }) };
    let res;
    try {
      res = await this.fetch(OPENROUTER_CHAT_URL, { method: 'POST', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(this.policy.timeoutMs), ...(signal ? [signal] : [])]),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.policy.key, ...extras.headers }, body: JSON.stringify(body) });
    } catch (err) { this.counters.failed++; return { status: err?.name === 'TimeoutError' ? 'answer_timeout' : signal?.aborted ? 'cancelled' : 'answer_unavailable', error: true, engine, budget: this.budget() }; }
    if (!res.ok) {
      this.counters.failed++;
      // OpenRouter's own error message (e.g. which limit a 402 hit), cut short and with anything key-like removed
      let reason = null; try { const b = await res.json(); reason = typeof b?.error?.message === 'string' ? b.error.message.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[key]').replace(/\s+/g, ' ').slice(0, 200) : null; } catch {}
      return { status: res.status === 429 ? 'answer_rate_limited' : res.status === 402 ? 'answer_credits_exhausted' : 'answer_failed', error: true, engine, http_status: res.status, ...(reason ? { reason } : {}), budget: this.budget() };
    }
    let j; try { j = await res.json(); } catch { this.counters.failed++; return { status: 'answer_failed', error: true, engine, reason: 'invalid_json', budget: this.budget() }; }
    const p = parseCompletion(j);
    // charge what OpenRouter reports; without a report the whole reserve stays charged
    if (p.cost_usd != null) this.money.settle(hold, p.cost_usd);
    this.counters[p.answer ? 'ok' : 'failed']++;
    const finish = typeof j?.choices?.[0]?.finish_reason === 'string' ? j.choices[0].finish_reason.slice(0, 40) : null;
    return { status: p.answer ? 'ok' : 'empty_answer', ...(!p.answer && finish ? { reason: 'finish_reason:' + finish } : {}), engine, label: e.label, model: e.model, model_used: p.model_used, search: e.search, answer: p.answer, citations: p.citations,
      cost_usd: p.cost_usd, cost_reported: p.cost_usd != null, web_search_requests: p.web_search_requests, asked_at: new Date(this.now()).toISOString(), budget: this.budget() };
  }
}

export function createAnswerEngines(env, opts = {}) {
  const p = answerEnginePolicy(env);
  return p ? new OpenRouterAnswerEngines({ policy: p, stateFile: env.RESEARCH_STATE_DIR ? join(env.RESEARCH_STATE_DIR, 'answers', 'openrouter-budget.json') : null, ...opts }) : null;
}
