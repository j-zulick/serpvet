// Your own YaCy index as a registry provider (kind 'free': part of the default free search).
// YaCy can require a login for every page, and offers only HTTP Digest authentication; SearXNG's HTTP client can't do
// that, so the gateway asks YaCy itself: GET /yacysearch.json?resource=local (this instance's index only, never the
// peer network), answering YaCy's Digest challenge (MD5, qop=auth) with the configured account.
// Results are plain items (URL, title, snippet); reading any of them later goes through the gateway's normal reader
// and its URL guard, like every other engine's results.
// Off unless RESEARCH_YACY_URL and a password (RESEARCH_YACY_PASSWORD_FILE, preferred, or RESEARCH_YACY_PASSWORD) are
// set. The password stays in this closure: never logged, returned or put on the provider object.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const bad = () => Object.assign(Error('invalid_yacy_configuration'), { code: 'invalid_yacy_configuration' });

export function yacyPolicy(env = {}) {
  if (!env.RESEARCH_YACY_URL) return null;
  let u; try { u = new URL(env.RESEARCH_YACY_URL); } catch { throw bad(); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw bad();
  let password = null;
  if (env.RESEARCH_YACY_PASSWORD_FILE) { try { password = readFileSync(env.RESEARCH_YACY_PASSWORD_FILE, 'utf8').trim() || null; } catch { throw bad(); } }
  else if (env.RESEARCH_YACY_PASSWORD) password = String(env.RESEARCH_YACY_PASSWORD) || null;
  if (!password) return null;
  const user = env.RESEARCH_YACY_USER || 'admin';
  if (!/^[\w.@-]{1,64}$/.test(user)) throw bad();
  const t = env.RESEARCH_YACY_TIMEOUT_MS === undefined || env.RESEARCH_YACY_TIMEOUT_MS === '' ? 8000 : Number(env.RESEARCH_YACY_TIMEOUT_MS);
  if (!Number.isInteger(t) || t < 1000 || t > 60000) throw bad();
  return { endpoint: u.origin + u.pathname.replace(/\/+$/, ''), user, password, timeoutMs: t };
}

// Pure: the fields of a `WWW-Authenticate: Digest ...` header, or null when it isn't a Digest challenge.
export function parseDigestChallenge(header) {
  const h = String(header || '');
  const m = /(?:^|,\s*)Digest\s+(.*)$/i.exec(h); if (!m) return null;
  const out = {};
  for (const [, k, q, v] of m[1].matchAll(/([a-zA-Z]+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/g)) out[k.toLowerCase()] = q ?? v;
  return out.nonce && out.realm !== undefined ? out : null;
}

// Pure: the Authorization header answering a Digest challenge (RFC 7616 MD5 / MD5-sess, qop=auth or none).
export function digestAuthorization({ challenge, user, password, method, uri, cnonce = randomBytes(8).toString('hex'), nc = '00000001' }) {
  const md5 = s => createHash('md5').update(s).digest('hex');
  const alg = (challenge.algorithm || 'MD5').toUpperCase();
  if (alg !== 'MD5' && alg !== 'MD5-SESS') return null;
  let ha1 = md5(`${user}:${challenge.realm}:${password}`);
  if (alg === 'MD5-SESS') ha1 = md5(`${ha1}:${challenge.nonce}:${cnonce}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = (challenge.qop || '').split(',').map(s => s.trim()).includes('auth') ? 'auth' : null;
  const response = qop ? md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${challenge.nonce}:${ha2}`);
  const parts = [`username="${user}"`, `realm="${challenge.realm}"`, `nonce="${challenge.nonce}"`, `uri="${uri}"`, `response="${response}"`, `algorithm=${alg === 'MD5' ? 'MD5' : 'MD5-sess'}`];
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (challenge.opaque !== undefined) parts.push(`opaque="${challenge.opaque}"`);
  return 'Digest ' + parts.join(', ');
}

// Pure: drop everything from '<' to the next '>' and any stray '>' (one pass, so nested or broken tags leave no '<' or '>').
function textOnly(s) {
  let out = '', inTag = false;
  for (const ch of s) {
    if (ch === '<') inTag = true;
    else if (ch === '>') inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
}

// Pure: YaCy's yacysearch.json answer -> registry items.
export function yacyItems(json, num = 10) {
  const items = json?.channels?.[0]?.items;
  const out = [], seen = new Set();
  for (const r of Array.isArray(items) ? items : []) {
    const url = typeof r?.link === 'string' ? r.link.trim() : '';
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const clean = s => typeof s === 'string' && s.trim() ? textOnly(s).replace(/\s+/g, ' ').trim().slice(0, 300) : null;
    out.push({ url, title: clean(r.title), snippet: clean(r.description), engine: 'yacy', rank: out.length + 1 });
    if (out.length >= num) break;
  }
  return out;
}

// Pure: the query's content words (lowercased, 3+ letters, common words and search filler dropped).
const STOP = new Set('the and for with from that this what which who how why when where are was were will can you your our not but all any best top good vs versus near about into over under than then them they their its his her has have had does did doing get got per via'.split(' '));
export function queryTerms(query) {
  return [...new Set(String(query || '').toLowerCase().replace(/\b[a-z]+:\S+/g, ' ').split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3 && !STOP.has(w)))].slice(0, 12);
}

// Pure: does a page with only a short title share a word with the query? Whole words of its title and address are compared,
// so "way" is not found in "gateway"; short names count ("Go" for "go language"), and a longer word may have another ending.
// Titles in languages written without spaces can't be split into words here and are kept.
const SMALL = new Set('a an as at be by do if in is it me my no of on or so to up us we'.split(' '));
const plainWords = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
function sharesWord(x, query) {
  if (UNSPACED.test(`${x.title || ''}${query}`)) return true;
  const words = plainWords(String(query).replace(/\b[a-z]+:\S+/gi, ' ')).filter(w => !STOP.has(w) && !SMALL.has(w));
  const have = plainWords(`${x.title || ''} ${decodeURIComponentSafe(x.url).replace(/^https?:\/\/(www\.)?/i, '')}`);
  return words.some(w => have.some(h => h === w || (w.length > 3 && h.startsWith(w.length > 5 ? w.slice(0, Math.max(4, w.length - 3)) : w.slice(0, 4)))));
}

// Pure: YaCy's own index ranks loosely, so a result is kept only when its title, snippet or URL holds at least half of
// the query's content words (a word matches by its first 4+ letters, so "shoe" finds "shoes"). Queries with no content
// words keep everything. An item with too little text to judge (no snippet and a title under 3 words) goes by sharesWord.
// Returns the kept items, re-ranked, and how many were dropped.
export function yacyOnTopic(items, query) {
  const terms = queryTerms(query);
  if (!terms.length) return { items, dropped: 0 };
  const need = Math.max(1, Math.ceil(terms.length / 2));
  const stems = terms.map(t => t.length > 5 ? t.slice(0, Math.max(4, t.length - 3)) : t.length > 4 ? t.slice(0, 4) : t);
  const kept = items.filter(x => {
    if (!x.snippet && String(x.title || '').split(/\s+/).filter(Boolean).length < 3) return sharesWord(x, query);
    const hay = `${x.title || ''} ${x.snippet || ''} ${decodeURIComponentSafe(x.url)}`.toLowerCase();
    return stems.filter(st => hay.includes(st)).length >= need;
  });
  return { items: kept.map((x, i) => ({ ...x, rank: i + 1 })), dropped: items.length - kept.length };
}
function decodeURIComponentSafe(u) { try { return decodeURIComponent(String(u)); } catch { return String(u); } }

export function yacyProvider({ policy, fetchImpl = fetch } = {}) {
  const endpoint = policy?.endpoint, user = policy?.user, password = policy?.password, timeoutMs = policy?.timeoutMs || 8000;
  let authFailed = false;
  return {
    name: 'yacy', kind: 'free',
    available: () => Boolean(endpoint && password) && !authFailed,
    status: () => ({ enabled: Boolean(endpoint && password), ...(authFailed ? { auth_failed: true } : {}) }),
    async run(req, { signal } = {}) {
      if (!endpoint || !password) return { status: 'not_configured', items: [] };
      if (authFailed) return { status: 'auth_failed', items: [] };
      const num = Math.min(20, Math.max(1, req.num || 10));
      const path = new URL(endpoint).pathname.replace(/\/+$/, '') + '/yacysearch.json?' + new URLSearchParams({ query: String(req.query).slice(0, 300), resource: 'local', maximumRecords: String(num), contentdom: 'text' });
      const url = new URL(endpoint).origin + path;
      const opts = extra => ({ redirect: 'error', headers: { accept: 'application/json', ...extra }, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) });
      let res;
      try {
        res = await fetchImpl(url, opts({}));
        if (res.status === 401) {
          const challenge = parseDigestChallenge(res.headers.get('www-authenticate'));
          if (!challenge) return { status: 'auth_unsupported', items: [] };
          const authorization = digestAuthorization({ challenge, user, password, method: 'GET', uri: path });
          if (!authorization) return { status: 'auth_unsupported', items: [] };
          res = await fetchImpl(url, opts({ authorization }));
          if (res.status === 401) { authFailed = true; return { status: 'auth_failed', items: [] }; }
        }
      } catch { return { status: signal?.aborted ? 'cancelled' : 'transport_error', items: [] }; }
      if (!res.ok) return { status: 'provider_error', items: [] };
      let j; try { j = await res.json(); } catch { return { status: 'bad_response', items: [] }; }
      const { items, dropped } = yacyOnTopic(yacyItems(j, num), req.query);
      return { status: items.length ? 'ok' : 'no_results', items, ...(dropped ? { reason: `off_topic_dropped:${dropped}` } : {}) };
    },
  };
}

// From the environment: null when YaCy isn't configured (the provider is then not registered at all).
export function createYacy(env = {}) {
  const policy = yacyPolicy(env);
  return policy ? yacyProvider({ policy }) : null;
}
