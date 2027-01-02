// Google result hygiene, shared by every Google route (browser and SERP APIs).
//  - parseGoogleSerp(): organic results only, from a Google results page. The AI Overview, ads ("Sponsored"),
//    People also ask and other answer blocks are left out by container and by their visible labels.
//  - unwrapGoogleUrl(): turns Google's redirect links (/url?q=, /url?url=, /imgres?imgurl=) into the real destination,
//    drops ad clicks (/aclk, googleadservices.com) and flags opaque /goto tokens that need one redirect lookup.
//  - cleanUrl(): removes click-tracking parameters (utm_*, gclid, srsltid, …) and #:~:text= fragments, so the same page
//    from different engines is recognised as one result and stored links are the real, shareable URL.
//  - GoogleLinkCache: remembers token -> destination lookups (bounded, TTL, optional file) so a link is resolved once.
// Google's markup changes without notice; the exclusions are defensive and covered by fixtures in test/google-results.test.mjs.
import { parse } from 'node-html-parser';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

const GOOGLE_HOST = /^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;
const ANY_GOOGLE = /(^|\.)google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$|(^|\.)googleusercontent\.com$|(^|\.)gstatic\.com$|(^|\.)googleapis\.com$/;
const AD_HOST = /(^|\.)(googleadservices\.com|doubleclick\.net|googlesyndication\.com)$/;
const TRACKING = /^(utm_[a-z0-9_]+|msockid|gclid|gclsrc|gbraid|wbraid|dclid|fbclid|msclkid|yclid|twclid|ttclid|li_fat_id|mc_cid|mc_eid|_ga|_gl|srsltid|ved|ei|sca_esv|sca_upv|igshid|mkt_tok|oly_anon_id|oly_enc_id|vero_id|_hsenc|_hsmi|hsctatracking)$/i;

