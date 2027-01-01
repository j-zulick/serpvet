// Direct Google browser search (Phase 8E) through the private Camoufox service's /serp endpoint.
// Separate tool, alongside google_cse via SearXNG. Strict global rate limit, daily cap, long cooldown on CAPTCHA/consent walls.
// Optional: one Byparr clearance attempt per cooldown window; clearance cookies are reused for later searches.
// waits briefly for its pacing slot instead of failing, passes paging/time/country/safe to the browser service, and
// parses the returned page with the tested parser in google-results.mjs (organic only; AI Overview and ads left out).
import { parseGoogleSerp, pageShape, cleanUrl, urlKey } from './google-results.mjs';
import { uule as uuleFor } from './google-location.mjs';
import { createSignedIn } from './signed-in.mjs';
import { parseAiMode } from './answers/ai-mode.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
export function googleDirectPolicy(env = {}) {
  const flag = env.RESEARCH_GOOGLE_DIRECT_ENABLED ?? 'true';
  if (!['true', 'false'].includes(flag)) throw Error('invalid_google_direct_configuration');
  if (flag === 'false') return null;
  const int = (v, d, min, max) => { const n = v === undefined ? d : Number(v); if (!Number.isInteger(n) || n < min || n > max) throw Error('invalid_google_direct_configuration'); return n; };
  const u = new URL(env.RESEARCH_CAMOUFOX_URL || 'http://172.17.0.1:8790');
  // Devices the browser route may emulate. Off (desktop only) until a live mobile and tablet search has been checked to
  // parse, because fixtures can't prove how Google's live mobile layout parses.
  const devices = String(env.RESEARCH_GOOGLE_DIRECT_DEVICES || 'desktop').split(',').map(x => x.trim()).filter(Boolean);
  if (!devices.includes('desktop') || devices.some(d => !['desktop', 'mobile', 'tablet'].includes(d))) throw Error('invalid_google_direct_configuration');
  return { devices, endpoint: u.href.replace(/\/+$/, ''), minIntervalMs: int(env.RESEARCH_GOOGLE_DIRECT_INTERVAL_MS, 20000, 5000, 3600000),
    dailyLimit: int(env.RESEARCH_GOOGLE_DIRECT_DAILY_LIMIT, 100, 1, 2000),
    // at most this many Google searches from the server in any hour (a burst of test runs got the server captcha-blocked)
    hourlyLimit: int(env.RESEARCH_GOOGLE_DIRECT_HOURLY_LIMIT, 6, 1, 500), cooldownMs: int(env.RESEARCH_GOOGLE_DIRECT_COOLDOWN_MS, 3600000, 60000, 86400000) };
}

export function cleanResults(raw, num) {
  const seen = new Set(), out = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    let u; try { u = new URL(r?.url); } catch { continue; }
    if (!['http:', 'https:'].includes(u.protocol)) continue;
    const h = u.hostname.toLowerCase();
    if (!/\.[a-z0-9-]+$/.test(h.replace(/\.$/, ''))) continue;   // single-label hosts (http://go/v1/…) are redirect stubs, not pages
    if (/(^|\.)google\.[a-z.]+$/.test(h) || h.endsWith('.googleusercontent.com') || h === 'webcache.googleusercontent.com') continue;
    const url = cleanUrl(u.href) || u.href, key = urlKey(url) || url;
    if (seen.has(key)) continue; seen.add(key);
    const snippet = String(r.snippet ?? r.content ?? '').slice(0, 600) || null;
    out.push({ url, ...(r.google_url ? { google_url: r.google_url } : {}), ...(r.link_kind ? { link_kind: r.link_kind } : {}), ...(r.url_exact === false ? { url_exact: false } : {}), title: String(r.title || '').slice(0, 300) || null, content: snippet, snippet, engine: 'google_direct', engines: ['google_direct'], provenance: 'camoufox_browser', rank: out.length + 1 });
    if (out.length >= num) break;
  }
  return out;
}

