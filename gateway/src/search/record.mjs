// Rebuild S1: one result record for every engine.
// Each page appears once, with its rank on every engine that returned it, how many engines agree, a fused rank
// (reciprocal-rank fusion) and the capture tags it was seen under (device, location, language, session, time).
import { urlKey, cleanUrl, hasPublicHost } from '../google-results.mjs';

export const DEVICES = Object.freeze(['desktop', 'mobile', 'tablet']);
// signed_in_unpersonalized: the signed-in account with Google's personalisation switched off for that search.
export const SESSIONS = Object.freeze(['signed_out', 'signed_in', 'signed_in_unpersonalized']);
export const isSignedIn = session => session === 'signed_in' || session === 'signed_in_unpersonalized';

// Engines that answer from the same index count once as independent agreement:
// several routes to Google are one source, and DuckDuckGo, Yahoo and Ecosia web results come largely from Bing's index.
const INDEX_FAMILY = { google: 'google', google_direct: 'google', google_api: 'google', startpage: 'google',
  bing: 'bing', duckduckgo: 'bing', duckduckgo_direct: 'bing', yahoo: 'bing', ecosia: 'bing' };
export const indexFamily = engine => INDEX_FAMILY[String(engine).toLowerCase()] || String(engine).toLowerCase();

export function captureTags({ device = 'desktop', location = null, language = 'en', session = 'signed_out' } = {}, fetchedAt = new Date().toISOString()) {
  if (!DEVICES.includes(device)) throw Object.assign(Error('invalid_device'), { code: 'invalid_device' });
  if (!SESSIONS.includes(session)) throw Object.assign(Error('invalid_session'), { code: 'invalid_session' });
  // "none" asks for no location at all (Google skips its default); it is filed like a search that named none
  return { device, location: location && location !== 'none' ? location : null, language: language || 'en', session, fetched_at: fetchedAt };
}

// Where one engine result was seen: [{ engine, rank }]. SearXNG results carry their own per-engine observations.
export function observationsOf(item, index, fallbackEngine) {
  if (Array.isArray(item?.ranking?.observations) && item.ranking.observations.length) {
    return item.ranking.observations.map(o => ({ engine: String(o.engine), rank: Number(o.rank) }));
  }
  const engines = Array.isArray(item?.engines) && item.engines.length ? item.engines : (item?.engine ? [item.engine] : [fallbackEngine]);
  const rank = Number(item?.source_rank || item?.rank || index + 1);
  return engines.map(engine => ({ engine: String(engine), rank }));
}

// runs: [{ provider, items }] -> records sorted by fused rank.
export function mergeRecords(runs, { limit = 10, tags = captureTags(), k = 60 } = {}) {
  const rows = new Map();
  for (const run of runs) {
    (run.items || []).forEach((item, i) => {
      if (!item?.url) return;
      if (run.provider !== 'yacy' && !hasPublicHost(item.url)) return;   // your own YaCy index may hold intranet pages
      const key = urlKey(item.url);
      if (!key) return;
      let row = rows.get(key);
      if (!row) {
        row = { url: cleanUrl(item.url) || item.url, url_key: key, title: item.title ?? null, snippet: item.snippet ?? item.content ?? null, published_date: item.published_date ?? null, ranks: {},
          ...(item.url_exact === false ? { url_exact: false } : {}) };
        rows.set(key, row);
      } else if (row.url_exact === false && item.url_exact !== false) { delete row.url_exact; row.url = cleanUrl(item.url) || item.url; }   // another engine has the exact address
      if (!row.title && item.title) row.title = item.title;
      if (!row.snippet && (item.snippet || item.content)) row.snippet = item.snippet || item.content;
      for (const o of observationsOf(item, i, run.provider)) {
        if (Number.isFinite(o.rank) && o.rank > 0 && (row.ranks[o.engine] == null || o.rank < row.ranks[o.engine])) row.ranks[o.engine] = o.rank;
      }
    });
  }
  const best = r => Math.min(...Object.values(r.ranks));
  return [...rows.values()]
    .filter(r => Object.keys(r.ranks).length)
    .map(r => ({ ...r, score: Object.values(r.ranks).reduce((s, x) => s + 1 / (k + x), 0) }))
    .sort((a, b) => b.score - a.score || best(a) - best(b) || a.url_key.localeCompare(b.url_key))
    .slice(0, limit)
    .map((r, i) => ({
      url: r.url, url_key: r.url_key, title: r.title, snippet: r.snippet, published_date: r.published_date,
      ranks: r.ranks, engines_agreeing: Object.keys(r.ranks).length, independent_sources: new Set(Object.keys(r.ranks).map(indexFamily)).size,
      fused_rank: i + 1, score: Number(r.score.toFixed(6)), segments: ['organic'], capture: tags, ...(r.url_exact === false ? { url_exact: false } : {}),
    }));
}