export function cleanUrl(href) {
  let u; try { u = new URL(href); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  u.username = ''; u.password = '';
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  if (u.hash.startsWith('#:~:')) u.hash = '';
  else if (u.hash.includes(':~:')) u.hash = u.hash.slice(0, u.hash.indexOf(':~:')).replace(/#$/, '');
  return u.href;
}

// Same page, different spellings (http/https, www., trailing slash, tracking) -> one key. Used for de-duplication and rank comparison.
export function urlKey(href) {
  const c = cleanUrl(href); if (!c) return null;
  const u = new URL(c);
  const path = u.pathname.replace(/\/+$/, '') || '/';
  const q = [...u.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + '=' + v).join('&');
  return u.hostname.toLowerCase().replace(/^www\./, '') + path + (q ? '?' + q : '');
}

// A public page has a dotted host. Engines sometimes send a redirect stub such as http://go/v1/... (searxng/searxng#6967).
export const hasPublicHost = href => { try { return /\.[a-z0-9-]+$/i.test(new URL(href).hostname.replace(/\.$/, '')); } catch { return false; } };

const plainDestination = v => {
  if (!v) return null;
  try { const t = new URL(v); return ['http:', 'https:'].includes(t.protocol) && !ANY_GOOGLE.test(t.hostname.toLowerCase()) && !AD_HOST.test(t.hostname.toLowerCase()) ? t.href : null; } catch { return null; }
};

// -> { kind, url, google_url }
//    kind: 'direct' (already the real URL) | 'decoded' (taken from a redirect parameter, no request) |
//          'needs_resolution' (opaque /goto token) | 'ad' (dropped) | 'google_internal' (dropped) | 'invalid' (dropped)
export function unwrapGoogleUrl(href, base = 'https://www.google.com/') {
  let u; try { u = new URL(href, base); } catch { return { kind: 'invalid', url: null, google_url: null }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { kind: 'invalid', url: null, google_url: null };
  const host = u.hostname.toLowerCase();
  if (AD_HOST.test(host)) return { kind: 'ad', url: null, google_url: u.href };
  if (GOOGLE_HOST.test(host)) {
    if (u.pathname === '/aclk' || u.pathname.startsWith('/aclk')) return { kind: 'ad', url: null, google_url: u.href };
    if (u.pathname === '/url' || u.pathname === '/imgres' || u.pathname === '/goto') {
      for (const k of ['q', 'url', 'imgrefurl', 'adurl']) {
        const t = plainDestination(u.searchParams.get(k));
        if (t) return k === 'adurl' ? { kind: 'ad', url: null, google_url: u.href } : { kind: 'decoded', url: cleanUrl(t), google_url: u.href };
      }
      if (u.pathname === '/goto' || u.pathname === '/url') return { kind: 'needs_resolution', url: null, google_url: u.href };
    }
    return { kind: 'google_internal', url: null, google_url: u.href };
  }
  if (ANY_GOOGLE.test(host)) return { kind: 'google_internal', url: null, google_url: u.href };
  return { kind: 'direct', url: cleanUrl(u.href), google_url: null };
}

// The address a result shows under its title (its <cite>: "https://www.cars.com › shopping › ford-f_150"), as a URL.
// Used only when the real link can't be resolved, and marked as not exact: the shown path can be shortened or cut ("…"),
// so it is cut at the first doubtful part. Never a Google address.
export function citeToUrl(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 500) return null;
  const parts = t.split(/\s*›\s*/);
  let head = parts.shift().trim();
  if (!head || /\s/.test(head)) return null;
  if (!/^https?:\/\//i.test(head)) head = 'https://' + head;
  const segs = [];
  for (const raw of parts) { const seg = raw.trim(); if (!seg || /…|\.\.\.|\s|[/?#]/.test(seg)) break; segs.push(encodeURIComponent(seg).replace(/%2D/gi, '-')); }
  let u; try { u = new URL(head.replace(/\/+$/, '') + (segs.length ? '/' + segs.join('/') : '/')); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return null;
  const host = u.hostname.toLowerCase();
  if (!/\.[a-z][a-z0-9-]*[a-z0-9]$/.test(host) || ANY_GOOGLE.test(host)) return null;   // a name with a letter-led TLD: no IP literals
  return cleanUrl(u.href);
}

// ---- results page parser -------------------------------------------------------------------------------------------
const LABEL_AI = /^(ai overview|ai overviews|ai mode|an ai overview is not available.*)$/i;
const LABEL_AD = /^(sponsored|sponsored results?|ads?|ad ·.*|sponsored ·.*)$/i;
const LABEL_PAA = /^(people also ask|people also search for|related searches|things to know|top stories|videos|short videos|discussions and forums|what people are saying|images|perspectives)$/i;
const LABEL_SHOP = /^(shopping|shopping results|products|popular products|more products|shop products|product results)$/i;   // presence only
// More presence-only blocks (counted in left_out, contents not read; links inside them are never organic results):
//  local_pack: the map / places block; listings: a vertical's listing carousel (vehicles, homes, jobs, hotels, ...);
//  sponsored_listings: the same carousels when paid ("Sponsored vehicles"); knowledge_panel: an entity or business panel.
const LISTING_NOUN = '(vehicles?|cars?|trucks?|homes?|houses?|properties|apartments|rentals|vacation rentals|jobs?|job listings|listings|hotels?|flights?|events?|courses|products?)';
const LABEL_LOCAL = /^(places|businesses|locations|map results|local results|places sites|nearby (places|businesses|stores)|stores)$/i;
const LABEL_LISTINGS = new RegExp('^((used |new |certified )?' + LISTING_NOUN + '( for sale| for rent| near you| nearby)?|' + LISTING_NOUN + ' from (dealers|sellers|local stores)|for sale near you)$', 'i');
const LABEL_SPONSORED_LISTINGS = new RegExp('^sponsored ' + LISTING_NOUN + '$', 'i');
const PANEL_ATTRID = /^(kc:\/|hw:\/|ss:\/|title$|subtitle$|description$)/;
// The kind of a labelled block that isn't organic: People also ask, videos, top stories, discussions, related searches,
// or another answer block ("Things to know", "Images", "Perspectives").
const answerKind = t => /^people also ask$/i.test(t) ? 'people_also_ask' : /^(short )?videos$/i.test(t) ? 'videos' : /^top stories$/i.test(t) ? 'top_stories'
  : /^(discussions and forums|what people are saying)$/i.test(t) ? 'discussions' : /^(related searches|people also search for)$/i.test(t) ? 'related_searches' : 'answer_block';
const SECTION_COUNTED = new Set(['ai_overview', 'people_also_ask', 'videos', 'top_stories', 'discussions', 'related_searches', 'answer_block']);   // counted per block, not per result
const PRESENCE_ONLY = new Set(['shopping', 'local_pack', 'listings', 'sponsored_listings', 'knowledge_panel']);
const EXCLUDED_IDS = new Set(['tads', 'tadsb', 'bottomads', 'taw', 'm-x-content', 'botstuff', 'appbar', 'top_nav']);
const RESULT_BOX = el => el.tagName === 'DIV' && (el.classList?.contains('g') || el.classList?.contains('MjjYud') || el.hasAttribute?.('data-hveid'));

// Visible text of a small element (labels such as "Sponsored" or "AI Overview"); '' for anything bigger, without walking big subtrees.
function shortText(el) { const t = textUpTo(el, 0, 80); return t === null ? '' : t.replace(/&nbsp;|\s+/g, ' ').replace(/&amp;/g, '&').trim(); }
function textUpTo(el, depth, limit) {   // null when the element is too big to be a label
  if (!el.childNodes || el.childNodes.length > 4 || depth > 3) return null;
  let out = '';
  for (const c of el.childNodes) {
    if (c.nodeType === 3) out += c.rawText;
    else if (c.nodeType === 1) { const t = textUpTo(c, depth + 1, limit); if (t === null) return null; out += t; }
    if (out.length > limit) return null;
  }
  return out;
}
function ancestors(el) { const out = []; for (let p = el.parentNode; p && p.tagName; p = p.parentNode) out.push(p); return out; }
function sectionOf(el, root) {   // the top-level block directly under the results container (or the outermost element below root)
  let cur = el;
  for (let p = el.parentNode; p && p.tagName; p = p.parentNode) {
    if (p === root || p.id === 'rso' || p.id === 'search' || p.id === 'main' || p.tagName === 'BODY') return cur;
    cur = p;
  }
  return cur;
}
const flagged = el => {
  if (!el?.tagName) return null;
  if (EXCLUDED_IDS.has(el.id)) return el.id.includes('ads') || el.id === 'taw' ? 'ad' : 'answer_block';
  const attrid = el.getAttribute?.('data-attrid') || '';
  if (/aioverview|ai_overview|sge/i.test(attrid)) return 'ai_overview';
  if (el.hasAttribute?.('data-text-ad') || el.hasAttribute?.('data-pla') || el.getAttribute?.('aria-label')?.match(/^(ads|sponsored)/i)) return 'ad';
  const cls = el.getAttribute?.('class') || '';
  if (/\b(related-question-pair|cUnQKe|commercial-unit|pla-unit|uEierd|ads-ad|commercial-unit-desktop-top)\b/.test(cls)) return /question/.test(cls) || cls.includes('cUnQKe') ? 'people_also_ask' : 'ad';
  return null;
};

export function parseGoogleSerp(html, { num = 10, base = 'https://www.google.com/' } = {}) {
  const doc = parse(String(html || ''), { blockTextElements: { script: false, style: false, noscript: false } });
  // #main: Google's basic layout (served to Firefox for Android, i.e. the mobile and tablet captures) has no #search/#rso.
  const root = doc.querySelector('#search') || doc.querySelector('#rso') || doc.querySelector('#main') || doc.querySelector('body') || doc;
  // Labels count only inside the results container: the page header's tabs ("AI Mode", "Images", "Videos") would otherwise
  // mark the wrapper around the whole page, and every result in it, as an AI Overview or answer block.
  const scoped = root.id === 'search' || root.id === 'rso' || root.id === 'main';
  const inResults = el => !scoped || ancestors(el).includes(root);
  // 1. Blocks to leave out: anything labelled as an AI Overview, ad or answer box.
  const excluded = new Map();   // section element -> reason
  // AI Overviews, People also ask and other answer blocks are counted once per block (a video carousel is one block, not
  // one per video), whether or not they hold title links.
  const sectionCounts = Object.fromEntries([...SECTION_COUNTED].map(k => [k, new Set()]));
  for (const el of doc.querySelectorAll('h1, h2, h3, [role="heading"], span, div')) {
    if (!inResults(el)) continue;
    const t = shortText(el);
    if (!t) continue;
    const reason = LABEL_AI.test(t) ? 'ai_overview' : LABEL_PAA.test(t) ? answerKind(t) : LABEL_AD.test(t) ? 'ad' : null;
    if (!reason) continue;
    const box = reason === 'ad' ? (ancestors(el).find(RESULT_BOX) || sectionOf(el, root)) : sectionOf(el, root);
    if (box && !excluded.has(box)) excluded.set(box, reason);
    if (box && SECTION_COUNTED.has(reason) && box !== root) sectionCounts[reason].add(box);
  }
  // Shopping / Products blocks: presence only (product cards are not organic results and are not read). Only headings
  // inside the results container count, never the Shopping tab or a result title that happens to say "Products".
  const shopSections = new Set();
  if (root.id === 'search' || root.id === 'rso') for (const el of root.querySelectorAll('h2, h3, [role="heading"]')) {
    if (!LABEL_SHOP.test(shortText(el)) || ancestors(el).some(a => a.tagName === 'A')) continue;
    const box = sectionOf(el, root);
    if (!box || box === root) continue;
    shopSections.add(box); if (!excluded.has(box)) excluded.set(box, 'shopping');
  }
  // Map packs, listing carousels, sponsored listings and entity panels: presence only, like Shopping.
  const blockSections = { local_pack: new Set(), listings: new Set(), sponsored_listings: new Set(), knowledge_panel: new Set() };
  if (root.id === 'search' || root.id === 'rso' || root.id === 'main') {
    for (const el of root.querySelectorAll('h2, h3, [role="heading"]')) {
      const t = shortText(el);
      if (!t || ancestors(el).some(a => a.tagName === 'A')) continue;
      const kind = LABEL_SPONSORED_LISTINGS.test(t) ? 'sponsored_listings' : LABEL_LOCAL.test(t) ? 'local_pack' : LABEL_LISTINGS.test(t) ? 'listings' : null;
      if (!kind) continue;
      const box = sectionOf(el, root);
      if (!box || box === root || shopSections.has(box)) continue;
      blockSections[kind].add(box); if (!excluded.has(box)) excluded.set(box, kind);
    }
    for (const el of root.querySelectorAll('[data-attrid]')) {
      if (!PANEL_ATTRID.test(el.getAttribute('data-attrid') || '')) continue;
      const box = sectionOf(el, root);
      if (!box || box === root || excluded.has(box)) continue;
      blockSections.knowledge_panel.add(box); excluded.set(box, 'knowledge_panel');
    }
  }
  // AI Overview capture: the first AI Overview block's text and the links it cites (never mixed into organic results).
  let ai_overview = null;
  for (const el of doc.querySelectorAll('h1, h2, h3, [role="heading"], span, div')) {
    if (!inResults(el) || !LABEL_AI.test(shortText(el)) || /not available/i.test(shortText(el))) continue;
    const box = ancestors(el).find(a => /aioverview/i.test(a.getAttribute?.('data-attrid') || '')) || ancestors(el).find(RESULT_BOX) || sectionOf(el, root);
    if (!box) break;
    const label = el.text.trim();
    const text = box.text.replace(/\s+/g, ' ').trim().replace(new RegExp('^' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*', 'i'), '').slice(0, 8000);
    const refs = [], seen = new Set();
    for (const a of box.querySelectorAll('a[href]')) {
      const l = unwrapGoogleUrl(a.getAttribute('href'), base);
      if (l.kind !== 'direct' && l.kind !== 'decoded' && l.kind !== 'needs_resolution') continue;
      // opaque links (the basic layout's /url?q=<token>) keep url null and their google_url; the browser route resolves them
      const k = l.url ? urlKey(l.url) : l.google_url; if (!k || seen.has(k)) continue; seen.add(k);
      refs.push({ index: refs.length, url: l.url, ...(l.url ? {} : { google_url: l.google_url }), title: a.text.trim().replace(/\s+/g, ' ').slice(0, 300) || null });
      if (refs.length >= 40) break;
    }
    ai_overview = { text: text || null, references: refs };
    break;
  }
  // 2. Organic results: a title (h3) inside a link, one per result box, in page order.
  const results = [], left_out = { ai_overview: 0, ad: 0, people_also_ask: 0, videos: 0, top_stories: 0, discussions: 0, related_searches: 0, answer_block: 0, shopping: 0, local_pack: 0, listings: 0, sponsored_listings: 0, knowledge_panel: 0, google_internal: 0, duplicate: 0 };
  const seenBoxes = new Set(), seenUrls = new Set(), countedSkip = new Set();
  const link_kinds = {};   // organic results by how their address was found: direct, decoded, decoded_ping, decoded_href, needs_resolution
  // mobile and tablet layouts mark the title as role="heading" instead of an h3; one title per link.
  const seenLinks = new Set();
  for (const h3 of root.querySelectorAll('a[href] h3, a[href] [role="heading"]')) {
    const a = ancestors(h3).find(p => p.tagName === 'A' && p.getAttribute('href')); if (!a) continue;
    if (seenLinks.has(a)) continue; seenLinks.add(a);
    const chain = [h3, ...ancestors(h3)];
    let reason = null;
    for (const p of chain) { if (p === doc) break; reason = excluded.get(p) || flagged(p); if (reason) break; }
    const box = chain.find(RESULT_BOX) || sectionOf(h3, root);
    if (reason && SECTION_COUNTED.has(reason)) { sectionCounts[reason].add(sectionOf(h3, root)); continue; }
    if (reason) { if (!PRESENCE_ONLY.has(reason) && !countedSkip.has(box)) { countedSkip.add(box); left_out[reason] = (left_out[reason] || 0) + 1; } continue; }
    if (seenBoxes.has(box)) continue;   // sitelinks inside one result
    let link = unwrapGoogleUrl(a.getAttribute('href'), base);
    // an opaque redirect token in href: Google often carries the destination in the same anchor's ping or data-href
    // (/url?...&url=<destination>). Read it from there when it decodes to a plain, non-Google address; no request needed.
    if (link.kind === 'needs_resolution') {
      for (const attr of ['ping', 'data-href']) {
        const v = a.getAttribute(attr); if (!v) continue;
        const alt = unwrapGoogleUrl(v, base);
        if (alt.kind === 'decoded' || alt.kind === 'direct') { link = { kind: 'decoded_' + attr.replace('data-', ''), url: alt.url, google_url: link.google_url }; break; }
      }
    }
    if (link.kind === 'ad') { if (!countedSkip.has(box)) { countedSkip.add(box); left_out.ad++; } continue; }
    if (link.kind === 'google_internal' || link.kind === 'invalid') { left_out.google_internal++; continue; }
    seenBoxes.add(box);
    const key = link.url ? urlKey(link.url) : link.google_url;
    if (seenUrls.has(key)) { left_out.duplicate++; continue; }
    seenUrls.add(key);
    // the snippet never sits inside the title link (the basic layout's line-clamped title would otherwise be taken as the snippet)
    const sn = (box?.querySelectorAll?.('[data-sncf], .VwiC3b, [style*="-webkit-line-clamp"], .lEBKkf, [data-content-feature="1"], .BNeawe.s3v9rd') || [])
      .find(e => e !== a && !ancestors(e).includes(a) && e.text.trim());
    link_kinds[link.kind] = (link_kinds[link.kind] || 0) + 1;
    const display_url = link.url ? null : citeToUrl(box?.querySelector?.('cite')?.text);
    results.push({ rank: results.length + 1, url: link.url, google_url: link.google_url, link_kind: link.kind, ...(display_url ? { display_url } : {}),
      title: h3.text.trim().slice(0, 300) || null, snippet: (sn?.text || '').trim().replace(/\s+/g, ' ').slice(0, 600) || null });
    if (results.length >= num) break;
  }
  left_out.shopping = shopSections.size;
  for (const [k, set] of Object.entries(sectionCounts)) left_out[k] = set.size;
  for (const [k, set] of Object.entries(blockSections)) left_out[k] = set.size;
  return { results, left_out, link_kinds, ...(ai_overview ? { ai_overview } : {}) };
}

// ---- page shape ----------------------------------------------------------------------------------------------------
// What a results page was made of, without its text: size and SHA-256, which layout it used, how many title links it had,
// its short block headings and its data-attrid markers. Saved with signed-out captures so a short results list can be
// explained (a plainer page, or blocks the parser skipped) without keeping the page itself.
export function pageShape(html) {
  const h = String(html || '');
  const doc = parse(h, { blockTextElements: { script: false, style: false, noscript: false } });
  const root = doc.querySelector('#rso') || doc.querySelector('#search') || doc.querySelector('#main');
  const layout = root ? root.id : 'none';
  const scope = root || doc;
  const headings = [], seen = new Set();
  for (const el of scope.querySelectorAll('h2, [role="heading"]')) {
    if (ancestors(el).some(a => a.tagName === 'A')) continue;
    const t = shortText(el); if (!t || t.length > 40 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase()); headings.push(t); if (headings.length >= 25) break;
  }
  const attrids = [...new Set(scope.querySelectorAll('[data-attrid]').map(e => (e.getAttribute('data-attrid') || '').split(/[:/]/).filter(Boolean)[0] || '').filter(Boolean))].slice(0, 20);
  const titleLinks = new Set(scope.querySelectorAll('a[href] h3, a[href] [role="heading"]').map(x => ancestors(x).find(a => a.tagName === 'A'))).size;
  return { sha256: createHash('sha256').update(h).digest('hex'), bytes: Buffer.byteLength(h), layout, title_links: titleLinks,
    sections: root ? root.childNodes.filter(c => c.nodeType === 1).length : 0, headings, attrids };
}

// ---- token -> destination cache ------------------------------------------------------------------------------------
export class GoogleLinkCache {
  constructor({ file = null, max = 5000, ttlMs = 30 * 864e5, now = Date.now } = {}) {
    this.file = file; this.max = max; this.ttlMs = ttlMs; this.now = now; this.map = new Map(); this.dirty = false;
    if (file) { try { for (const [k, v] of JSON.parse(readFileSync(file, 'utf8'))) if (v?.at && now() - v.at < ttlMs) this.map.set(k, v); } catch {} }
  }
  get(googleUrl) { const v = this.map.get(googleUrl); if (!v) return null; if (this.now() - v.at > this.ttlMs) { this.map.delete(googleUrl); return null; } return v.url; }
  set(googleUrl, url) {
    if (!googleUrl || !url) return;
    this.map.delete(googleUrl); this.map.set(googleUrl, { url, at: this.now() });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    this.dirty = true;
  }
  flush() {
    if (!this.file || !this.dirty) return;
    try { mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 }); const tmp = this.file + '.tmp'; writeFileSync(tmp, JSON.stringify([...this.map]), { mode: 0o600 }); renameSync(tmp, this.file); this.dirty = false; } catch {}
  }
  get size() { return this.map.size; }
}

// Why a Google search gave nothing and when Google is asked again (paused, out of budget), for the `google` entry of a
// search answer. Both come from the last attempt, so a time never sits next to another provider's reason.
export function googleRefusal(r) {
  const why = !['ok', 'no_results'].includes(r?.status) && Array.isArray(r?.attempts) ? r.attempts.at(-1) : null;
  const reason = r?.reason || why?.reason || why?.status;
  return { ...(reason ? { reason } : {}), ...(why?.retry_after_s ? { retry_at: new Date(Date.now() + why.retry_after_s * 1000).toISOString() } : {}) };
}
