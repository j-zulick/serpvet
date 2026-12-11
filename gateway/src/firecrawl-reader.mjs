// Optional Firecrawl reader for the research gateway.
// Firecrawl is a fallback extractor: plain search and native reading never depend on it.
// Firecrawl removed its /v1 endpoints (ENDPOINT_REMOVED since 2026-12-10); /v2/scrape and /v2/map take the same bodies.

export function firecrawlPolicy(env = {}) {
  const flag = env.RESEARCH_FIRECRAWL_ENABLED || 'false';
  if (!['true', 'false'].includes(flag)) throw Error('invalid_firecrawl_configuration');
  if (flag === 'false') return null;
  const endpoint = env.RESEARCH_FIRECRAWL_URL || '';
  const u = new URL(endpoint);
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(u.hostname)) throw Error('firecrawl_endpoint_must_be_https');
  if (!env.RESEARCH_FIRECRAWL_API_KEY) throw Error('firecrawl_api_key_missing');
  const int = (v, d, min, max) => { const n = v === undefined ? d : Number(v); if (!Number.isInteger(n) || n < min || n > max) throw Error('invalid_firecrawl_configuration'); return n; };
  return {
    endpoint: u.href.replace(/\/+$/, ''),
    apiKey: env.RESEARCH_FIRECRAWL_API_KEY,
    timeoutMs: int(env.RESEARCH_FIRECRAWL_TIMEOUT_MS, 30000, 1000, 120000),
    maxConcurrency: int(env.RESEARCH_FIRECRAWL_CONCURRENCY, 2, 1, 8),
    dailyLimit: int(env.RESEARCH_FIRECRAWL_DAILY_LIMIT, 1000, 1, 1000000),
    maxChars: int(env.RESEARCH_FIRECRAWL_MAX_CHARS, 2 * 1024 * 1024, 1000, 10 * 1024 * 1024),
    jsHosts: (env.RESEARCH_FIRECRAWL_JS_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  };
}

