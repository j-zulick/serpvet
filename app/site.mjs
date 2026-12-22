// Public site mode (APP_MODE=public): one search box for anyone, no sign-in. Only the open engines and YaCy are asked,
// through the gateway's `search` tool with a client the gateway treats as open-only (RESEARCH_OPEN_ONLY_CLIENTS), so a
// visitor never causes a Google call or a paid model call even if this app were misconfigured. Everything else in the
// app (research jobs, audits, grounded answers, page reads, the device grid) is not served in this mode.
//
// Limits: about 30 requests a minute per visitor (RateLimiter) and the app's daily per-visitor count (UserLimits),
// both keyed by IP address; identical searches within APP_SITE_CACHE_SECONDS are answered from memory (ResponseCache).

export const SITE_ENGINES = Object.freeze(['searxng', 'yacy']);
const DEVICES = new Set(['desktop', 'mobile', 'tablet']);

const int = (v, d, lo, hi) => { const n = v === undefined || v === '' ? d : Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw Error('invalid_site_settings'); return n; };

// Sliding one-minute window per key. take(key) -> null when allowed, else seconds until the next request is allowed.
export class RateLimiter {
  constructor({ perMinute = 30, now = Date.now, maxKeys = 100000 } = {}) { this.perMinute = perMinute; this.now = now; this.maxKeys = maxKeys; this.hits = new Map(); }
  static fromEnv(env = process.env) { return new RateLimiter({ perMinute: int(env.APP_SITE_PER_MINUTE, 30, 1, 10000) }); }
  take(key) {
    const t = this.now(), since = t - 60000;
    const list = (this.hits.get(key) || []).filter(x => x > since);
    if (list.length >= this.perMinute) { this.hits.set(key, list); return Math.max(1, Math.ceil((list[0] + 60000 - t) / 1000)); }
    list.push(t); this.hits.delete(key); this.hits.set(key, list);
    while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value);
    return null;
  }
}

