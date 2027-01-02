// Rebuild S1: the provider registry behind the one search call.
// Every engine plugs in the same way: a name, whether it is free, what it can emulate (devices, sessions, location),
// whether it is available, and run(request) -> { status, items }. An engine that cannot honour the request is never
// asked; it is listed in left_out with the reason. One engine failing never fails the search.
import { captureTags, mergeRecords } from './record.mjs';
import { hasPublicHost } from '../google-results.mjs';
import { refine, lensQuery } from './refine.mjs';

const hostOf = u => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };
const DEFAULT_SUPPORTS = Object.freeze({ devices: ['desktop'], sessions: ['signed_out'], location: false });

// Redirect stubs (http://go/v1/...) go before the engine's results are counted, so an engine that sent nothing else has none.
const withoutStubs = (p, r) => {
  if (p.name === 'yacy' || !Array.isArray(r?.items)) return r;
  const items = r.items.filter(x => !x?.url || hasPublicHost(x.url)), dropped = r.items.length - items.length;
  return dropped ? { ...r, items, reason: r.reason || `not_public_dropped:${dropped}` } : r;
};

export class SearchRegistry {
  // domainSignals(hosts) -> Map host -> { tracker_count, ... } (the SERP store's domainSignals), used by penalizeTrackers.
  constructor({ providers = [], now = () => new Date(), smallWeb = null, domainSignals = null } = {}) {
    this.providers = new Map();
    this.now = now; this.smallWeb = smallWeb; this.domainSignals = domainSignals;
    for (const p of providers) this.add(p);
  }
  add(p) {
    if (!p?.name || typeof p.run !== 'function') throw Error('invalid_provider');
    this.providers.set(p.name, { kind: 'free', available: () => true, ...p, supports: { ...DEFAULT_SUPPORTS, ...(p.supports || {}) } });
    return this;
  }
  list() {
    return [...this.providers.values()].map(p => ({ name: p.name, kind: p.kind, available: Boolean(p.available()), supports: p.supports }));
  }
  select(engines = 'free') {
    const all = [...this.providers.values()];
    if (engines === 'all') return { chosen: all.filter(p => p.kind !== 'open'), unknown: [] };   // open engines run inside 'searxng'
    if (engines == null || engines === 'free') return { chosen: all.filter(p => p.kind === 'free'), unknown: [] };
    const names = [...new Set(engines)];
    return { chosen: names.map(n => this.providers.get(n)).filter(Boolean), unknown: names.filter(n => !this.providers.has(n)) };
  }
  async search(req, { signal, clientID } = {}) {
    const tags = captureTags(req, this.now().toISOString());
    const { chosen, unknown } = this.select(req.engines);
    const left_out = Object.fromEntries(unknown.map(n => [n, 'unknown_engine']));
    const runnable = [];
    for (const p of chosen) {
      if (req.store && p.storable === false) left_out[p.name] = 'display_only';   // its terms allow showing results, not keeping them
      else if (!p.available()) left_out[p.name] = 'engine_unavailable';
      else if (!p.supports.devices.includes(tags.device)) left_out[p.name] = 'device_not_supported';
      else if (!p.supports.sessions.includes(tags.session)) left_out[p.name] = 'session_not_supported';
      else if (tags.location && !p.supports.location) left_out[p.name] = 'location_not_supported';
      else runnable.push(p);
    }
    const asked = req.lens ? { ...req, query: lensQuery(req.query, req.lens) } : req;
    const settled = await Promise.all(runnable.map(p => Promise.resolve()
      .then(() => p.run(asked, { signal, clientID, tags }))
      .then(r => ({ p, r: withoutStubs(p, r) }), e => ({ p, r: { status: e?.code || 'engine_failed', items: [] } }))));
    // Every engine's outcome is kept, with one of the distinct states: results, zero_results (the engine
    // answered and found nothing), failed, or not_asked (in left_out with the reason). One engine's answer never speaks for another.
    const engines = {};
    for (const { p, r } of settled) {
      const n = Array.isArray(r?.items) ? r.items.length : 0, status = r?.status || 'unknown';
      engines[p.name] = { status, state: n ? 'results' : (status === 'ok' || status === 'no_results') ? 'zero_results' : 'failed', results: n,
        ...(r?.provider ? { route: r.provider } : {}), ...(r?.device_method ? { device_method: r.device_method } : {}),
        ...(r?.cached ? { cached: true, cache_age_s: r.cache_age_s ?? null } : {}), ...(r?.retry_after_s ? { retry_after_s: r.retry_after_s } : {}),
        ...(r?.blocks ? { blocks: r.blocks } : {}), ...(r?.page_shape ? { page_shape: r.page_shape } : {}), ...(r?.link_resolution ? { link_resolution: r.link_resolution } : {}), ...(r?.extraction ? { extraction: r.extraction } : {}), ...(r?.reason ? { reason: String(r.reason).slice(0, 80) } : {}),
        ...(r?.retry_at ? { retry_at: r.retry_at } : {}), ...(r?.location_source ? { location: r.location ?? null, location_source: r.location_source, location_method: r.location_method ?? null } : {}) };
    }
    const num = req.num || 10;
    const refining = Boolean(req.lens || req.rules || (req.listicles && req.listicles !== 'keep') || req.archive || req.penalizeTrackers || this.smallWeb?.size);
    let results = mergeRecords(settled.map(x => ({ provider: x.p.name, items: Array.isArray(x.r?.items) ? x.r.items : [] })), { limit: refining ? num * 2 : num, tags });
    let extra = {};
    if (refining) {
      let trackerCounts = null;
      if (req.penalizeTrackers) {
        try {
          const rw = new Map((req.rules?.rewrite || []).map(x => [x.from_host, x.to_host]));   // look up rewritten hosts too
          const hosts = results.map(x => hostOf(x.url)).filter(Boolean).flatMap(h => rw.has(h) ? [h, rw.get(h)] : [h]);
          const signals = await this.domainSignals?.(hosts);
          if (signals) trackerCounts = new Map([...signals].map(([d, v]) => [d, Number(v?.tracker_count) || 0]));
        } catch { trackerCounts = null; }
      }
      const r = refine(results, { lens: req.lens, rules: req.rules, listicles: req.listicles || 'keep', smallWeb: this.smallWeb, archive: req.archive,
        penalizeTrackers: req.penalizeTrackers || false, trackerCounts });
      results = r.results.slice(0, num);
      extra = { refined: r.removed, ...(req.listicles === 'group' ? { listicles: r.listicles.slice(0, 5) } : {}),
        ...(req.penalizeTrackers ? { tracker_signals: trackerCounts ? 'store' : 'unavailable' } : {}) };
    }
    const answered = Object.values(engines).filter(e => e.status === 'ok' || e.status === 'no_results').length;
    const status = !settled.length ? 'no_engines'
      : results.length ? (answered === settled.length && !Object.keys(left_out).length ? 'ok' : 'partial')
      : (answered ? 'no_results' : 'failed');
    const states = Object.values(engines).map(e => e.state);
    const coverage = { asked: settled.length, results: states.filter(x => x === 'results').length, zero_results: states.filter(x => x === 'zero_results').length,
      failed: states.filter(x => x === 'failed').length, not_asked: Object.keys(left_out).length };
    return {
      status, query: req.query, coverage,
      request: { engines: req.engines ?? 'free', device: tags.device, location: tags.location, language: tags.language, session: tags.session, num },
      results, ...extra, engines, left_out, fetched_at: tags.fetched_at,
    };
  }
}