export class FirecrawlReader {
  constructor({ policy, fetchImpl = fetch, now = Date.now, urlGuard = async () => {} }) {
    this.policy = policy; this.fetch = fetchImpl; this.now = now; this.urlGuard = urlGuard;
    this.active = 0; this.day = null; this.used = 0;
    this.failures = 0; this.cooldownUntil = 0;
    this.counters = { calls: 0, ok: 0, failed: 0, busy: 0, quota: 0, cooldown_skips: 0, truncated: 0 };
  }
  status() {
    return { enabled: true, active: this.active, used_today: this.used, daily_limit: this.policy.dailyLimit,
      cooling_down: this.cooldownUntil > this.now(),
      cooldown_until: this.cooldownUntil ? new Date(this.cooldownUntil).toISOString() : null,
      counters: { ...this.counters } };
  }
  #quota() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.day) { this.day = day; this.used = 0; }
    return this.used < this.policy.dailyLimit;
  }
  async read(url, { signal, maxAgeMs = 0 } = {}) {
    this.counters.calls++;
    const fail = (outcome, extra = {}) => ({ status: 'failed', extractor: 'firecrawl', url, outcome, ...extra });
    if (this.cooldownUntil > this.now()) { this.counters.cooldown_skips++; return fail('cooldown', { retry_at: new Date(this.cooldownUntil).toISOString() }); }
    if (!this.#quota()) { this.counters.quota++; return fail('daily_limit'); }
    if (this.active >= this.policy.maxConcurrency) { this.counters.busy++; return fail('busy'); }
    this.active++; // reserve the slot synchronously so concurrent callers see it
    try { await this.urlGuard(url); } // SSRF / scheme / port checks run BEFORE any request leaves the gateway
    catch (error) { this.active--; throw error; }
    this.used++;
    const timeout = AbortSignal.timeout(this.policy.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const res = await this.fetch(this.policy.endpoint + '/v2/scrape', {
        method: 'POST', signal: combined,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.policy.apiKey },
        body: JSON.stringify({ url, formats: ['markdown'], maxAge: maxAgeMs, timeout: this.policy.timeoutMs - 500 }),
      });
      if (res.status === 401 || res.status === 403) { this.#failure(); return fail('unauthorized'); }
      if (res.status === 429) { this.#failure(); return fail('rate_limited'); }
      if (!res.ok) { this.#failure(); return fail('http_' + res.status); }
      const body = await res.json();
      const data = body?.data || {};
      let markdown = typeof data.markdown === 'string' ? data.markdown : '';
      if (!body?.success || !markdown.trim()) { this.#failure(); return fail('empty'); }
      const total = markdown.length;
      const truncated = total > this.policy.maxChars;
      if (truncated) { markdown = markdown.slice(0, this.policy.maxChars); this.counters.truncated++; }
      const meta = data.metadata || {};
      this.failures = 0; this.counters.ok++;
      return { status: 'ok', extractor: 'firecrawl', url,
        final_url: typeof meta.url === 'string' ? meta.url : (typeof meta.sourceURL === 'string' ? meta.sourceURL : null),
        title: typeof meta.title === 'string' ? meta.title : null,
        http_status: Number.isInteger(meta.statusCode) ? meta.statusCode : null,
        markdown, retrieved_at: new Date(this.now()).toISOString(),
        truncated, total_chars: total, returned_chars: markdown.length };
    } catch (error) {
      if (signal?.aborted) return fail('cancelled');
      this.#failure();
      return fail(error?.name === 'TimeoutError' ? 'timeout' : 'transport_error');
    } finally { this.active--; }
  }
  // list a site's URLs with Firecrawl /v2/map (sitemap + crawl discovery). Same quota, cooldown and
  // concurrency limits as read(); only http(s) links on the start URL's hostname are returned.
  async map(url, { signal, limit = 100, search = null } = {}) {
    this.counters.calls++;
    const fail = (outcome, extra = {}) => ({ status: 'failed', tool: 'firecrawl_map', url, outcome, ...extra });
    if (this.cooldownUntil > this.now()) { this.counters.cooldown_skips++; return fail('cooldown', { retry_at: new Date(this.cooldownUntil).toISOString() }); }
    if (!this.#quota()) { this.counters.quota++; return fail('daily_limit'); }
    if (this.active >= this.policy.maxConcurrency) { this.counters.busy++; return fail('busy'); }
    this.active++;
    try { await this.urlGuard(url); } catch (error) { this.active--; throw error; }
    this.used++;
    const timeout = AbortSignal.timeout(this.policy.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const res = await this.fetch(this.policy.endpoint + '/v2/map', {
        method: 'POST', signal: combined,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.policy.apiKey },
        body: JSON.stringify({ url, limit, includeSubdomains: false, ...(search ? { search } : {}) }),
      });
      if (res.status === 401 || res.status === 403) { this.#failure(); return fail('unauthorized'); }
      if (res.status === 429) { this.#failure(); return fail('rate_limited'); }
      if (!res.ok) { this.#failure(); return fail('http_' + res.status); }
      const body = await res.json();
      if (!body?.success || !Array.isArray(body.links)) { this.#failure(); return fail('empty'); }
      const host = new URL(url).hostname.toLowerCase();
      const seen = new Set(); const links = []; let dropped = 0;
      for (const l of body.links) {
        const raw = typeof l === 'string' ? l : l?.url;
        let u; try { u = new URL(raw); } catch { dropped++; continue; }
        if (!['http:', 'https:'].includes(u.protocol) || u.hostname.toLowerCase() !== host || u.username || u.password) { dropped++; continue; }
        u.hash = ''; if (seen.has(u.href)) continue; seen.add(u.href);
        links.push({ url: u.href, ...(typeof l === 'object' && l?.title ? { title: String(l.title).slice(0, 300) } : {}), ...(typeof l === 'object' && l?.description ? { description: String(l.description).slice(0, 500) } : {}) });
        if (links.length >= limit) break;
      }
      this.failures = 0; this.counters.ok++;
      return { status: 'ok', tool: 'firecrawl_map', url, links, dropped_off_site: dropped, retrieved_at: new Date(this.now()).toISOString() };
    } catch (error) {
      if (signal?.aborted) return fail('cancelled');
      this.#failure();
      return fail(error?.name === 'TimeoutError' ? 'timeout' : 'transport_error');
    } finally { this.active--; }
  }
  #failure() {
    this.counters.failed++;
    this.failures = Math.min(10, this.failures + 1);
    if (this.failures >= 3) this.cooldownUntil = this.now() + Math.min(21600000, 60000 * 2 ** (this.failures - 3));
  }
}

// Escalation: native first; Firecrawl only when native is weak, the host is known JS-heavy, or render is requested.
export function shouldEscalate(native, { url, render = false, minChars = 400, jsHosts = [] } = {}) {
  if (render) return 'render_requested';
  const host = new URL(url).hostname.toLowerCase();
  if (jsHosts.some(h => host === h || host.endsWith('.' + h))) return 'js_heavy_host';
  if (!native || native.status !== 'ok') return 'native_failed';
  const text = native.markdown || native.text || '';
  if (text.trim().length < minChars) return 'native_thin';
  return null;
}

export async function readWithFallback(url, { nativeRead, firecrawl, render = false, minChars, jsHosts, signal } = {}) {
  let native = null;
  if (!render) { try { native = await nativeRead(url, { signal }); } catch { native = { status: 'failed', outcome: 'native_error' }; } }
  const reason = shouldEscalate(native, { url, render, minChars, jsHosts: jsHosts || firecrawl?.policy?.jsHosts || [] });
  if (!reason || !firecrawl) return native ? { ...native, extractor: native.extractor || 'native' } : { status: 'failed', url, outcome: 'firecrawl_disabled' };
  const fc = await firecrawl.read(url, { signal });
  if (fc.status === 'ok') return { ...fc, escalation_reason: reason };
  // Never fail the read because Firecrawl failed: return the native result, explicitly limited.
  if (native && native.status === 'ok') return { ...native, extractor: native.extractor || 'native', extraction_limited: true, firecrawl_outcome: fc.outcome, escalation_reason: reason };
  return { status: 'failed', url, outcome: 'all_extractors_failed', native_outcome: native?.outcome ?? 'skipped', firecrawl_outcome: fc.outcome };
}

// search_and_read: existing gateway search, then per-source reads with provenance. Never a merged blob.
export async function searchAndRead(args, { search, nativeRead, firecrawl, timeBudgetMs = 60000, now = Date.now, signal } = {}) {
  const n = Math.min(10, Math.max(1, args.num_read ?? 5));
  const started = now();
  const searched = await search(args, signal);
  const results = (searched.results || []).slice(0, n);
  const sources = [];
  for (const [rank, r] of results.entries()) {
    if (signal?.aborted) { sources.push({ rank: rank + 1, url: r.url, engine: r.engine ?? r.provider ?? null, status: 'cancelled' }); continue; }
    if (now() - started > timeBudgetMs) { sources.push({ rank: rank + 1, url: r.url, engine: r.engine ?? r.provider ?? null, status: 'skipped_time_budget' }); continue; }
    const read = await readWithFallback(r.url, { nativeRead, firecrawl, render: args.render, signal });
    sources.push({ rank: rank + 1, url: r.url, title: r.title ?? null, engine: r.engine ?? r.provider ?? null, snippet: r.content ?? r.snippet ?? null, read });
  }
  const okCount = sources.filter(s => s.read?.status === 'ok').length;
  return { status: okCount === sources.length && sources.length ? 'ok' : okCount ? 'partial' : (sources.length ? 'failed' : searched.status || 'no_results'),
    search_status: searched.status, sources, elapsed_ms: now() - started };
}
