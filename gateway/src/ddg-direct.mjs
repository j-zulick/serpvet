// DuckDuckGo through the private Camoufox browser (/ddg) — ddg-20261109.
// Why: DuckDuckGo answers this server's IP with a bot challenge (HTTP 202) for plain HTTP clients, so SearXNG's
// duckduckgo engine returns CAPTCHA/0 results; the real browser is served normally (tested Nov 6, 2026).
// Same safety model as google_search: global rate limit, daily cap, cooldown on challenge, provenance labels.
import { hasPublicHost } from './google-results.mjs';
const DDG_HOST = /(^|\.)duckduckgo\.com$/;
export function ddgDirectPolicy(env = {}) {
  const flag = env.RESEARCH_DDG_DIRECT_ENABLED ?? 'true';
  if (!['true', 'false'].includes(flag)) throw Error('invalid_ddg_direct_configuration');
  if (flag === 'false') return null;
  const int = (v, d, min, max) => { const n = v === undefined ? d : Number(v); if (!Number.isInteger(n) || n < min || n > max) throw Error('invalid_ddg_direct_configuration'); return n; };
  const u = new URL(env.RESEARCH_CAMOUFOX_URL || 'http://172.17.0.1:8790');
  return { endpoint: u.href.replace(/\/+$/, ''), minIntervalMs: int(env.RESEARCH_DDG_DIRECT_INTERVAL_MS, 10000, 3000, 3600000),
    dailyLimit: int(env.RESEARCH_DDG_DIRECT_DAILY_LIMIT, 200, 1, 5000), cooldownMs: int(env.RESEARCH_DDG_DIRECT_COOLDOWN_MS, 3600000, 60000, 86400000) };
}
// DDG's JS site links results directly; the HTML site uses //duckduckgo.com/l/?uddg=<encoded target> — decode both.
export function cleanDdgResults(raw, num) {
  const seen = new Set(), out = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    let u; try { u = new URL(r?.url); } catch { continue; }
    if (DDG_HOST.test(u.hostname.toLowerCase()) && u.pathname === '/l/') { try { u = new URL(u.searchParams.get('uddg')); } catch { continue; } }
    if (!['http:', 'https:'].includes(u.protocol)) continue;
    const h = u.hostname.toLowerCase();
    if (DDG_HOST.test(h) || !hasPublicHost(u.href)) continue;
    if (h === 'duckduckgo.com' || h.endsWith('.duck.com')) continue;
    if (seen.has(u.href)) continue; seen.add(u.href);
    out.push({ url: u.href, title: String(r.title || '').slice(0, 300) || null, content: String(r.snippet || '').slice(0, 600) || null, engine: 'duckduckgo_direct', engines: ['duckduckgo_direct'], provenance: 'camoufox_browser', rank: out.length + 1 });
    if (out.length >= num) break;
  }
  return out;
}
export class DdgDirectSearch {
  constructor({ policy, fetchImpl = fetch, now = Date.now }) {
    this.policy = policy; this.fetch = fetchImpl; this.now = now; this.last = 0; this.day = null; this.used = 0; this.cooldownUntil = 0; this.busy = false;
    this.counters = { calls: 0, ok: 0, captcha: 0, rate_limited: 0, failed: 0 };
  }
  status() { return { enabled: true, used_today: this.used, daily_limit: this.policy.dailyLimit, cooling_down: this.cooldownUntil > this.now(), counters: { ...this.counters } }; }
  async search({ query, num = 10, region = 'us-en' }, { signal } = {}) {
    this.counters.calls++;
    const q = String(query || '').trim().slice(0, 300); if (!q) return { status: 'invalid_arguments', error: true };
    const fail = (status, extra = {}) => ({ status, engine: 'duckduckgo_direct', results: [], ...extra });
    if (this.cooldownUntil > this.now()) { this.counters.rate_limited++; return fail('engine_cooldown', { retry_after_s: Math.ceil((this.cooldownUntil - this.now()) / 1000) }); }
    const day = new Date(this.now()).toISOString().slice(0, 10); if (day !== this.day) { this.day = day; this.used = 0; }
    if (this.used >= this.policy.dailyLimit) { this.counters.rate_limited++; return fail('daily_limit'); }
    if (this.busy || this.now() - this.last < this.policy.minIntervalMs) { this.counters.rate_limited++; return fail('rate_limited', { retry_after_s: Math.max(1, Math.ceil((this.policy.minIntervalMs - (this.now() - this.last)) / 1000)) }); }
    this.busy = true; this.last = this.now(); this.used++;
    try {
      let b, res;
      try {
        const s = AbortSignal.any([AbortSignal.timeout(70000), ...(signal ? [signal] : [])]);
        res = await this.fetch(this.policy.endpoint + '/ddg', { method: 'POST', signal: s, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: q, num: Math.min(10, Math.max(1, num)), kl: region }) });
        b = await res.json().catch(() => ({}));
      } catch { this.counters.failed++; return fail(signal?.aborted ? 'cancelled' : 'engine_unavailable', { reason: 'transport_error' }); }
      if (res.status === 404) { this.counters.failed++; return fail('engine_unavailable', { reason: 'camoufox_without_ddg_endpoint' }); }
      if (res.status === 429 || b.status === 'busy') { this.counters.rate_limited++; return fail('rate_limited', { retry_after_s: 10 }); }
      if (b.status === 'captcha') { this.counters.captcha++; this.cooldownUntil = this.now() + this.policy.cooldownMs; return fail('engine_blocked', { reason: 'challenge', retry_after_s: Math.ceil(this.policy.cooldownMs / 1000) }); }
      if (b.status === 'unrecognised_page') {   // nothing matched: the renderer says what the page looked like
        const page = { title: String(b.page?.title || '').slice(0, 120), markers: (Array.isArray(b.page?.markers) ? b.page.markers : []).slice(0, 20).map(m => String(m).slice(0, 40)), challenge_text: b.page?.challenge_text === true };
        if (page.challenge_text) { this.counters.captcha++; this.cooldownUntil = this.now() + this.policy.cooldownMs; return fail('engine_blocked', { reason: 'challenge', page, retry_after_s: Math.ceil(this.policy.cooldownMs / 1000) }); }
        this.counters.failed++; return fail('engine_unavailable', { reason: 'unrecognised_page', page });
      }
      if (b.status !== 'ok') { this.counters.failed++; return fail('engine_unavailable', { reason: b.status || 'bad_response' }); }
      this.counters.ok++;
      const results = cleanDdgResults(b.results, 10);
      return { status: results.length ? 'ok' : 'no_results', engine: 'duckduckgo_direct', provenance: 'camoufox_browser', query: q, fetched_at: new Date(this.now()).toISOString(), results };
    } finally { this.busy = false; }
  }
}
export function createDdgDirect(env) { const p = ddgDirectPolicy(env); return p ? new DdgDirectSearch({ policy: p }) : null; }