// Google now wraps result links as https://www.google.com/goto?url=<opaque token> (seen Nov 6, 2026; older form /url?q=<target>).
// Resolve them to the real destination BEFORE cleanResults(), which drops google.* hosts. Only google.* redirect links are
// requested (one hop, redirect:manual); the destination itself is never fetched here. Unresolvable links are dropped as before.
// Real Google domains only: google.com, google.de, google.co.uk, google.com.au (optionally www.) — not google.com.evil.example.
const GOOGLE_HOST = /^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;
const ANY_GOOGLE = /(^|\.)google\.[a-z.]+$/;   // broad match, used only to refuse google-ish destinations
const UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:135.0) Gecko/20100101 Firefox/135.0';
export function isGoogleRedirect(href) {
  try { const u = new URL(href); return GOOGLE_HOST.test(u.hostname.toLowerCase()) && ['/goto', '/url'].includes(u.pathname); } catch { return false; }
}
function plainTarget(v) {
  try { const t = new URL(v); return ['http:', 'https:'].includes(t.protocol) && !ANY_GOOGLE.test(t.hostname.toLowerCase()) ? t.href : null; } catch { return null; }
}
// A few requests at a time: a burst of ten redirect requests from one address is what Google rate-limits.
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }));
  return out;
}
export async function resolveGoogleLinks(raw, { fetchImpl = fetch, signal, timeoutMs = 8000, max = 10, links = null, concurrency = 3 } = {}) {
  const items = (Array.isArray(raw) ? raw : []).slice(0, Math.max(1, max));
  const stats = { resolved: 0, decoded: 0, unresolved: 0 };
  const out = await mapLimited(items, Math.max(1, concurrency), async r => {
    if (!isGoogleRedirect(r?.url)) return r;
    const u = new URL(r.url);
    for (const k of ['q', 'url']) { const t = plainTarget(u.searchParams.get(k)); if (t) { stats.decoded++; return { ...r, url: t, google_url: u.href, link_kind: 'decoded' }; } }
    const known = links?.get(u.href);
    if (known) { stats.resolved++; return { ...r, url: known, google_url: u.href, link_kind: 'resolved' }; }
    try {
      const s = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
      const res = await fetchImpl(u.href, { method: 'GET', redirect: 'manual', signal: s, headers: { 'user-agent': UA, accept: 'text/html', referer: 'https://www.google.com/' } });
      try { await res.body?.cancel?.(); } catch {}
      const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      const t = loc ? plainTarget(new URL(loc, u).href) : null;
      if (t) { stats.resolved++; links?.set(u.href, t); return { ...r, url: t, google_url: u.href, link_kind: 'resolved' }; }
    } catch {}
    stats.unresolved++; return r;   // left as google.* -> removed by cleanResults
  });
  return { results: out, stats };
}

