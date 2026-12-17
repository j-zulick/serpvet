// Brave's official Search API as an optional, paid registry provider (kind 'paid': only engines='all' or a named list
// asks it, never the free default and never an open-only client such as the public site's visitors).
//
// Why: Brave's own results page limits SearXNG's Brave engine from the server's datacenter address (measured Dec 3-4:
// Brave 0 of 3 queries, `cooldown`). The API is the route Brave offers for programs.
//
// API shape (Brave Search API, web search): GET https://api.search.brave.com/res/v1/web/search?q=...&count=1..20
//   &offset=0..9&safesearch=off|moderate|strict&freshness=pd|pw|pm|py&search_lang=..; headers `X-Subscription-Token: <key>`,
//   `Accept: application/json`. 200 -> { web: { results: [{ url, title, description, ... }] }, news, videos, faq,
//   discussions, infobox, locations, ... }. 401/403 bad key; 402 or 429 with a quota code when the plan's credit is used.
//
// Terms: results may be shown and passed to a model at answer time; keeping them needs a plan with storage rights. So
// this provider is display-only: it keeps URL, title and rank in memory for the answer, and the registry leaves it out
// of every call that saves results (serp capture, tracked sets) with the reason `display_only`.
//
// Off unless RESEARCH_BRAVE_API_KEY_FILE (preferred) or RESEARCH_BRAVE_API_KEY is set. Caps, both persisted across
// restarts: RESEARCH_BRAVE_API_MONTHLY_LIMIT (default 900, under the ~1,000 searches Brave's $5 monthly credit buys) and
// RESEARCH_BRAVE_API_DAILY_LIMIT (default 40). After a 401/403 the provider stops calling Brave for the life of the
// process. The key is held in a closure: never logged, returned or put on the provider object.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const BRAVE_API_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const FRESHNESS = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
const bad = () => Object.assign(Error('invalid_brave_api_configuration'), { code: 'invalid_brave_api_configuration' });

export function braveApiPolicy(env = {}) {
  let key = null;
  if (env.RESEARCH_BRAVE_API_KEY_FILE) { try { key = readFileSync(env.RESEARCH_BRAVE_API_KEY_FILE, 'utf8').trim() || null; } catch { throw bad(); } }
  else if (env.RESEARCH_BRAVE_API_KEY) key = String(env.RESEARCH_BRAVE_API_KEY).trim() || null;
  const int = (v, d, max) => { const n = v === undefined || v === '' ? d : Number(v); if (!Number.isInteger(n) || n < 0 || n > max) throw bad(); return n; };
  return { key, monthlyLimit: int(env.RESEARCH_BRAVE_API_MONTHLY_LIMIT, 900, 100000), dailyLimit: int(env.RESEARCH_BRAVE_API_DAILY_LIMIT, 40, 10000),
    endpoint: env.RESEARCH_BRAVE_API_URL || BRAVE_API_ENDPOINT };
}

// Pure: query string for one registry request.
export function braveApiParams(req) {
  const count = Math.min(20, Math.max(1, req.num || 10));
  const p = { q: String(req.query).slice(0, 400), count: String(count) };
  if ((req.page || 1) > 1) p.offset = String(Math.min(9, req.page - 1));
  p.safesearch = req.safe === 'off' ? 'off' : req.safe === 'strict' ? 'strict' : 'moderate';
  if (FRESHNESS[req.time_range]) p.freshness = FRESHNESS[req.time_range];
  if (typeof req.language === 'string' && /^[a-z]{2}$/i.test(req.language)) p.search_lang = req.language.toLowerCase();
  return new URLSearchParams(p);
}

// Pure: which result blocks Brave returned besides web results, as counts ({ news: 3, faq: 1 }); null if none.
export function braveApiBlocks(json) {
  if (!json || typeof json !== 'object') return null;
  const out = {};
  for (const [name, v] of Object.entries(json)) {
    if (['web', 'query', 'type', 'mixed'].includes(name) || !/^[a-z][a-z_]{0,39}$/.test(name)) continue;
    const list = Array.isArray(v?.results) ? v.results : Array.isArray(v) ? v : null;
    const n = list ? list.length : v && typeof v === 'object' ? 1 : 0;
    if (n) out[name] = n;
  }
  return Object.keys(out).length ? out : null;
}

// Pure: Brave's web results -> registry items (URL, title, rank; the description is shown, never stored).
export function braveApiItems(json, num = 10) {
  const out = [], seen = new Set();
  for (const r of Array.isArray(json?.web?.results) ? json.web.results : []) {
    const url = typeof r?.url === 'string' ? r.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const clean = s => typeof s === 'string' && s.trim() ? s.replace(/<[^>]{0,200}>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300) : null;
    out.push({ url, title: clean(r.title), snippet: clean(r.description), engine: 'brave_api', rank: out.length + 1 });
    if (out.length >= num) break;
  }
  return out;
}

