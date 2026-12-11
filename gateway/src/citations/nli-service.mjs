// support-20261110 (goal D5): semantic support scoring for verify_citation.
// Talks to the self-hosted CPU NLI service (service/nli_scorer.py, POST /score {passage, claim}), which does
// sentence windows + clause splitting and returns supported|partial|unsupported|contradicted + needs_llm.
// Optional local-LLM tie-break for borderline cases via support.mjs's llmSupportScorer + cascadeScorer.
// Or, in its place, Jev on OpenRouter (billed; off unless RESEARCH_SUPPORT_JEV_ENABLED=true, and $0 a day until a cap is set).
// Off unless RESEARCH_SUPPORT_NLI_URL is set. Only the claim and the cited quote are sent — never pages or secrets.
// Which NLI results count as unsure (and so get the tie-break): the service's needs_llm, or, when
// RESEARCH_SUPPORT_UNSURE_RANGE=lo,hi is set, the gateway's own reading of the service's scores with the service's rule:
// lo <= max(entail, contradict) <= hi, or a partial verdict with a part's entail in [lo, hi].
import { join } from 'node:path';
import { DailyUsd } from '../daily-usd.mjs';
import { AnswerCache } from './answer-cache.mjs';
import { llmSupportScorer, cascadeScorer, jevSupportScorer, JEV_MODEL } from './support.mjs';

const VERDICTS = new Set(['supported', 'partial', 'unsupported', 'contradicted']);

// unsureRange: [lo, hi] or null (null = the service's needs_llm, as before). The scores are the service's, rounded to 4 places.
export function unsureFromScores(j, [lo, hi]) {
  const within = x => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
  if (typeof j?.entail !== 'number' || typeof j?.contradict !== 'number') return Boolean(j?.needs_llm);   // an older service without scores: its own flag
  return within(Math.max(j.entail, j.contradict)) || (j.verdict === 'partial' && Array.isArray(j.parts) && j.parts.some(p => within(p?.entail)));
}

export function nliServiceScorer({ url, fetchImpl = fetch, timeoutMs = 20000, unsureRange = null } = {}) {
  if (!url) throw new Error('nli_url_required');
  const endpoint = url.replace(/\/+$/, '') + '/score';
  return async ({ claim, passage }) => {
    if (!String(claim || '').trim()) return { verdict: 'unreviewed', score: null, method: 'nli:no_claim' };
    const r = await fetchImpl(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passage: String(passage ?? '').slice(0, 20000), claim: String(claim).slice(0, 1000) }), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`nli_http_${r.status}`);
    const j = await r.json();
    if (!VERDICTS.has(j?.verdict)) throw new Error('nli_bad_response');
    return { verdict: j.verdict, score: typeof j.entail === 'number' ? j.entail : null,
      method: `nli:${String(j.model || 'unknown').slice(0, 80)}`, borderline: unsureRange ? unsureFromScores(j, unsureRange) : Boolean(j.needs_llm) };
  };
}

// RESEARCH_SUPPORT_UNSURE_RANGE: unset or empty = null (the service decides); "lo,hi" with 0 <= lo <= hi <= 1; it needs the NLI
// service. Anything else refuses to start.
export function unsureRangePolicy(env = {}) {
  const v = String(env.RESEARCH_SUPPORT_UNSURE_RANGE ?? '').trim();
  if (!v) return null;
  const parts = v.split(',').map(x => x.trim()), num = x => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(x) ? Number(x) : NaN;
  const [lo, hi] = parts.map(num);
  if (parts.length !== 2 || !(lo >= 0 && hi <= 1 && lo <= hi) || !env.RESEARCH_SUPPORT_NLI_URL) throw Error('invalid_support_configuration');
  return [lo, hi];
}

export function supportPolicy(env = {}) {
  const nli = env.RESEARCH_SUPPORT_NLI_URL, llm = env.RESEARCH_SUPPORT_LLM_URL, model = env.RESEARCH_SUPPORT_LLM_MODEL;
  const jev = jevPolicy(env), unsureRange = unsureRangePolicy(env);
  if (!nli && !llm) return null;
  const okURL = v => { try { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; } catch { return false; } };
  if (nli && !okURL(nli)) throw Error('invalid_support_configuration');
  if (llm && (!okURL(llm) || !model)) throw Error('invalid_support_configuration');
  const t = env.RESEARCH_SUPPORT_TIMEOUT_MS === undefined ? 20000 : Number(env.RESEARCH_SUPPORT_TIMEOUT_MS);
  if (!Number.isInteger(t) || t < 1000 || t > 120000) throw Error('invalid_support_configuration');
  return { nli: nli || null, llm: llm || null, model: model || null, timeoutMs: t, ...(unsureRange ? { unsureRange } : {}), ...(jev ? { jev } : {}) };
}

