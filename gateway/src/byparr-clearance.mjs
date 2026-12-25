// Byparr clearance helper (Phase 8F). Used only after the normal ladder (native -> Firecrawl -> Camoufox) reports a block.
// Solves a challenge with self-hosted Byparr (FlareSolverr-compatible /v1 API), caches the clearance cookies per domain
// until expiry, and reuses them through the Camoufox service. Strict per-domain and daily limits. Results are labelled clearance=byparr.
import { createHash } from 'node:crypto';
import { looksBlocked } from './camoufox-reader.mjs';
import { documentText } from './firecrawl-fallback.mjs';

export function byparrPolicy(env = {}) {
  const flag = env.RESEARCH_BYPARR_ENABLED ?? 'false';
  if (!['true', 'false'].includes(flag)) throw Error('invalid_byparr_configuration');
  if (flag === 'false') return null;
  const int = (v, d, min, max) => { const n = v === undefined ? d : Number(v); if (!Number.isInteger(n) || n < min || n > max) throw Error('invalid_byparr_configuration'); return n; };
  const u = new URL(env.RESEARCH_BYPARR_URL || 'http://172.17.0.1:8191');
  const c = new URL(env.RESEARCH_CAMOUFOX_URL || 'http://172.17.0.1:8790');
  return { endpoint: u.href.replace(/\/+$/, ''), camoufox: c.href.replace(/\/+$/, ''),
    timeoutMs: int(env.RESEARCH_BYPARR_TIMEOUT_MS, 60000, 10000, 120000),
    domainIntervalMs: int(env.RESEARCH_BYPARR_DOMAIN_INTERVAL_MS, 600000, 60000, 86400000),
    domainDailyLimit: int(env.RESEARCH_BYPARR_DOMAIN_DAILY_LIMIT, 6, 1, 100),
    dailyLimit: int(env.RESEARCH_BYPARR_DAILY_LIMIT, 40, 1, 1000),
    maxCookieTtlMs: int(env.RESEARCH_BYPARR_COOKIE_TTL_MS, 1800000, 60000, 86400000) };
}

export const domainOf = (url) => { const h = new URL(url).hostname.toLowerCase(); const p = h.split('.'); return p.length > 2 ? p.slice(-2).join('.') : h; };
export function htmlToText(html = '') {
  return String(html).replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

export class ClearanceManager {
  constructor({ policy, fetchImpl = fetch, now = Date.now }) {
    this.policy = policy; this.fetch = fetchImpl; this.now = now; this.jar = new Map(); this.domains = new Map(); this.day = null; this.used = 0;
    this.counters = { solves: 0, solve_ok: 0, solve_failed: 0, reuse_ok: 0, reuse_failed: 0, rate_limited: 0 };
  }
  status() { return { enabled: true, endpoint: this.policy.endpoint, solves_today: this.used, daily_limit: this.policy.dailyLimit, cached_domains: [...this.jar.keys()].filter(d => this.cached(d)).length, counters: { ...this.counters } }; }
  cached(domain) { const c = this.jar.get(domain); if (c && c.expiresAt > this.now()) return c; if (c) this.jar.delete(domain); return null; }
  #allow(domain) {
    const day = new Date(this.now()).toISOString().slice(0, 10); if (day !== this.day) { this.day = day; this.used = 0; this.domains.clear(); }
    const d = this.domains.get(domain) || { last: 0, count: 0 };
    if (this.used >= this.policy.dailyLimit || d.count >= this.policy.domainDailyLimit || this.now() - d.last < this.policy.domainIntervalMs) { this.counters.rate_limited++; return false; }
    d.last = this.now(); d.count++; this.domains.set(domain, d); this.used++; return true;
  }
  async solve(url, { signal } = {}) {
    const domain = domainOf(url);
    if (!this.#allow(domain)) return { status: 'failed', outcome: 'rate_limited' };
    this.counters.solves++;
    try {
      const s = AbortSignal.any([AbortSignal.timeout(this.policy.timeoutMs + 15000), ...(signal ? [signal] : [])]);
      const res = await this.fetch(this.policy.endpoint + '/v1', { method: 'POST', signal: s, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: 'request.get', url, maxTimeout: this.policy.timeoutMs }) });
      const body = await res.json().catch(() => ({}));
      const sol = body?.solution;
      if (body.status !== 'ok' || !sol) { this.counters.solve_failed++; return { status: 'failed', outcome: 'solve_failed' }; }
      const nowS = this.now() / 1000;
      const cookies = (Array.isArray(sol.cookies) ? sol.cookies : []).filter(c => c && typeof c.name === 'string' && typeof c.value === 'string')
        .map(c => ({ name: c.name, value: c.value, domain: c.domain || '.' + domain, path: c.path || '/', expires: Number(c.expires) > 0 ? Number(c.expires) : -1, secure: c.secure !== false, httpOnly: !!c.httpOnly }));
      const exp = Math.min(this.now() + this.policy.maxCookieTtlMs, ...cookies.filter(c => c.expires > nowS).map(c => c.expires * 1000));
      if (cookies.length) this.jar.set(domain, { cookies, userAgent: typeof sol.userAgent === 'string' ? sol.userAgent.slice(0, 400) : null, expiresAt: exp });
      this.counters.solve_ok++;
      return { status: 'ok', final_url: sol.url || url, http_status: sol.status ?? null, html: typeof sol.response === 'string' ? sol.response : '' };
    } catch (e) { this.counters.solve_failed++; return { status: 'failed', outcome: signal?.aborted ? 'cancelled' : (e?.name === 'TimeoutError' ? 'timeout' : 'transport_error') }; }
  }
  async readWithClearance(url, { signal, maxChars = 200000 } = {}) {
    const c = this.cached(domainOf(url));
    if (!c) return { status: 'failed', outcome: 'no_clearance' };
    try {
      const s = AbortSignal.any([AbortSignal.timeout(70000), ...(signal ? [signal] : [])]);
      const res = await this.fetch(this.policy.camoufox + '/read', { method: 'POST', signal: s, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, timeout_ms: 40000, max_chars: maxChars, cookies: c.cookies, user_agent: c.userAgent }) });
      const b = await res.json().catch(() => ({}));
      if (b.status === 'ok' && b.text && !looksBlocked(b.text, b.title, b.http_status)) { this.counters.reuse_ok++; return { status: 'ok', text: b.text, title: b.title ?? null, final_url: b.final_url || url, http_status: b.http_status ?? null, truncated: !!b.text_truncated }; }
      this.counters.reuse_failed++; this.jar.delete(domainOf(url)); return { status: 'failed', outcome: 'reuse_blocked' };
    } catch { this.counters.reuse_failed++; return { status: 'failed', outcome: 'reuse_error' }; }
  }
}