// Small in-memory cache of finished searches (only answers worth repeating: ok, partial, no_results).
export class ResponseCache {
  constructor({ ttlMs = 600000, max = 500, now = Date.now } = {}) { this.ttlMs = ttlMs; this.max = max; this.now = now; this.map = new Map(); }
  static fromEnv(env = process.env) { return new ResponseCache({ ttlMs: int(env.APP_SITE_CACHE_SECONDS, 600, 0, 86400) * 1000 }); }
  get(key) {
    const e = this.map.get(key); if (!e) return null;
    if (e.expires <= this.now()) { this.map.delete(key); return null; }
    return e.value;
  }
  set(key, value) {
    if (!this.ttlMs || !['ok', 'partial', 'no_results'].includes(value?.status)) return;
    // an empty page while an engine failed may be fine on the next try
    if (value.status === 'no_results' && Object.values(value.engines || {}).includes('failed')) return;
    this.map.delete(key); this.map.set(key, { value, expires: this.now() + this.ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
}

// /api/search?q=…&page=…&lang=…&safe=…&time=…&site=… -> arguments for the gateway's `search` tool, or null when invalid.
// Always the open engines and YaCy, desktop, signed out; never `sources`, Google, a session or a location.
export function siteSearchArgs(params) {
  const q = String(params.get('q') || '').trim().replace(/\s+/g, ' ');
  if (q.length < 2 || q.length > 300) return null;
  const page = Math.min(10, Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1));
  const language = /^[a-z]{2}$/.test(params.get('lang') || '') ? params.get('lang') : 'en';
  const safe = { 0: 'off', 1: 'moderate', 2: 'strict' }[params.get('safe')] || 'moderate';
  const time = ['day', 'week', 'month', 'year'].includes(params.get('time')) ? params.get('time') : null;
  const site = siteDomain(params.get('site'));
  if (params.get('site') && !site) return null;
  return { query: q, engines: [...SITE_ENGINES], device: 'desktop', language, safe, page, num: 10, ...(time ? { time_range: time } : {}), ...(site ? { site } : {}) };
}
// A bare domain for "more from this site": letters, digits and dashes in dot-separated labels, no scheme, path or port.
export function siteDomain(v) {
  const d = String(v || '').trim().toLowerCase().replace(/^www\./, '');
  return d.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d) ? d : null;
}
export const cacheKey = args => JSON.stringify([args.query.toLowerCase(), args.page, args.language, args.safe, args.time_range || null, args.site || null]);

const httpUrl = u => { try { const x = new URL(u); return ['http:', 'https:'].includes(x.protocol) ? x.href : null; } catch { return null; } };
const text = (v, n) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : null;

// The gateway's answer, cut down to what a visitor sees: each result with its engines (and rank on each) and the
// device it was captured as, plus engine states and off-topic counts. Keep raw gateway reasons private.
export function siteView(r) {
  if (!r || typeof r !== 'object') return { status: 'gateway_bad_response', error: true };
  if (r.error || !Array.isArray(r.results)) return { status: typeof r.status === 'string' ? r.status : 'search_failed', error: true };
  const results = [];
  for (const x of r.results.slice(0, 20)) {
    const url = httpUrl(x?.url); if (!url) continue;
    const ranks = x.ranks && typeof x.ranks === 'object' ? Object.fromEntries(Object.entries(x.ranks).filter(([e, n]) => /^[a-z0-9 _.-]{1,40}$/i.test(e) && Number.isInteger(n) && n > 0).slice(0, 12)) : {};
    const device = DEVICES.has(x.capture?.device) ? x.capture.device : 'desktop';
    results.push({ rank: Number.isInteger(x.fused_rank) ? x.fused_rank : results.length + 1, title: text(x.title, 300) || url, url, snippet: text(x.snippet, 600),
      engines: Object.keys(ranks), ranks, device,
      // how many separate indexes found it: engines that share an index (Bing and Yahoo, for example) count once
      independent: Number.isInteger(x.independent_sources) && x.independent_sources > 0 ? Math.min(x.independent_sources, Object.keys(ranks).length || 1) : null });
  }
  const engines = {};
  const offTopicDropped = [];
  for (const [name, e] of Object.entries(r.engines && typeof r.engines === 'object' ? r.engines : {})) {
    if (!/^[a-z0-9_.-]{1,40}$/i.test(name)) continue;
    engines[name] = ['results', 'zero_results', 'failed'].includes(e?.state) ? e.state : 'failed';
    const match = typeof e?.reason === 'string' && /^off_topic_dropped:(\d{1,4})$/.exec(e.reason);
    if (match) offTopicDropped.push([name, Number(match[1])]);
  }
  for (const name of Object.keys(r.left_out && typeof r.left_out === 'object' ? r.left_out : {})) if (/^[a-z0-9_.-]{1,40}$/i.test(name) && !engines[name]) engines[name] = 'not_asked';
  const status = results.length ? (r.status === 'partial' ? 'partial' : 'ok') : (r.status === 'failed' || r.status === 'no_engines' ? 'failed' : 'no_results');
  return { status, query: text(r.query, 300), page: Number.isInteger(r.page) ? r.page : 1, results, engines,
    ...(offTopicDropped.length ? { off_topic_dropped: Object.fromEntries(offTopicDropped) } : {}),
    fetched_at: typeof r.fetched_at === 'string' ? r.fetched_at.slice(0, 40) : null };
}

// Crawlers may index the pages, never the API. Browsers can add the site as a search engine (OpenSearch).
export const ROBOTS_TXT = 'User-agent: *\nDisallow: /api/\nAllow: /\n';
// The site's own address for the OpenSearch template: APP_SITE_ORIGIN when set, otherwise the request's Host header
// (letters, digits, dots, dashes and an optional port only) with the scheme a proxy in front reports. null when neither is usable.
export function siteOrigin(req, configured = null) {
  if (configured) { try { const u = new URL(configured); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.origin : null; } catch { return null; } }
  const host = String(req.headers.host || '');
  if (!/^[a-z0-9.-]{1,253}(:\d{1,5})?$/i.test(host)) return null;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || req.socket?.encrypted ? 'https' : 'http';
  return `${proto}://${host.toLowerCase()}`;
}
const xml = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
export function openSearchXml(origin) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>SerpVet</ShortName>
  <Description>Search the open web with no tracking.</Description>
  <InputEncoding>UTF-8</InputEncoding>
  <Image width="16" height="16" type="image/svg+xml">${xml(origin)}/favicon.svg</Image>
  <Url type="text/html" method="get" template="${xml(origin)}/?q={searchTerms}"/>
</OpenSearchDescription>
`;
}
