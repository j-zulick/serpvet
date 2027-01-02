// Google search that works as well as the deployment allows, through a chain of providers.
//   browser  - the private Camoufox route (free; ~1 query per 20 s, daily cap, CAPTCHA cooldown). Always tried first in auto mode
//              unless it would make the caller wait while a configured API could answer now.
//   serper   - Serper.dev Google SERP API (optional key; 2,500 free queries at sign-up, then paid credits).
//   serpapi  - SerpApi Google engine (optional key; small free monthly allowance, then paid).
// Every provider returns the same shape: organic results only (no AI Overview, ads or answer boxes), real destination
// URLs with tracking stripped, and the original Google redirect URL kept as `google_url` when there was one.
// Identical queries are answered from a short cache; per-provider daily caps are persisted so a restart cannot overspend.
// Google's own Custom Search JSON API is not used: it is closed to new customers and discontinued on 1 Jan 2027.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { canonicalLocation, locationCountry } from './google-location.mjs';
import { join, dirname } from 'node:path';
import { cleanUrl, urlKey, unwrapGoogleUrl, hasPublicHost, GoogleLinkCache } from './google-results.mjs';
import { featuresFromSerpApi, featuresFromSerper, featuresFromLeftOut, domainView, combineSamples, rawHash } from './serp-features.mjs';

const TBS = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };
const PROVIDERS = ['browser', 'serper', 'serpapi'];
const DEVICE_PROVIDERS = new Set(['browser', 'serpapi']);   // providers that can return a mobile or tablet SERP
const SKIP = new Set(['rate_limited', 'daily_limit', 'engine_cooldown', 'engine_blocked', 'engine_unavailable', 'unsupported', 'not_configured', 'provider_error', 'transport_error', 'quota_exhausted', 'auth_failed', 'busy', 'timeout', 'bad_response']);

function readKey(env, name) {
  const file = env[name + '_FILE'];
  if (file) { try { const k = readFileSync(file, 'utf8').trim(); return k || null; } catch { throw Error('invalid_google_configuration'); } }
  return env[name] ? String(env[name]).trim() : null;
}
const int = (v, d, min, max) => { const n = v === undefined || v === '' ? d : Number(v); if (!Number.isInteger(n) || n < min || n > max) throw Error('invalid_google_configuration'); return n; };

export function googleSearchPolicy(env = {}) {
  const order = String(env.RESEARCH_GOOGLE_PROVIDERS || 'browser,serper,serpapi').split(',').map(s => s.trim()).filter(Boolean);
  if (!order.length || order.some(p => !PROVIDERS.includes(p)) || new Set(order).size !== order.length) throw Error('invalid_google_configuration');
  return {
    order,
    cacheTtlMs: int(env.RESEARCH_GOOGLE_CACHE_TTL_S, 21600, 0, 604800) * 1000,
    maxWaitMs: int(env.RESEARCH_GOOGLE_BROWSER_MAX_WAIT_MS, 25000, 0, 120000),
    // where Google places a search that names no location (a canonical name such as "Pittsburgh,Pennsylvania,United States")
    location: env.RESEARCH_GOOGLE_LOCATION ? (canonicalLocation(env.RESEARCH_GOOGLE_LOCATION) ?? (() => { throw Error('invalid_google_configuration'); })()) : null,
    serper: { key: readKey(env, 'RESEARCH_GOOGLE_SERPER_KEY'), dailyLimit: int(env.RESEARCH_GOOGLE_SERPER_DAILY_LIMIT, 80, 0, 100000), endpoint: env.RESEARCH_GOOGLE_SERPER_URL || 'https://google.serper.dev/search' },
    serpapi: { key: readKey(env, 'RESEARCH_GOOGLE_SERPAPI_KEY'), dailyLimit: int(env.RESEARCH_GOOGLE_SERPAPI_DAILY_LIMIT, 8, 0, 100000), endpoint: env.RESEARCH_GOOGLE_SERPAPI_URL || 'https://serpapi.com/search.json' },
  };
}

// Map one provider's organic list to the common result shape.
export function normalizeOrganic(items, { num = 10, offset = 0 } = {}) {
  const out = [], seen = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    const raw = it?.link || it?.url; if (!raw) continue;
    const link = unwrapGoogleUrl(raw);
    if (link.kind !== 'direct' && link.kind !== 'decoded') continue;
    const k = urlKey(link.url); if (!k || seen.has(k) || !hasPublicHost(link.url)) continue; seen.add(k);
    out.push({ rank: offset + out.length + 1, url: link.url, ...(link.google_url ? { google_url: link.google_url } : {}), link_kind: link.kind,
      title: String(it.title || '').slice(0, 300) || null, snippet: String(it.snippet || '').replace(/\s+/g, ' ').slice(0, 600) || null,
      ...(it.date ? { published_date: String(it.date).slice(0, 40) } : {}) });
    if (out.length >= num) break;
  }
  return out;
}