const isBlockedResult = (r) => Array.isArray(r?.limitations) && r.limitations.some(l => l === 'blocked_by_site' || /fallback_unavailable:blocked_by_site/.test(l));
const out = (url, r, how) => ({ source_url: url, final_url: r.final_url, title: r.title, content_hash: createHash('sha256').update(r.text).digest('hex'), text: r.text,
  coverage: { extractor: 'camoufox', renderer: 'camoufox', clearance: 'byparr', clearance_mode: how, http_status: r.http_status ?? null, truncated: !!r.truncated, total_chars: r.text.length, returned_chars: r.text.length },
  limitations: ['clearance:byparr', 'extracted_after_challenge_clearance'] });

// Wraps the ladder reader. Only escalates when the ladder returned a result (so URL safety checks already passed) that is labelled blocked.
export class ClearanceReader {
  constructor(inner, manager, { urlCheck = null } = {}) { this.inner = inner; this.manager = manager; this.urlCheck = urlCheck; }
  async #publicOk(u) { return this.urlCheck ? this.urlCheck(u) : true; }
  async read(url, signal, options = {}) {
    const r = await this.inner.read(url, signal, options);
    if (!this.manager || signal?.aborted || !isBlockedResult(r)) return r;
    if (documentText(r).found) return r;   // the site gave us the image or PDF and its words were read: only another reader was blocked
    let u; try { u = new URL(url); } catch { return r; }
    if (!['http:', 'https:'].includes(u.protocol) || (u.port && !['80', '443'].includes(u.port)) || u.username || u.password) return r;
    // Phase 7.2: re-check right before handing the URL to a browser that has no address policy of its own (Byparr),
    // and check where each browser actually ended up before returning anything.
    const deny = (why) => ({ ...r, limitations: [...r.limitations, 'byparr_clearance_unavailable:' + why] });
    if (!(await this.#publicOk(u.href))) return deny('blocked_url');
    const reuse = await this.manager.readWithClearance(u.href, { signal });
    if (reuse.status === 'ok' && !(await this.#publicOk(reuse.final_url || u.href))) return deny('non_public_final_url');
    if (reuse.status === 'ok') return out(url, reuse, 'cookie_reuse');
    const s = await this.manager.solve(u.href, { signal });
    if (s.status === 'ok' && !(await this.#publicOk(s.final_url || u.href))) return deny('non_public_final_url');
    if (s.status === 'ok') {
      const text = htmlToText(s.html);
      if (text.length >= 200 && !looksBlocked(text, '', s.http_status)) return out(url, { text, title: (s.html.match(/<title[^>]*>([^<]*)/i) || [])[1]?.trim() || null, final_url: s.final_url, http_status: s.http_status }, 'solved');
      const again = await this.manager.readWithClearance(u.href, { signal });
      if (again.status === 'ok' && !(await this.#publicOk(again.final_url || u.href))) return deny('non_public_final_url');
      if (again.status === 'ok') return out(url, again, 'solved_then_reuse');
    }
    return { ...r, limitations: [...r.limitations, 'byparr_clearance_unavailable:' + (s.outcome || 'still_blocked')] };
  }
}
export function createClearance(env) { const p = byparrPolicy(env); return p ? new ClearanceManager({ policy: p }) : null; }
