// Rebuild S1: the existing engine code, wrapped as registry providers. The engines themselves are unchanged.
// Device support (S2): Google offers mobile and tablet through the browser route (free) or SerpApi. Signed-in results (S4) come from the browser route with a dedicated account's session, when enabled.
import { ddgRegion } from '../engine-router.mjs';
import { dropMisreadEngines } from './misread.mjs';

// When the off-topic filter leaves fewer than this many results, another configured open engine is asked.
const ENOUGH = 3;

const SAFE = { moderate: '1', strict: '2', off: '0' };

// The configured open engines this search has no answer from (not asked, or paused after a bad answer to another search),
// one at a time, until one has a result that fits. An engine that just answered with nothing, or just failed on this very
// search, isn't asked again. Only engines in RESEARCH_ENGINES, through SearXNG: never Google, the browser service or a
// paid API, so this is safe for open-only clients too.
async function askAnother(searchService, args, first, clientID, signal) {
  const done = a => ['ok', 'no_results', 'irrelevant_results_rejected'].includes(a.status) || (a.status === 'failed' && !first.cache_hit);
  const asked = new Set([...(first?.attempts || []).filter(done).map(a => a.engine), ...(first?.results || []).flatMap(x => x.engines || [])]);
  let dropped = 0;
  for (const name of Array.isArray(searchService.engines) ? searchService.engines : []) {
    if (asked.has(name) || ['google', 'google cse', 'duckduckgo'].includes(name)) continue;
    if (signal?.aborted) break;
    let r; try { r = await searchService.search({ ...args, engines: [name] }, clientID, signal, { extra: true }); } catch { continue; }
    const judged = dropMisreadEngines(Array.isArray(r?.results) ? r.results : [], args.query, name, { minRows: 1 });
    dropped += judged.dropped;
    if (judged.items.length) return { items: judged.items, dropped };
  }
  return { items: [], dropped };
}