// Shared JSON GET/POST for the SERP API providers, with the same status mapping as search().
async function getJson(fetchImpl, url, init, signal, ms) {
  let res;
  try { res = await fetchImpl(url, { redirect: 'error', ...init, signal: AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]) }); }
  catch { return { status: signal?.aborted ? 'cancelled' : 'transport_error' }; }
  if (res.status === 401 || res.status === 403) return { status: 'auth_failed' };
  if (res.status === 429 || res.status === 402) return { status: 'quota_exhausted' };
  if (!res.ok) return { status: 'provider_error', http: res.status };
  try { return { status: 'ok', json: await res.json() }; } catch { return { status: 'bad_response' }; }
}
export class SerperProvider {
  constructor({ key, endpoint, fetchImpl = fetch }) { this.name = 'serper'; this.key = key; this.endpoint = endpoint; this.fetch = fetchImpl; }
  get configured() { return Boolean(this.key); }
  async search({ query, num, language, country, page, time_range, safe, location }, { signal } = {}) {
    if (!this.key) return { status: 'not_configured' };
    const body = { q: query, num, hl: language, page, ...(location ? { location } : {}), ...(country ? { gl: country } : {}), ...(time_range ? { tbs: TBS[time_range] } : {}), ...(safe === 'off' ? {} : { safe: 'active' }) };
    let res;
    try { res = await this.fetch(this.endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]), headers: { 'x-api-key': this.key, 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { return { status: signal?.aborted ? 'cancelled' : 'transport_error' }; }
    if (res.status === 401 || res.status === 403) return { status: 'auth_failed' };
    if (res.status === 429) return { status: 'rate_limited' };
    if (res.status === 402) return { status: 'quota_exhausted' };
    if (!res.ok) return { status: 'provider_error', http: res.status };
    let j; try { j = await res.json(); } catch { return { status: 'bad_response' }; }
    return { status: 'ok', results: normalizeOrganic(j.organic, { num, offset: (page - 1) * num }), left_out: leftOut(j, ['answerBox', 'peopleAlsoAsk', 'knowledgeGraph', 'topStories', 'aiOverview', 'ads']) };
  }
  // the full SERP JSON for serp-features.mjs (one billed query).
  async raw({ query, language, country }, { signal } = {}) {
    if (!this.key) return { status: 'not_configured' };
    return getJson(this.fetch, this.endpoint, { method: 'POST', headers: { 'x-api-key': this.key, 'content-type': 'application/json' }, body: JSON.stringify({ q: query, num: 10, hl: language, ...(country ? { gl: country } : {}) }) }, signal, 20000);
  }
}

export class SerpApiProvider {
  constructor({ key, endpoint, fetchImpl = fetch }) { this.name = 'serpapi'; this.key = key; this.endpoint = endpoint; this.fetch = fetchImpl; }
  get configured() { return Boolean(this.key); }
  async search({ query, num, language, country, page, time_range, safe, device, location }, { signal } = {}) {
    if (!this.key) return { status: 'not_configured' };
    const u = new URL(this.endpoint);
    const p = { engine: 'google', q: query, api_key: this.key, ...(location ? { location } : {}), ...(device ? { device } : {}), num: String(num), hl: language, start: String((page - 1) * num), safe: safe === 'off' ? 'off' : 'active', ...(country ? { gl: country } : {}), ...(time_range ? { tbs: TBS[time_range] } : {}) };
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    let res;
    try { res = await this.fetch(u.href, { redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]), headers: { accept: 'application/json' } }); }
    catch { return { status: signal?.aborted ? 'cancelled' : 'transport_error' }; }
    if (res.status === 401 || res.status === 403) return { status: 'auth_failed' };
    if (res.status === 429) return { status: 'quota_exhausted' };
    if (!res.ok) return { status: 'provider_error', http: res.status };
    let j; try { j = await res.json(); } catch { return { status: 'bad_response' }; }
    if (j.error && !Array.isArray(j.organic_results)) return { status: /run out|limit|exceed/i.test(j.error) ? 'quota_exhausted' : /no results/i.test(j.error) ? 'ok' : 'provider_error', results: [] };
    return { status: 'ok', results: normalizeOrganic(j.organic_results, { num, offset: (page - 1) * num }), left_out: leftOut(j, ['ai_overview', 'ads', 'answer_box', 'related_questions', 'knowledge_graph', 'top_stories', 'shopping_results']) };
  }
  // the full SERP JSON for serp-features.mjs (one billed query, never cached by SerpApi).
  async raw({ query, language, country, device }, { signal } = {}) {
    if (!this.key) return { status: 'not_configured' };
    const u = new URL(this.endpoint);
    for (const [k, v] of Object.entries({ engine: 'google', q: query, api_key: this.key, hl: language, num: '10', no_cache: 'true', ...(country ? { gl: country } : {}), ...(device ? { device } : {}) })) u.searchParams.set(k, v);
    const r = await getJson(this.fetch, u.href, { headers: { accept: 'application/json' } }, signal, 30000);
    if (r.status === 'ok' && r.json?.error && !Array.isArray(r.json.organic_results)) return { status: /run out|limit|exceed/i.test(r.json.error) ? 'quota_exhausted' : /no results/i.test(r.json.error) ? 'ok' : 'provider_error', json: r.json };
    return r;
  }
  // SerpApi returns some AI Overviews as a page_token to fetch separately (a second billed query).
  async aiOverview(pageToken, { signal } = {}) {
    if (!this.key || !/^[A-Za-z0-9_\-=.]{8,4000}$/.test(pageToken || '')) return { status: 'invalid_arguments' };
    const u = new URL(this.endpoint);
    for (const [k, v] of Object.entries({ engine: 'google_ai_overview', page_token: pageToken, api_key: this.key })) u.searchParams.set(k, v);
    return getJson(this.fetch, u.href, { headers: { accept: 'application/json' } }, signal, 30000);
  }
}
const leftOut = (j, keys) => Object.fromEntries(keys.filter(k => j?.[k] && (Array.isArray(j[k]) ? j[k].length : true)).map(k => [k, Array.isArray(j[k]) ? j[k].length : 1]));

