// Import a Google results page captured somewhere else: the Claude app's browser pane, Chrome's "Save page as" in
// DevTools device mode, or any other browser. The page is parsed with the same parser as the browser route and saved to
// the SERP store under the device and session the caller names, so it can be compared with live captures.
//
// Signed-in pages: the session is checked against the page itself. A page that shows Google's "Sign in" link is never
// saved as signed in, and a page that shows the account menu is never saved as signed out. A signed-in import must name
// the account as the dedicated test account (account: "dedicated_test"); a personal account is never a valid label.
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { parseGoogleSerp, hasPublicHost } from './google-results.mjs';
import { mergeRecords, captureTags, isSignedIn } from './search/record.mjs';

export const IMPORT_LIMITS = Object.freeze({ html_chars: 3_000_000, gz_b64_chars: 1_000_000, unzipped_bytes: 5_000_000 });
export const IMPORT_METHODS = Object.freeze(['browser_pane', 'devtools_save', 'other']);

const SIGNED_OUT = /href="[^"]*accounts\.google\.com\/(ServiceLogin|v3\/signin|signin)/i;
const SIGNED_IN = /href="[^"]*accounts\.google\.com\/(SignOutOptions|Logout)|aria-label="Google Account:/i;
const GOOGLE_PAGE = /<html[^>]*>[\s\S]*(google\.[a-z.]+\/search|\/search\?|id="(search|rso|main)")/i;

const fail = (status, reason) => ({ status, error: true, reason });

export function pageSession(html) {
  const out = SIGNED_OUT.test(html), inn = SIGNED_IN.test(html);
  return inn && !out ? 'signed_in' : out && !inn ? 'signed_out' : 'unknown';
}

export function decodeImport({ html, html_gz_b64 }) {
  if (html && html_gz_b64) return fail('invalid_arguments', 'give html or html_gz_b64, not both');
  if (html) return html.length > IMPORT_LIMITS.html_chars ? fail('page_too_large', 'html over 3,000,000 characters') : { html };
  if (!html_gz_b64) return fail('invalid_arguments', 'import needs html or html_gz_b64');
  if (html_gz_b64.length > IMPORT_LIMITS.gz_b64_chars || !/^[A-Za-z0-9+/=\s]+$/.test(html_gz_b64)) return fail('invalid_arguments', 'html_gz_b64 must be base64, at most 1,000,000 characters');
  try {
    const buf = gunzipSync(Buffer.from(html_gz_b64, 'base64'), { maxOutputLength: IMPORT_LIMITS.unzipped_bytes });
    return { html: buf.toString('utf8') };
  } catch { return fail('invalid_arguments', 'html_gz_b64 is not gzip, or unzips past 5,000,000 bytes'); }
}

// a -> { status, search_id, ... }. store: a SerpStore. a: the serp tool's arguments with action "import".
export function importSerp(client, a, { store, now = () => new Date() }) {
  if (!store) return { status: 'serp_store_disabled', error: true };
  if ((a.devices || []).length !== 1 || (a.sessions || []).length !== 1) return fail('invalid_arguments', 'import takes one device and one session');
  const device = a.devices[0], session = a.sessions[0];
  if (isSignedIn(session) && a.account !== 'dedicated_test') return fail('invalid_arguments', 'a signed-in import must set account: "dedicated_test" (signed-in captures use a dedicated test account only)');
  const d = decodeImport(a); if (d.error) return d;
  const html = d.html;
  if (!GOOGLE_PAGE.test(html)) return fail('not_a_results_page', 'this does not look like a Google results page');
  const seen = pageSession(html);
  if (isSignedIn(session) && seen === 'signed_out') return fail('page_signed_out', 'the page shows Google\'s Sign in link, so it was not captured signed in');
  if (session === 'signed_out' && seen === 'signed_in') return fail('page_signed_in', 'the page shows a signed-in account menu');
  const parsed = parseGoogleSerp(html, { num: a.num || 10 });
  const linked = parsed.results.filter(r => r.url);
  const items = linked.filter(r => hasPublicHost(r.url)).map(r => ({ url: r.url, title: r.title, snippet: r.snippet, rank: r.rank, engine: 'google' }));
  const unresolved = parsed.results.length - linked.length;   // opaque /url?q=<token> links: no network here to resolve them
  const capturedAt = a.captured_at || now().toISOString();
  const tags = captureTags({ device, session, location: a.location ?? null, language: a.language || 'en' }, capturedAt);
  const method = a.capture_method || 'other';
  const page = { sha256: createHash('sha256').update(html).digest('hex'), chars: html.length, session_seen_on_page: seen };
  const answer = {
    status: items.length ? 'ok' : 'no_results', query: a.query,
    request: { engines: ['google'], device, location: tags.location, language: tags.language, session, num: items.length },
    results: mergeRecords([{ provider: 'google', items }], { limit: Math.max(1, items.length), tags }),
    engines: { google: { status: items.length ? 'ok' : 'no_results', provenance: 'imported_html', capture_method: method, page_sha256: page.sha256, blocks: parsed.left_out } },
    left_out: { ...parsed.left_out, ...(unresolved ? { unresolved_links: unresolved } : {}) },
    coverage: { imported: true, ai_overview: Boolean(parsed.ai_overview) },
    fetched_at: capturedAt,
  };
  const label = `import:${method}${isSignedIn(session) ? ':dedicated_test' : ''}`;
  const search_id = store.saveSearch(client, answer, { source: 'import', label });
  return {
    status: answer.status, query: a.query, search_id, condition: `${device}/${session}`, label,
    account: isSignedIn(session) ? 'dedicated test account' : null, capture_method: method, captured_at: capturedAt, page,
    results: answer.results.map(r => ({ rank: r.fused_rank, url: r.url, title: r.title })), left_out: answer.left_out,
    ai_overview: parsed.ai_overview ? { shown: true, references: parsed.ai_overview.references.length } : { shown: false },
  };
}

// Server: tool calls are capped at 16 KB; an import may send up to 1 MB (a gzipped page).
export const BODY_MAX = 16384, IMPORT_BODY_MAX = 1_048_576;
export function isImportCall(body) {
  const args = body?.tool === 'serp' ? body.arguments : body?.method === 'tools/call' && body.params?.name === 'serp' ? body.params.arguments : null;
  return args?.action === 'import';
}