// Calls per UTC day and per UTC month, kept in one small file so a restart can't re-arm either cap.
class Usage {
  constructor({ file = null, now = Date.now }) {
    this.file = file; this.now = now; this.s = { day: null, dayCount: 0, month: null, monthCount: 0 };
    if (file) { try { const j = JSON.parse(readFileSync(file, 'utf8')); if (j && typeof j === 'object') this.s = { ...this.s, ...j }; } catch {} }
  }
  #roll() { const iso = new Date(this.now()).toISOString(); const d = iso.slice(0, 10), m = iso.slice(0, 7);
    if (this.s.day !== d) { this.s.day = d; this.s.dayCount = 0; } if (this.s.month !== m) { this.s.month = m; this.s.monthCount = 0; } }
  get() { this.#roll(); return { today: this.s.dayCount, this_month: this.s.monthCount }; }
  add() { this.#roll(); this.s.dayCount++; this.s.monthCount++;
    if (this.file) { try { mkdirSync(dirname(this.file), { recursive: true }); const t = this.file + '.tmp'; writeFileSync(t, JSON.stringify(this.s)); renameSync(t, this.file); } catch {} } }
}

export function braveApiProvider({ policy, fetchImpl = fetch, stateDir = null, now = Date.now, timeoutMs = 15000 } = {}) {
  const key = policy?.key || null, endpoint = policy?.endpoint || BRAVE_API_ENDPOINT;
  const monthlyLimit = policy?.monthlyLimit ?? 900, dailyLimit = policy?.dailyLimit ?? 40;
  const usage = new Usage({ file: stateDir ? join(stateDir, 'usage.json') : null, now });
  let authFailed = false, quotaMonth = null;
  return {
    name: 'brave_api', kind: 'paid', storable: false,
    available: () => Boolean(key) && !authFailed,
    status: () => { const u = usage.get(); return { enabled: Boolean(key), used_today: u.today, daily_limit: dailyLimit, used_this_month: u.this_month, monthly_limit: monthlyLimit,
      display_only: true, ...(authFailed ? { auth_failed: true } : {}), ...(quotaMonth ? { quota_exhausted_month: quotaMonth } : {}) }; },
    async run(req, { signal } = {}) {
      if (!key) return { status: 'not_configured', items: [] };
      if (authFailed) return { status: 'auth_failed', items: [] };
      const month = new Date(now()).toISOString().slice(0, 7);
      if (quotaMonth === month) return { status: 'quota_exhausted', items: [] };
      const u = usage.get();
      if (u.this_month >= monthlyLimit) return { status: 'monthly_limit', items: [] };
      if (u.today >= dailyLimit) return { status: 'daily_limit', items: [] };
      usage.add();   // counted before the call: a request that reaches Brave may be billed even if the answer is lost
      let res;
      try {
        res = await fetchImpl(endpoint + '?' + braveApiParams(req), { method: 'GET', redirect: 'error',
          headers: { 'x-subscription-token': key, accept: 'application/json' }, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) });
      } catch { return { status: signal?.aborted ? 'cancelled' : 'transport_error', items: [] }; }
      if (res.status === 401 || res.status === 403) { authFailed = true; return { status: 'auth_failed', items: [] }; }
      if (res.status === 402 || res.status === 429) {
        let code = ''; try { const j = await res.json(); code = String(j?.error?.code || j?.type || ''); } catch {}
        if (res.status === 402 || /QUOTA|USAGE|CREDIT|PLAN/i.test(code)) { quotaMonth = month; return { status: 'quota_exhausted', items: [] }; }
        return { status: 'rate_limited', items: [] };
      }
      if (!res.ok) return { status: 'provider_error', items: [] };
      let j; try { j = await res.json(); } catch { return { status: 'bad_response', items: [] }; }
      const items = braveApiItems(j, req.num || 10), blocks = braveApiBlocks(j);
      return { status: items.length ? 'ok' : 'no_results', items, ...(blocks ? { blocks } : {}) };
    },
  };
}

// From the environment: null when no key is set (the provider is then not registered at all).
export function createBraveApi(env = {}) {
  const policy = braveApiPolicy(env);
  if (!policy.key) return null;
  return braveApiProvider({ policy, stateDir: env.RESEARCH_STATE_DIR ? join(env.RESEARCH_STATE_DIR, 'brave-api') : null });
}