// Who may use the Jev check: verify_citation, AI Overview audits, and the answer engines' citation checks.
export const JEV_CALLERS = Object.freeze(['citations', 'ai_overviews', 'answers']);
export const JEV_DAILY_USD_CEILING = 2;

// null = off. Its own switch turns it on; OPENROUTER_API_KEY alone never does.
export function jevPolicy(env = {}) {
  const on = env.RESEARCH_SUPPORT_JEV_ENABLED ?? '';
  if (on === '' || on === 'false') return null;
  const bad = () => { throw Error('invalid_support_configuration'); };
  // Jev only settles what the NLI service is unsure about, in the place of the local-LLM tie-break
  if (on !== 'true' || !env.RESEARCH_SUPPORT_NLI_URL || env.RESEARCH_SUPPORT_LLM_URL || !env.OPENROUTER_API_KEY) bad();
  if ((env.RESEARCH_SUPPORT_JEV_MODEL || JEV_MODEL) !== JEV_MODEL) bad();
  const dailyUsd = Number(String(env.RESEARCH_SUPPORT_JEV_DAILY_USD ?? '').trim() || 0);
  if (!Number.isFinite(dailyUsd) || dailyUsd < 0 || dailyUsd > JEV_DAILY_USD_CEILING) bad();
  const callers = String(env.RESEARCH_SUPPORT_JEV_CALLERS || 'citations').split(',').map(x => x.trim()).filter(Boolean);
  if (!callers.length || callers.some(c => !JEV_CALLERS.includes(c))) bad();
  return { model: JEV_MODEL, dailyUsd, callers: JEV_CALLERS.filter(c => callers.includes(c)) };
}

// One Jev check (cap, cache and status) for every caller in the process; null when it is off. The key is never reported.
export function createJev(env = {}, { fetchImpl = fetch, stateDir = env.RESEARCH_STATE_DIR || './state', now = () => Date.now() } = {}) {
  const jev = supportPolicy(env)?.jev;
  if (!jev) return null;
  const dir = join(stateDir, 'support');
  const budget = new DailyUsd({ capUsd: jev.dailyUsd, stateFile: join(dir, 'jev-budget.json'), now, strict: true });
  const scorer = jevSupportScorer({ apiKey: env.OPENROUTER_API_KEY, model: jev.model, budget, cache: new AnswerCache({ file: join(dir, 'jev-answers.jsonl') }), fetchImpl, timeoutMs: supportPolicy(env).timeoutMs });
  // since_start: what Jev did since this process started (asked, from cache, changed or agreed with the NLI verdict, kept it and why)
  return { scorer, status: () => { const t = budget.today(); return { enabled: true, model: jev.model, callers: jev.callers, calls_today: t.calls, spent_usd_today: Math.round(t.spent * 1e6) / 1e6, daily_usd_cap: jev.dailyUsd, since_start: scorer.counts() }; } };
}

// Returns { scorer, summary } or null. The LLM key (if any) is read from env and never reported.
// caller: which of JEV_CALLERS this scorer is for. jev: the process's createJev() result; built here when not given.
export function createSupportScorer(env = {}, fetchImpl = fetch, { caller = 'citations', jev } = {}) {
  const p = supportPolicy(env);
  if (!p) return null;
  const nli = p.nli ? nliServiceScorer({ url: p.nli, fetchImpl, timeoutMs: p.timeoutMs, unsureRange: p.unsureRange || null }) : null;
  const range = p.unsureRange ? { unsure_range: p.unsureRange } : {};
  const llm = p.llm ? llmSupportScorer({ baseUrl: p.llm, model: p.model, apiKey: env.RESEARCH_SUPPORT_LLM_KEY || null, fetchImpl, timeoutMs: Math.max(p.timeoutMs, 60000) }) : null;
  if (p.jev?.callers.includes(caller)) return { scorer: cascadeScorer({ nli, llm: (jev || createJev(env, { fetchImpl })).scorer }), summary: { nli: true, llm_tiebreak: null, jev: p.jev.model, ...range } };
  return { scorer: cascadeScorer({ nli, llm }), summary: { nli: Boolean(nli), llm_tiebreak: llm ? p.model : null, ...range } };
}