export function createProviders({ searchService = null, google = null, ddg = null } = {}) {
  const list = [];
  if (searchService) list.push({
    name: 'searxng', kind: 'free',
    async run(req, { signal, clientID }) {
      const args = { query: req.query, language: req.language || 'en', safesearch: SAFE[req.safe || 'moderate'],
        pageno: req.page || 1, num_results: Math.min(20, (req.num || 10) * 2),
        ...(req.time_range ? { time_range: req.time_range === 'week' ? 'month' : req.time_range } : {}) };
      const r = await searchService.search(args, clientID, signal);
      let { items, dropped } = dropMisreadEngines(Array.isArray(r?.results) ? r.results : [], req.query, 'searxng');
      if (dropped && items.length < ENOUGH) {
        const more = await askAnother(searchService, args, r, clientID, signal);
        const seen = new Set(items.map(x => x.url));
        items = [...items, ...more.items.filter(x => !seen.has(x.url))]; dropped += more.dropped;
      }
      return { status: dropped && !items.length ? 'answered_another_query' : r?.status || 'unknown', items, ...(dropped ? { reason: `off_topic_dropped:${dropped}` } : {}) };
    },
  });
  // Each configured open engine (RESEARCH_ENGINES: brave, bing, yahoo, ...) can also be named on its own, e.g.
  // engines: ["bing"]. Kind 'open': asked only when named, never by 'free' or 'all' (the searxng provider already asks
  // them), so a named engine is one SearXNG request to that engine alone, with no routing or expansion.
  for (const name of Array.isArray(searchService?.engines) ? searchService.engines : []) {
    if (['searxng', 'google', 'duckduckgo'].includes(name) || list.some(p => p.name === name)) continue;
    list.push({
      name, kind: 'open',
      async run(req, { signal, clientID }) {
        const r = await searchService.search({ query: req.query, language: req.language || 'en', safesearch: SAFE[req.safe || 'moderate'],
          pageno: req.page || 1, num_results: Math.min(20, (req.num || 10) * 2), engines: [name],
          ...(req.time_range ? { time_range: req.time_range === 'week' ? 'month' : req.time_range } : {}) }, clientID, signal);
        // Why it failed, from SearXNG's attempt for this engine: upstream_rate_limited, upstream_captcha, cooldown, ...
        const a = (Array.isArray(r?.attempts) ? r.attempts : []).find(x => x.engine === name && x.status !== 'ok');
        const { items, dropped } = dropMisreadEngines(Array.isArray(r?.results) ? r.results : [], req.query, name);
        return { status: dropped && !items.length ? 'answered_another_query' : r?.status || 'unknown', items,
          ...(a ? { reason: a.reason || a.status, ...(a.retry_at ? { retry_at: a.retry_at } : {}) } : dropped ? { reason: `off_topic_dropped:${dropped}` } : {}) };
      },
    });
  }
  if (google) list.push({
    name: 'google', kind: 'free',
    // mobile and tablet come from the browser route or SerpApi's device setting.
    // location: a Google canonical place name, sent as uule (browser) or the API's location setting
    supports: { devices: Array.isArray(google.supportsDevices) ? google.supportsDevices : ['desktop'], sessions: Array.isArray(google.supportsSessions) ? google.supportsSessions : ['signed_out'], location: true },
    async run(req, { signal }) {
      const device = req.device && req.device !== 'desktop' ? req.device : null;
      const r = await google.search({ query: req.query, num: req.num || 10, page: req.page || 1, language: req.language || 'en',
        safe: req.safe === 'off' ? 'off' : 'active', ...(req.time_range ? { time_range: req.time_range } : {}),
        ...(device ? { device } : {}), ...(req.session && req.session !== 'signed_out' ? { session: req.session } : {}), ...(req.fresh ? { fresh: true } : {}), ...(req.location ? { location: req.location } : {}), prefer: req.engines == null || req.engines === 'free' ? 'free' : 'auto' }, { signal });
      // a refusal says why and when Google is asked again (paused, out of budget), so the caller need not read `attempts`
      const why = !['ok', 'no_results'].includes(r?.status) && Array.isArray(r?.attempts) ? r.attempts.at(-1) : null;
      const reason = r?.reason || why?.status;
      return { status: r?.status || 'unknown', provider: r?.provider || null, items: r?.status === 'ok' && Array.isArray(r.results) ? r.results : [],
        ...(r?.device_method ? { device_method: r.device_method } : {}), ...(r?.cached ? { cached: true, cache_age_s: r.cache_age_s ?? null } : {}),
        // the page's own blocks (AI Overview, ads, map pack, listings, panels...) and its shape, kept on the engine's entry
        ...(r?.left_out ? { blocks: r.left_out } : {}), ...(r?.page_shape ? { page_shape: r.page_shape } : {}), ...(r?.link_resolution ? { link_resolution: r.link_resolution } : {}), ...(r?.extraction ? { extraction: r.extraction } : {}),
        ...(reason ? { reason } : {}), ...(why && r.retry_after_s ? { retry_at: new Date(Date.now() + r.retry_after_s * 1000).toISOString() } : {}), ...(r?.location_source ? { location: r.location ?? null, location_source: r.location_source, location_method: r.location_method ?? null } : {}) };
    },
  });
  if (ddg) list.push({
    name: 'duckduckgo', kind: 'free',
    async run(req, { signal }) {
      if (req.time_range) return { status: 'time_range_not_supported', items: [] };
      if ((req.page || 1) > 1) return { status: 'page_not_supported', items: [] };
      const r = await ddg.search({ query: String(req.query).slice(0, 300), num: Math.min(10, req.num || 10), region: ddgRegion(req.language) }, { signal });
      return { status: r?.status || 'unknown', items: Array.isArray(r?.results) ? r.results : [], ...(r?.retry_after_s ? { retry_after_s: r.retry_after_s } : {}),
        ...(r?.reason ? { reason: r.reason } : {}) };
    },
  });
  return list;
}