export class GoogleDirectSearch {
  constructor({ policy, clearance = null, signedIn = null, fetchImpl = fetch, now = Date.now, stateFile = null }) {
    this.policy = policy; this.clearance = clearance; this.signedIn = signedIn; this.fetch = fetchImpl; this.now = now; this.last = 0; this.supportsPaging = false; this.waiting = false; this.extra = null; this.needsParams = false; this.links = null; this.day = null; this.used = 0; this.cooldownUntil = 0; this.lastClearanceTry = 0; this.busy = false;
    this.counters = { calls: 0, ok: 0, captcha: 0, rate_limited: 0, failed: 0, clearance_attempts: 0, links_resolved: 0, links_unresolved: 0 };
    // the cooldown, the day's count and the captcha count survive a restart, so a redeploy can't re-arm a blocked route
    this.stateFile = stateFile; this.recent = []; this.blocksInARow = 0;
    if (stateFile) { try { const s = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (Number.isFinite(s.cooldownUntil)) this.cooldownUntil = Math.min(s.cooldownUntil, this.now() + 86400000);   // a damaged file can't pause it for longer than a day
      if (typeof s.day === 'string' && Number.isInteger(s.used) && s.used >= 0) { this.day = s.day; this.used = s.used; }
      if (Number.isInteger(s.captcha) && s.captcha >= 0) this.counters.captcha = s.captcha;
      if (Number.isInteger(s.blocksInARow) && s.blocksInARow >= 0) this.blocksInARow = s.blocksInARow;
      if (Array.isArray(s.recent)) this.recent = s.recent.filter(Number.isFinite).slice(-500); } catch {} }
  }
  #persist() {
    if (!this.stateFile) return;
    try { mkdirSync(dirname(this.stateFile), { recursive: true }); const tmp = this.stateFile + '.tmp';
      writeFileSync(tmp, JSON.stringify({ cooldownUntil: this.cooldownUntil, day: this.day, used: this.used, captcha: this.counters.captcha, blocksInARow: this.blocksInARow, recent: this.recent }));
      renameSync(tmp, this.stateFile); } catch {}
  }
  // Google refused with a captcha or a challenge. Each refusal in a row doubles the pause, up to 20 hours: asking a blocked
  // route again every hour only adds refusals, and a daily check can still ask, unless another search was refused shortly
  // before it. A results page ends the row. A longer configured pause is kept as it is. Returns when Google is asked again.
  #blocked() {
    this.counters.captcha++; this.blocksInARow++;
    const pause = Math.max(this.policy.cooldownMs, Math.min(72000000, this.policy.cooldownMs * 2 ** Math.min(this.blocksInARow - 1, 20)));
    this.cooldownUntil = this.now() + pause; this.#persist();
    return { retry_after_s: Math.ceil(pause / 1000) };
  }
  #answered() { if (this.blocksInARow) { this.blocksInARow = 0; this.#persist(); } }
  status() { return { enabled: true, ...(this.signedIn ? { signed_in: this.signedIn.status() } : { signed_in: { enabled: false } }), used_today: this.used, daily_limit: this.policy.dailyLimit, used_last_hour: this.recent.filter(t => t > this.now() - 3600000).length, hourly_limit: this.policy.hourlyLimit, cooling_down: this.cooldownUntil > this.now(), blocks_in_a_row: this.blocksInARow, ...(this.cooldownUntil > this.now() ? { cooldown_until: new Date(this.cooldownUntil).toISOString() } : {}), supports_paging: this.supportsPaging, counters: { ...this.counters } }; }
  // ms until a search could start (0 = now); Infinity while cooling down or out of daily budget.
  waitMs() {
    if (this.cooldownUntil > this.now()) return Infinity;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day === this.day && this.used >= this.policy.dailyLimit) return Infinity;
    if (this.recent.filter(t => t > this.now() - 3600000).length >= this.policy.hourlyLimit) return Infinity;
    return Math.max(0, this.policy.minIntervalMs - (this.now() - this.last)) + (this.busy ? this.policy.minIntervalMs : 0);
  }
  async search({ query, num = 10, language = 'en', page = 1, time_range = null, country = null, safe = 'active', device = null, session = 'signed_out', location = null }, { signal, maxWaitMs = 0, links = null } = {}) {
    // signed-in searches need the dedicated account's session and its own cap; checked before any pacing wait.
    const signedIn = session === 'signed_in' || session === 'signed_in_unpersonalized';
    if (signedIn && !this.signedIn) return { status: 'session_not_supported', engine: 'google_direct', results: [] };
    // wait for the pacing slot (up to maxWaitMs) instead of failing straight away; one waiter at a time.
    const wait = this.waitMs();
    if (wait > 0 && wait !== Infinity && wait <= maxWaitMs && !this.waiting) {
      this.waiting = true;
      try { await new Promise(r => { const t = setTimeout(r, wait + 50); signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); }); }
      finally { this.waiting = false; }
      if (signal?.aborted) return { status: 'cancelled', engine: 'google_direct', results: [] };
    }
    this.links = links;
    this.device = ['mobile', 'tablet'].includes(device) ? device : null;
    this.extra = { ...(this.device ? { device: this.device } : {}), start: (Math.max(1, page) - 1) * Math.min(10, Math.max(1, num)), ...(time_range ? { tbs: { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' }[time_range] } : {}), ...(country ? { gl: country } : {}), ...(location ? { uule: uuleFor(location) } : {}), safe: safe === 'off' ? 'off' : 'active' };
    this.needsParams = page > 1 || Boolean(time_range) || Boolean(country) || Boolean(location);
    this.counters.calls++;
    const q = String(query || '').trim().slice(0, 300); if (!q) return { status: 'invalid_arguments', error: true };
    const fail = (status, extra = {}) => ({ status, engine: 'google_direct', results: [], ...extra });
    if (this.cooldownUntil > this.now()) { this.counters.rate_limited++; return fail('engine_cooldown', { retry_after_s: Math.ceil((this.cooldownUntil - this.now()) / 1000) }); }
    const day = new Date(this.now()).toISOString().slice(0, 10); if (day !== this.day) { this.day = day; this.used = 0; }
    if (this.used >= this.policy.dailyLimit) { this.counters.rate_limited++; return fail('daily_limit'); }
    const hourAgo = this.now() - 3600000; this.recent = this.recent.filter(t => t > hourAgo);
    if (this.recent.length >= this.policy.hourlyLimit) { this.counters.rate_limited++; return fail('rate_limited', { reason: 'hourly_limit', retry_after_s: Math.max(1, Math.ceil((this.recent[0] + 3600000 - this.now()) / 1000)) }); }
    if (this.busy || this.now() - this.last < this.policy.minIntervalMs) { this.counters.rate_limited++; return fail('rate_limited', { retry_after_s: Math.max(1, Math.ceil((this.policy.minIntervalMs - (this.now() - this.last)) / 1000)) }); }
    let sessionJar = null;
    if (signedIn) { const t = this.signedIn.take(); if (!t.ok) return fail(t.status, t.retry_after_s ? { retry_after_s: t.retry_after_s } : {}); sessionJar = { cookies: t.cookies, userAgent: null }; }
    this.session = signedIn ? session : null;
    this.busy = true; this.last = this.now(); this.used++; this.recent.push(this.last); this.#persist();
    try {
      const jar = sessionJar || this.clearance?.cached('google.com');
      const r = await this.#serp(q, num, language, jar, signal);
      if (signedIn && r.status === 'not_signed_in') { this.signedIn.result('not_signed_in'); this.counters.failed++; return fail('session_expired', { reason: 'Google showed the page signed out; signed-in searches pause until the cookies are renewed' }); }
      if (r.status === 'captcha' && !signedIn && this.clearance && this.now() - this.lastClearanceTry > this.policy.cooldownMs) {
        this.lastClearanceTry = this.now(); this.counters.clearance_attempts++;
        const s = await this.clearance.solve('https://www.google.com/search?q=' + encodeURIComponent(q) + '&hl=' + language, { signal });
        const jar2 = this.clearance.cached('google.com');
        if (s.status === 'ok' && jar2) { const r2 = await this.#serp(q, num, language, jar2, signal); if (r2.status === 'ok') return await this.#ok(r2, q, 'byparr', signal); }
      }
      if (r.status === 'captcha') return fail('engine_blocked', { reason: 'captcha_or_consent', ...this.#blocked() });
      // a page with no results container: a challenge cools the route down like a captcha; anything else is reported with
      // its title and path (never its text) instead of passing for "no results"
      const pageInfo = p => (p && typeof p === 'object' ? { title: String(p.title || '').slice(0, 120), path: String(p.path || '').slice(0, 80) } : null);
      if (r.status === 'challenge') return fail('engine_blocked', { reason: 'challenge', page: pageInfo(r.page), ...this.#blocked() });
      if (r.status === 'unrecognised_page') { this.counters.failed++; return fail('engine_unavailable', { reason: 'unrecognised_page', page: pageInfo(r.page) }); }
      // the browser service's own status, with its error type when it failed (e.g. failed:TimeoutError), never its text
      if (r.status !== 'ok') { this.counters.failed++; return fail('engine_unavailable', { reason: typeof r.error === 'string' && /^[A-Za-z_]{1,40}$/.test(r.error) ? `${r.status}:${r.error}` : String(r.status || 'unknown').slice(0, 40) }); }
      if (this.needsParams && !r.params_applied) { this.counters.failed++; return fail('unsupported', { reason: 'browser service predates paging/time filters' }); }
      // an older browser service ignores device; never pass its desktop page off as mobile or tablet.
      if (this.device && !(r.device_applied && r.device === this.device)) { this.counters.failed++; return fail('unsupported', { reason: 'browser service predates device emulation' }); }
      if (signedIn && !(r.session_applied && r.session === session)) { this.counters.failed++; return fail('unsupported', { reason: 'browser service predates signed-in capture' }); }
      if (signedIn) this.signedIn.result('signed_in');
      return await this.#ok(r, q, null, signal);
    } finally { this.busy = false; }
  }
  // Google AI Mode (udm=50) through the same browser service, inside the same budget as every other Google search from
  // the server: one call counts against the daily limit, the hourly cap (default 6) and the pacing interval, and a
  // captcha cools the whole route down. No waiting for a slot: an AI Mode look is refused when the budget is spent.
  async aiMode({ query, language = 'en', device = null, session = 'signed_out', location = null }, { signal } = {}) {
    const fail = (status, extra = {}) => ({ status, engine: 'google_ai_mode', ...extra });
    const signedIn = session === 'signed_in' || session === 'signed_in_unpersonalized';
    if (signedIn && !this.signedIn) return fail('session_not_supported');
    const q = String(query || '').trim().slice(0, 300); if (!q) return fail('invalid_arguments', { error: true });
    if (this.cooldownUntil > this.now()) { this.counters.rate_limited++; return fail('engine_cooldown', { retry_after_s: Math.ceil((this.cooldownUntil - this.now()) / 1000) }); }
    const day = new Date(this.now()).toISOString().slice(0, 10); if (day !== this.day) { this.day = day; this.used = 0; }
    if (this.used >= this.policy.dailyLimit) { this.counters.rate_limited++; return fail('daily_limit'); }
    this.recent = this.recent.filter(t => t > this.now() - 3600000);
    if (this.recent.length >= this.policy.hourlyLimit) { this.counters.rate_limited++; return fail('rate_limited', { reason: 'hourly_limit', retry_after_s: Math.max(1, Math.ceil((this.recent[0] + 3600000 - this.now()) / 1000)) }); }
    if (this.busy || this.now() - this.last < this.policy.minIntervalMs) { this.counters.rate_limited++; return fail('rate_limited', { retry_after_s: Math.max(1, Math.ceil((this.policy.minIntervalMs - (this.now() - this.last)) / 1000)) }); }
    let jar = null;
    if (signedIn) { const t = this.signedIn.take(); if (!t.ok) return fail(t.status, t.retry_after_s ? { retry_after_s: t.retry_after_s } : {}); jar = { cookies: t.cookies }; }
    const dev = ['mobile', 'tablet'].includes(device) ? device : null;
    this.busy = true; this.last = this.now(); this.used++; this.recent.push(this.last); this.counters.calls++; this.#persist();
    try {
      let r;
      try {
        const s = AbortSignal.any([AbortSignal.timeout(80000), ...(signal ? [signal] : [])]);
        const res = await this.fetch(this.policy.endpoint + '/serp', { method: 'POST', signal: s, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: q, hl: language, mode: 'ai_mode', want_html: true, ...(dev ? { device: dev } : {}), ...(location ? { uule: uuleFor(location) } : {}), ...(signedIn ? { session } : {}), ...(jar ? { cookies: jar.cookies } : {}) }) });
        r = await res.json().catch(() => ({}));
        if (res.status === 429 || r.status === 'busy') r = { status: 'busy' };
      } catch { r = { status: signal?.aborted ? 'cancelled' : 'transport_error' }; }
      if (r.status === 'unrecognised_page' && r.page?.challenge_text === true) r.status = 'challenge';
      if (r.status === 'captcha' || r.status === 'challenge') return fail('engine_blocked', { reason: r.status === 'captcha' ? 'captcha_or_consent' : 'challenge', ...this.#blocked() });
      if (signedIn && r.status === 'not_signed_in') { this.signedIn.result('not_signed_in'); this.counters.failed++; return fail('session_expired'); }
      if (r.status !== 'ok') { this.counters.failed++; return fail('engine_unavailable', { reason: String(r.status || 'unknown').slice(0, 40), ...(r.page ? { page: { title: String(r.page.title || '').slice(0, 120), path: String(r.page.path || '').slice(0, 80) } } : {}) }); }
      if (r.mode !== 'ai_mode') { this.counters.failed++; return fail('unsupported', { reason: 'browser service predates AI Mode' }); }
      if (dev && !(r.device_applied && r.device === dev)) { this.counters.failed++; return fail('unsupported', { reason: 'browser service predates device emulation' }); }
      if (typeof r.html !== 'string' || !r.html) { this.counters.failed++; return fail('engine_unavailable', { reason: r.html_omitted ? 'html_' + String(r.html_omitted).slice(0, 20) : 'html_not_returned' }); }
      if (signedIn) this.signedIn.result('signed_in');
      const p = parseAiMode(r.html);
      if (p.status === 'not_ai_mode_page') { this.counters.failed++; return fail('engine_unavailable', { reason: 'unrecognised_page' }); }
      this.counters.ok++; this.#answered();
      const shown = r.page?.location_shown && typeof r.page.location_shown.place === 'string' ? { place: r.page.location_shown.place.slice(0, 80), basis: String(r.page.location_shown.basis || '').slice(0, 60) } : null;
      return { status: p.status, engine: 'google_ai_mode', provenance: 'camoufox_browser', query: q, answer: p.answer, sources: p.sources, device: dev || 'desktop', session, location: location || null,
        ...(location ? { location_method: 'uule' } : {}), location_shown: shown, page: { sha256: createHash('sha256').update(r.html).digest('hex'), bytes: r.html.length }, fetched_at: new Date(this.now()).toISOString() };
    } finally { this.busy = false; }
  }
  async #ok(r, q, clearance, signal) { this.counters.ok++; this.aiOverview = null;
    if (r.params_applied) this.supportsPaging = true;
    // Prefer the tested parser on the page HTML (organic only); fill opaque /goto links from the browser's own resolution.
    let raw = r.results, left_out, page_shape, extraction = 'browser';
    const signedOut = !this.session || this.session === 'signed_out';
    // without the page's HTML only the browser's simpler extraction is available: say so, and why (never silently)
    if (!(typeof r.html === 'string' && r.html.length) && signedOut) page_shape = { omitted: r.html_omitted || 'not_returned', bytes: Number.isInteger(r.html_bytes) ? r.html_bytes : null };
    if (typeof r.html === 'string' && r.html.length) {
      if (signedOut) page_shape = pageShape(r.html);   // never for signed-in pages
      const parsed = parseGoogleSerp(r.html, { num: 10 });
      // a page with a results container but nothing in it (no title links, no headings, no blocks, no browser results) is
      // not a results page either: reported like one with no container, with its title and path only (live: 13 KB,
      // layout "main", 0 title links, no headings, which used to pass for "no results")
      const shape = page_shape && !page_shape.omitted ? page_shape : pageShape(r.html);
      const empty = !parsed.results.length && !(Array.isArray(r.results) && r.results.length) && !shape.title_links && !(shape.headings || []).length
        && !Object.values(parsed.left_out || {}).some(v => Number(v) > 0);
      const pg = r.page && typeof r.page === 'object' ? r.page : {};
      // Google's own no-match notice is a real empty result: it stays "no results"
      const noMatch = pg.no_match === true || /did not match any documents|no results found for/i.test(r.html);
      if (empty && !noMatch) {
        this.counters.ok--; this.counters.failed++;
        const page = { title: String(pg.title || '').slice(0, 120), path: String(pg.path || '').slice(0, 80), layout: shape.layout || null, bytes: shape.bytes ?? null };
        if (pg.challenge_text === true) return { status: 'engine_blocked', engine: 'google_direct', results: [], reason: 'challenge', page, ...this.#blocked() };
        return { status: 'engine_unavailable', engine: 'google_direct', results: [], reason: 'unrecognised_page', page };
      }
      // the page's blocks are kept even when the parser finds no organic result: they say why it rejected every candidate
      left_out = parsed.left_out;
      if (page_shape) page_shape = { ...page_shape, parser_results: parsed.results.length, link_kinds: parsed.link_kinds, ...(pg.location_shown !== undefined ? { location_shown: pg.location_shown && typeof pg.location_shown.place === 'string' ? { place: pg.location_shown.place.slice(0, 80), basis: String(pg.location_shown.basis || '').slice(0, 60) } : null } : {}) };
      if (parsed.results.length) {
        // the browser's own resolutions, matched by the Google link it started from, then by title (titles can differ)
        const browser = Array.isArray(r.results) ? r.results : [];
        const byHref = new Map(browser.filter(x => x.google_url && x.url && !isGoogleRedirect(x.url)).map(x => [x.google_url, x.url]));
        const byTitle = new Map(browser.filter(x => x.url && !isGoogleRedirect(x.url)).map(x => [String(x.title || '').trim(), x.url]));
        raw = parsed.results.map(x => {
          if (x.url) return { url: x.url, google_url: x.google_url, link_kind: x.link_kind, title: x.title, snippet: x.snippet };
          const got = (x.google_url && byHref.get(x.google_url)) || byTitle.get(x.title);
          return { url: got || x.google_url, google_url: x.google_url, link_kind: got ? 'resolved' : x.link_kind, title: x.title, snippet: x.snippet, ...(x.display_url ? { display_url: x.display_url } : {}) };
        });
        for (const x of raw) if (x.link_kind === 'resolved' && x.google_url && x.url) this.links?.set(x.google_url, x.url);
        extraction = 'parser';
        if (parsed.ai_overview) this.aiOverview = await this.#resolveRefs(parsed.ai_overview, signal);
      }
    }
    const { results: resolved, stats } = await resolveGoogleLinks(raw, { fetchImpl: this.fetch, signal, links: this.links });
    this.counters.links_resolved += stats.resolved + stats.decoded; this.counters.links_unresolved += stats.unresolved;
    // a link still unresolved keeps its place under the address the page showed for it, marked as not exact, instead of
    // being dropped (a capture with every link unresolved would otherwise come back empty). Never a Google address.
    if (!(r.page?.challenge_text === true && !resolved.length)) this.#answered();
    let displayed = 0;
    const kept = resolved.map(x => (isGoogleRedirect(x.url) && x.display_url ? (displayed++, { ...x, url: x.display_url, link_kind: 'displayed', url_exact: false }) : x));
    const results = cleanResults(kept, 10);
    // how many opaque result links the browser and then the gateway resolved, and how many were dropped unresolved
    const n = v => (Number.isInteger(v) ? v : null);
    const link_resolution = { browser: r.links && typeof r.links === 'object' ? { resolved: n(r.links.resolved), unresolved: n(r.links.unresolved), via_click: n(r.links.via_click) } : null,
      gateway: { resolved: stats.resolved + stats.decoded, unresolved: stats.unresolved }, displayed, candidates: raw.length, kept: results.length };
    return { status: results.length ? 'ok' : 'no_results', engine: 'google_direct', provenance: 'camoufox_browser', clearance, ...(this.device ? { device: this.device, device_method: r.device_method || 'browser_emulation' } : {}), ...(this.session ? { session: this.session } : {}), query: q, fetched_at: new Date(this.now()).toISOString(), results, extraction, ...(left_out ? { left_out } : {}), ...(page_shape ? { page_shape } : {}), link_resolution, ...(this.aiOverview ? { ai_overview: this.aiOverview } : {}) }; }
  // AI Overview citations behind opaque Google links: one redirect request each (same as result links); a reference
  // that can't be resolved is dropped rather than shown as a google.com address. Re-indexed in page order.
  async #resolveRefs(ai, signal) {
    const refs = Array.isArray(ai.references) ? ai.references : [];
    if (!refs.some(r => !r.url && r.google_url)) return ai;
    const { results, stats } = await resolveGoogleLinks(refs.map(r => (r.url ? r : { ...r, url: r.google_url })), { fetchImpl: this.fetch, signal, links: this.links, max: 40 });
    this.counters.links_resolved += stats.resolved + stats.decoded; this.counters.links_unresolved += stats.unresolved;
    const seen = new Set(), out = [];
    for (const r of results) {
      if (isGoogleRedirect(r.url)) continue;
      const k = urlKey(r.url); if (!k || seen.has(k)) continue; seen.add(k);
      out.push({ index: out.length, url: cleanUrl(r.url) || r.url, title: r.title ?? null, ...(r.google_url ? { google_url: r.google_url } : {}) });
    }
    return { ...ai, references: out };
  }
  async #serp(query, num, hl, jar, signal) {
    try {
      const s = AbortSignal.any([AbortSignal.timeout(70000), ...(signal ? [signal] : [])]);
      const res = await this.fetch(this.policy.endpoint + '/serp', { method: 'POST', signal: s, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, num: Math.min(10, Math.max(1, num)), hl, ...(this.extra || {}), ...(this.session ? { session: this.session } : {}), want_html: true, ...(jar ? { cookies: jar.cookies, ...(jar.userAgent ? { user_agent: jar.userAgent } : {}) } : {}) }) });
      const b = await res.json().catch(() => ({}));
      if (res.status === 429 || b.status === 'busy') return { status: 'busy' };
      return b.status ? b : { status: 'bad_response' };
    } catch (e) { return { status: signal?.aborted ? 'cancelled' : 'transport_error' }; }
  }
}
export function createGoogleDirect(env, clearance) { const p = googleDirectPolicy(env); return p ? new GoogleDirectSearch({ policy: p, clearance, signedIn: createSignedIn(env), stateFile: env.RESEARCH_STATE_DIR ? join(env.RESEARCH_STATE_DIR, 'google', 'direct.json') : null }) : null; }