// The browser route: wraps GoogleDirectSearch (google-direct.mjs), which owns pacing, the daily cap and CAPTCHA cooldown.
export class BrowserProvider {
  constructor({ direct }) { this.name = 'browser'; this.direct = direct; }
  get configured() { return Boolean(this.direct); }
  waitMs() { return this.direct ? this.direct.waitMs() : Infinity; }
  async search(args, opts) { if (!this.direct) return { status: 'not_configured' }; return this.direct.search(args, opts); }
}

export class DailyUsage {
  constructor({ file = null, now = Date.now }) { this.file = file; this.now = now; this.day = null; this.counts = {}; if (file) { try { const j = JSON.parse(readFileSync(file, 'utf8')); this.day = j.day; this.counts = j.counts || {}; } catch {} } }
  #roll() { const d = new Date(this.now()).toISOString().slice(0, 10); if (d !== this.day) { this.day = d; this.counts = {}; } }
  used(p) { this.#roll(); return this.counts[p] || 0; }
  add(p) { this.#roll(); this.counts[p] = (this.counts[p] || 0) + 1; this.#save(); }
  #save() { if (!this.file) return; try { mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 }); writeFileSync(this.file + '.tmp', JSON.stringify({ day: this.day, counts: this.counts }), { mode: 0o600 }); renameSync(this.file + '.tmp', this.file); } catch {} }
}

export class GoogleSearch {
  constructor({ policy, browser = null, serper = null, serpapi = null, stateDir = null, linkCache = null, now = Date.now }) {
    this.policy = policy; this.now = now;
    this.providers = { browser: browser || new BrowserProvider({ direct: null }), serper: serper || new SerperProvider({ key: policy.serper.key, endpoint: policy.serper.endpoint }), serpapi: serpapi || new SerpApiProvider({ key: policy.serpapi.key, endpoint: policy.serpapi.endpoint }) };
    this.usage = new DailyUsage({ file: stateDir ? join(stateDir, 'usage.json') : null, now });
    this.links = linkCache || new GoogleLinkCache({ file: stateDir ? join(stateDir, 'links.json') : null, now });
    this.cache = new Map();
    this.counters = { calls: 0, cache_hits: 0, ok: 0, no_results: 0, failed: 0, by_provider: {} };
  }
  limitFor(p) { return p === 'browser' ? Infinity : this.policy[p].dailyLimit; }
  status() {
    return { enabled: true, order: this.policy.order, cache_entries: this.cache.size, link_cache_entries: this.links.size, counters: structuredClone(this.counters),
      providers: Object.fromEntries(this.policy.order.map(p => [p, { configured: this.providers[p].configured, used_today: this.usage.used(p), daily_limit: p === 'browser' ? (this.providers.browser.direct?.policy.dailyLimit ?? 0) : this.policy[p].dailyLimit, ...(p === 'browser' && this.providers.browser.direct ? { browser: this.providers.browser.direct.status() } : {}) }])) };
  }
  // the devices search() can return. Mobile and tablet come from the browser route (Firefox for Android user
  // agent + viewport, free) or from SerpApi's device setting. Each answer says which (device_method).
  get supportsDevices() {
    const out = new Set(['desktop']);
    if (this.policy.order.includes('serpapi') && this.providers.serpapi?.configured) ['mobile', 'tablet'].forEach(d => out.add(d));
    if (this.policy.order.includes('browser') && this.providers.browser?.configured) (this.providers.browser.direct.policy?.devices || ['desktop', 'mobile', 'tablet']).forEach(d => out.add(d));
    return ['desktop', 'mobile', 'tablet'].filter(d => out.has(d));
  }
  #browserDevice(d) { const list = this.providers.browser?.direct?.policy?.devices; return !d || !list || list.includes(d); }
  // signed-in results come only from the browser route, with the dedicated account's session, when enabled.
  get supportsSessions() { return this.providers.browser?.direct?.signedIn && this.policy.order.includes('browser') ? ['signed_out', 'signed_in', 'signed_in_unpersonalized'] : ['signed_out']; }
  // args: { query, num=10, language='en', country, page=1, time_range, safe='active', prefer='auto'|'free'|'api', fresh=false, device='desktop'|'mobile'|'tablet', session='signed_out'|'signed_in' }
  async search(input, { signal } = {}) {
    this.counters.calls++;
    const args = { query: String(input.query || '').trim().slice(0, 300), num: Math.min(10, Math.max(1, input.num ?? 10)), language: /^[a-z]{2}$/.test(input.language || '') ? input.language : 'en',
      country: /^[a-z]{2}$/.test(input.country || '') ? input.country : null, page: Math.min(10, Math.max(1, input.page ?? 1)), time_range: TBS[input.time_range] ? input.time_range : null,
      safe: input.safe === 'off' ? 'off' : 'active', prefer: ['free', 'api'].includes(input.prefer) ? input.prefer : 'auto', device: ['mobile', 'tablet'].includes(input.device) ? input.device : null, session: ['signed_in', 'signed_in_unpersonalized'].includes(input.session) ? input.session : 'signed_out' };
    if (args.query.length < 1) return { status: 'invalid_arguments', error: true };
    // a named location wins over the configured default; either one is sent to Google and recorded on the answer
    // location "none": no location at all, not even the default (a plain look to compare with a placed one)
    if (input.location === 'none') { args.location = null; args.location_source = 'none'; }
    else if (input.location != null && input.location !== '') { args.location = canonicalLocation(input.location); args.location_source = 'request'; if (!args.location) return { status: 'invalid_arguments', error: true, reason: 'location_not_recognised' }; }
    else if (this.policy.location) { args.location = this.policy.location; args.location_source = 'default'; }
    else { args.location = null; args.location_source = null; }
    if (args.location && !args.country) args.country = locationCountry(args.location);
    const key = JSON.stringify([args.query.toLowerCase(), args.num, args.language, args.country, args.page, args.time_range, args.safe, args.device, args.session, args.location]);
    const hit = !input.fresh && this.policy.cacheTtlMs > 0 && this.cache.get(key);
    if (hit && this.now() - hit.at < this.policy.cacheTtlMs) { this.counters.cache_hits++; return { ...hit.value, cached: true, cache_age_s: Math.round((this.now() - hit.at) / 1000) }; }
    let order = this.policy.order.filter(p => this.providers[p].configured);
    if (args.device) order = order.filter(p => DEVICE_PROVIDERS.has(p) && (p !== 'browser' || this.#browserDevice(args.device)));   // Serper has no device setting; browser devices are opt-in
    if (args.session !== 'signed_out') order = order.filter(p => p === 'browser');   // SERP APIs are always signed out
    if (args.prefer === 'free') order = order.filter(p => p === 'browser');
    if (args.prefer === 'api') order = order.filter(p => p !== 'browser').concat(order.filter(p => p === 'browser'));
    // auto: don't make the caller wait for the browser's pacing when an API with budget left can answer now
    if (args.prefer === 'auto' && order[0] === 'browser') {
      const wait = this.providers.browser.waitMs();
      const apiReady = order.some(p => p !== 'browser' && this.usage.used(p) < this.limitFor(p));
      if (wait > 3000 && apiReady) order = order.filter(p => p !== 'browser').concat('browser');
    }
    const attempts = [];
    for (const p of order) {
      if (signal?.aborted) break;
      if (this.usage.used(p) >= this.limitFor(p)) { attempts.push({ provider: p, status: 'daily_limit' }); continue; }
      if (p === 'browser' && args.page > 1 && !this.providers.browser.direct?.supportsPaging) { attempts.push({ provider: p, status: 'unsupported', reason: 'paging needs the updated browser service or an API key' }); continue; }
      if (p !== 'browser') this.usage.add(p);
      const r = await this.providers[p].search(args, { signal, maxWaitMs: this.policy.maxWaitMs, links: this.links });
      attempts.push({ provider: p, status: r.status, ...(r.reason ? { reason: r.reason } : {}), ...(r.retry_after_s ? { retry_after_s: r.retry_after_s } : {}) });
      this.counters.by_provider[p] = (this.counters.by_provider[p] || 0) + 1;
      if (r.status === 'ok' || r.status === 'no_results') {
        const results = (r.results || []).map((x, i) => ({ ...x, rank: (args.page - 1) * args.num + i + 1, url: cleanUrl(x.url) || x.url }));
        const value = { status: results.length ? 'ok' : 'no_results', engine: 'google', provider: p, ...(args.location ? { location: args.location, location_source: args.location_source, location_method: p === 'browser' ? 'uule' : 'api_setting' } : args.location_source === 'none' ? { location: null, location_source: 'none' } : {}), ...(args.device ? { device: args.device, device_method: p === 'browser' ? (r.device_method || 'browser_emulation') : 'api_setting' } : {}), ...(args.session !== 'signed_out' ? { session: args.session } : {}), query: args.query, page: args.page, fetched_at: new Date(this.now()).toISOString(),
          results, ...(r.left_out ? { left_out: r.left_out } : {}), ...(r.extraction ? { extraction: r.extraction } : {}), ...(r.page_shape ? { page_shape: r.page_shape } : {}), ...(r.link_resolution ? { link_resolution: r.link_resolution } : {}), ...(r.ai_overview ? { ai_overview: r.ai_overview } : {}), attempts, cached: false,
          notes: ['Organic Google results only: the AI Overview, ads and answer boxes are left out.', p === 'browser' ? 'Fetched by a private browser (free, rate limited).' : `Fetched through the ${p} SERP API (counts against its daily cap).`] };
        this.counters[results.length ? 'ok' : 'no_results']++;
        if (results.length && this.policy.cacheTtlMs > 0) { this.cache.delete(key); this.cache.set(key, { at: this.now(), value }); while (this.cache.size > 1000) this.cache.delete(this.cache.keys().next().value); }
        this.links.flush();
        return value;
      }
      if (r.status === 'cancelled') break;
      if (!SKIP.has(r.status)) break;
    }
    this.counters.failed++;
    const last = attempts.at(-1);
    return { status: !order.length ? 'engine_unavailable' : signal?.aborted ? 'cancelled' : (last?.status === 'daily_limit' ? 'daily_limit' : ['session_expired', 'session_not_configured', 'session_not_supported'].includes(last?.status) ? last.status : 'engine_unavailable'), error: true, engine: 'google', query: args.query, results: [], attempts,
      ...(attempts.find(a => a.retry_after_s) ? { retry_after_s: Math.min(...attempts.filter(a => a.retry_after_s).map(a => a.retry_after_s)) } : {}),
      ...(last?.reason ? { reason: last.reason } : {}),
      hint: order.length ? 'Every Google provider is cooling down or out of budget. Retry later, or add a SERP API key (docs/SEARCH.md).' : 'No Google provider is configured.' };
  }

  // SERP features for one query (AI Overview with citations, PAA, featured snippet and the rest), optionally
  // sampled up to 3 times. SERP API providers only, in order serpapi → serper (every look is a billed query against the
  // same daily caps as search()); with prefer='free' or no API budget, the browser route gives presence plus, when its page shows one, the AI Overview text and cited links.
  // args: { query, language='en', country, device='desktop'|'mobile', samples=1, target_domain, prefer='auto'|'free' }
  async serpFeatures(input, { signal } = {}) {
    const args = { query: String(input.query || '').trim().slice(0, 300), language: /^[a-z]{2}$/.test(input.language || '') ? input.language : 'en',
      country: /^[a-z]{2}$/.test(input.country || '') ? input.country : null, device: ['mobile', 'tablet'].includes(input.device) ? input.device : null,
      samples: Math.min(3, Math.max(1, input.samples ?? 1)), target: typeof input.target_domain === 'string' ? input.target_domain.toLowerCase() : null };
    if (!args.query) return { status: 'invalid_arguments', error: true };
    const apis = input.prefer === 'free' ? [] : ['serpapi', 'serper'].filter(p => this.providers[p].configured && typeof this.providers[p].raw === 'function');
    const snaps = [], attempts = [];
    for (let i = 0; i < args.samples && !signal?.aborted; i++) {
      let snap = null;
      for (const p of apis) {
        if (this.usage.used(p) >= this.limitFor(p)) { attempts.push({ provider: p, status: 'daily_limit' }); continue; }
        this.usage.add(p);
        const r = await this.providers[p].raw(args, { signal });
        attempts.push({ provider: p, status: r.status });
        if (r.status !== 'ok') { if (r.status === 'cancelled') break; continue; }
        const j = r.json || {};
        let followUp = null;
        if (p === 'serpapi' && j.ai_overview?.page_token && !j.ai_overview.references) {
          if (this.usage.used(p) < this.limitFor(p)) {
            this.usage.add(p);
            const f = await this.providers.serpapi.aiOverview(j.ai_overview.page_token, { signal });
            attempts.push({ provider: p, status: f.status, step: 'ai_overview_follow_up' });
            if (f.status === 'ok' && f.json?.ai_overview) { j.ai_overview = f.json.ai_overview; followUp = rawHash(f.json); }
          } else attempts.push({ provider: p, status: 'daily_limit', step: 'ai_overview_follow_up' });
        }
        snap = { ...(p === 'serpapi' ? featuresFromSerpApi(j) : featuresFromSerper(j)), raw_sha256: rawHash(r.json || {}), ...(followUp ? { ai_overview_raw_sha256: followUp } : {}) };
        break;
      }
      if (!snap && (input.prefer === 'free' || !apis.length || attempts.every(a => a.status === 'daily_limit' || a.status === 'auth_failed' || a.status === 'quota_exhausted'))) {
        if (i > 0) break;   // the browser route is paced; one presence-only look is enough
        const r = await this.search({ query: args.query, language: args.language, country: args.country, prefer: 'free', fresh: true }, { signal });
        attempts.push({ provider: 'browser', status: r.status });
        if (r.status === 'ok' || r.status === 'no_results') snap = featuresFromLeftOut(r.left_out || {}, r.results || [], r.ai_overview || null);
      }
      if (!snap) break;
      snap.captured_at = new Date(this.now()).toISOString();
      snaps.push(snap);
    }
    if (!snaps.length) return { status: signal?.aborted ? 'cancelled' : 'engine_unavailable', error: true, query: args.query, attempts,
      hint: apis.length ? 'SERP API providers are out of budget or failing; see attempts.' : 'SERP features need RESEARCH_GOOGLE_SERPAPI_KEY (recommended: AI Overview citations) or RESEARCH_GOOGLE_SERPER_KEY. The browser route gives presence only.' };
    const last = snaps.at(-1);
    return { status: 'ok', query: args.query, language: args.language, country: args.country, device: args.device || 'desktop',
      provider: last.provider, coverage: last.coverage, ...(args.target ? { target_domain: args.target, target: domainView(last, args.target) } : {}),
      summary: combineSamples(snaps, args.target), snapshots: snaps, attempts,
      notes: ['SERP features come from the SERP API response, not from a page SerpVet read; raw_sha256 identifies the exact response.',
        last.coverage === 'presence_only' ? 'Browser route: which blocks were shown, not what they cited. Add a SerpApi key for AI Overview citations.' : null].filter(Boolean) };
  }
}

export function createGoogleSearch(env, direct) {
  const policy = googleSearchPolicy(env);
  return new GoogleSearch({ policy, browser: new BrowserProvider({ direct }), stateDir: env.RESEARCH_STATE_DIR ? join(env.RESEARCH_STATE_DIR, 'google') : null });
}
