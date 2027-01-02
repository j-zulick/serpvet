import test from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { GoogleSearch, googleSearchPolicy, SerperProvider, SerpApiProvider, BrowserProvider, normalizeOrganic } from '../src/google-search.mjs';
import { GoogleDirectSearch } from '../src/google-direct.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fixture = readFileSync(new URL('./fixtures/google/serp-mixed.html', import.meta.url), 'utf8');
const ORGANIC = [
  { position: 1, title: 'One', link: 'https://one.example.org/a?utm_source=x', snippet: 'first' },
  { position: 2, title: 'Two', link: 'https://www.google.com/url?q=https://two.example.org/&sa=U', snippet: 'second', date: 'Nov 1, 2026' },
  { position: 3, title: 'One again', link: 'http://www.one.example.org/a/', snippet: 'dupe' },
  { position: 4, title: 'Ad', link: 'https://www.googleadservices.com/pagead/aclk?x' },
];
function fakeBrowser({ status = 'ok', wait = 0, results = [{ url: 'https://b.example.org/', title: 'B', snippet: 'b' }] } = {}) {
  const calls = [];
  return { calls, provider: new BrowserProvider({ direct: { policy: { dailyLimit: 100 }, supportsPaging: false, waitMs: () => wait, status: () => ({}), async search(a) { calls.push(a); return status === 'ok' ? { status, results } : { status }; } } }) };
}
const policy = (env = {}) => googleSearchPolicy({ RESEARCH_GOOGLE_SERPER_KEY: 'sk', RESEARCH_GOOGLE_SERPAPI_KEY: 'pk', ...env });

test('policy: provider order, keys from env or file, caps; Google CSE is not an option', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gk-'));
  try {
    writeFileSync(join(dir, 'k'), 'filekey\n');
    const p = googleSearchPolicy({ RESEARCH_GOOGLE_SERPER_KEY_FILE: join(dir, 'k'), RESEARCH_GOOGLE_PROVIDERS: 'serper,browser' });
    assert.deepEqual(p.order, ['serper', 'browser']); assert.equal(p.serper.key, 'filekey'); assert.equal(p.serpapi.key, null);
    assert.equal(p.serper.dailyLimit, 80); assert.equal(p.cacheTtlMs, 21600000);
    assert.throws(() => googleSearchPolicy({ RESEARCH_GOOGLE_PROVIDERS: 'browser,cse' }), /invalid_google_configuration/);
    assert.throws(() => googleSearchPolicy({ RESEARCH_GOOGLE_SERPER_KEY_FILE: join(dir, 'missing') }), /invalid_google_configuration/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('normalizeOrganic: redirect stubs with single-label hosts are dropped', () => {
  const r = normalizeOrganic([{ link: 'http://go/v1/Acxi123', title: 'stub' }, { link: 'https://kettle.example.com/', title: 'real' }]);
  assert.deepEqual(r.map(x => [x.title, x.rank]), [['real', 1]]);
});

test('normalizeOrganic: real URLs, Google redirect kept as provenance, duplicates and ads dropped, ranks offset by page', () => {
  const r = normalizeOrganic(ORGANIC, { num: 10, offset: 10 });
  assert.deepEqual(r.map(x => [x.rank, x.url]), [[11, 'https://one.example.org/a'], [12, 'https://two.example.org/']]);
  assert.equal(r[1].google_url, 'https://www.google.com/url?q=https://two.example.org/&sa=U');
  assert.equal(r[1].published_date, 'Nov 1, 2026');
});

test('Serper: request shape (key header, hl/gl/page/tbs/safe) and organic-only mapping', async () => {
  let seen;
  const p = new SerperProvider({ key: 'sk', endpoint: 'https://google.serper.dev/search', fetchImpl: async (u, init) => { seen = { u, init }; return json(200, { organic: ORGANIC, aiOverview: { text: 'x' }, peopleAlsoAsk: [{}, {}] }); } });
  const r = await p.search({ query: 'q', num: 10, language: 'en', country: 'us', page: 2, time_range: 'week', safe: 'active' });
  assert.equal(seen.init.headers['x-api-key'], 'sk');
  assert.deepEqual(JSON.parse(seen.init.body), { q: 'q', num: 10, hl: 'en', page: 2, gl: 'us', tbs: 'qdr:w', safe: 'active' });
  assert.equal(r.status, 'ok'); assert.equal(r.results.length, 2); assert.equal(r.results[0].rank, 11);
  assert.deepEqual(r.left_out, { peopleAlsoAsk: 2, aiOverview: 1 });
  for (const [code, status] of [[401, 'auth_failed'], [429, 'rate_limited'], [402, 'quota_exhausted'], [500, 'provider_error']]) {
    const q = new SerperProvider({ key: 'k', endpoint: 'https://x.example/', fetchImpl: async () => json(code, {}) });
    assert.equal((await q.search({ query: 'q', num: 5, language: 'en', page: 1 })).status, status);
  }
});

test('SerpApi: query parameters, start offset, AI Overview and ads counted but never returned', async () => {
  let seen;
  const p = new SerpApiProvider({ key: 'pk', endpoint: 'https://serpapi.com/search.json', fetchImpl: async u => { seen = new URL(u); return json(200, { organic_results: ORGANIC, ai_overview: { text_blocks: [] }, ads: [{}, {}, {}] }); } });
  const r = await p.search({ query: 'q', num: 10, language: 'de', page: 3, time_range: 'day', safe: 'off' });
  assert.equal(seen.searchParams.get('engine'), 'google'); assert.equal(seen.searchParams.get('api_key'), 'pk');
  assert.equal(seen.searchParams.get('start'), '20'); assert.equal(seen.searchParams.get('tbs'), 'qdr:d'); assert.equal(seen.searchParams.get('safe'), 'off'); assert.equal(seen.searchParams.get('hl'), 'de');
  assert.deepEqual(r.left_out, { ai_overview: 1, ads: 3 });
  assert.ok(!JSON.stringify(r.results).includes('googleadservices'));
  const out = new SerpApiProvider({ key: 'pk', endpoint: 'https://serpapi.com/search.json', fetchImpl: async () => json(200, { error: 'Your account has run out of searches.' }) });
  assert.equal((await out.search({ query: 'q', num: 5, language: 'en', page: 1 })).status, 'quota_exhausted');
});

test('chain: browser first when it is ready; organic only; cached on repeat', async () => {
  const b = fakeBrowser(); let apiCalls = 0;
  const g = new GoogleSearch({ policy: policy(), browser: b.provider, serper: new SerperProvider({ key: 'sk', endpoint: 'https://x/', fetchImpl: async () => { apiCalls++; return json(200, { organic: ORGANIC }); } }) });
  const r1 = await g.search({ query: 'Free threaded python' });
  assert.equal(r1.status, 'ok'); assert.equal(r1.provider, 'browser'); assert.equal(apiCalls, 0); assert.equal(r1.cached, false);
  const r2 = await g.search({ query: 'free threaded PYTHON' });
  assert.equal(r2.cached, true); assert.equal(b.calls.length, 1);
  const r3 = await g.search({ query: 'free threaded python', fresh: true });
  assert.equal(r3.cached, false); assert.equal(b.calls.length, 2);
});

test('chain: browser busy for a while -> an API with budget answers now; browser rate limited -> falls through', async () => {
  const b = fakeBrowser({ wait: 15000 });
  const g = new GoogleSearch({ policy: policy(), browser: b.provider, serper: new SerperProvider({ key: 'sk', endpoint: 'https://x/', fetchImpl: async () => json(200, { organic: ORGANIC }) }) });
  const r = await g.search({ query: 'a' });
  assert.equal(r.provider, 'serper'); assert.equal(b.calls.length, 0);
  const b2 = fakeBrowser({ status: 'rate_limited' });
  const g2 = new GoogleSearch({ policy: policy(), browser: b2.provider, serper: new SerperProvider({ key: 'sk', endpoint: 'https://x/', fetchImpl: async () => json(200, { organic: ORGANIC }) }) });
  const r2 = await g2.search({ query: 'b' });
  assert.equal(r2.provider, 'serper'); assert.deepEqual(r2.attempts.map(a => [a.provider, a.status]), [['browser', 'rate_limited'], ['serper', 'ok']]);
});

test('chain: prefer=free never spends API budget; prefer=api tries APIs first', async () => {
  let api = 0;
  const serper = new SerperProvider({ key: 'sk', endpoint: 'https://x/', fetchImpl: async () => { api++; return json(200, { organic: ORGANIC }); } });
  const g = new GoogleSearch({ policy: policy(), browser: fakeBrowser({ status: 'engine_blocked' }).provider, serper });
  const r = await g.search({ query: 'c', prefer: 'free' });
  assert.equal(r.error, true); assert.equal(api, 0); assert.match(r.hint, /SERP API key/);
  const r2 = await new GoogleSearch({ policy: policy(), browser: fakeBrowser().provider, serper }).search({ query: 'd', prefer: 'api' });
  assert.equal(r2.provider, 'serper');
});

test('chain: daily caps per provider survive a restart; then the next provider is used', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gs-'));
  try {
    const mk = () => new GoogleSearch({ policy: policy({ RESEARCH_GOOGLE_PROVIDERS: 'serper,serpapi', RESEARCH_GOOGLE_SERPER_DAILY_LIMIT: '1', RESEARCH_GOOGLE_CACHE_TTL_S: '0' }), stateDir: dir,
      serper: new SerperProvider({ key: 'sk', endpoint: 'https://x/', fetchImpl: async () => json(200, { organic: ORGANIC }) }),
      serpapi: new SerpApiProvider({ key: 'pk', endpoint: 'https://y/', fetchImpl: async () => json(200, { organic_results: ORGANIC }) }) });
    assert.equal((await mk().search({ query: 'e' })).provider, 'serper');
    const again = await mk().search({ query: 'f' });   // new instance = restart
    assert.equal(again.provider, 'serpapi'); assert.equal(again.attempts[0].status, 'daily_limit');
    assert.equal(mk().status().providers.serper.used_today, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('chain: page 2 skips an old browser service and uses an API; no providers -> clear error', async () => {
  const g = new GoogleSearch({ policy: policy(), browser: fakeBrowser().provider, serper: new SerperProvider({ key: 'sk', endpoint: 'https://x/', fetchImpl: async () => json(200, { organic: ORGANIC }) }) });
  const r = await g.search({ query: 'g', page: 2 });
  assert.equal(r.provider, 'serper'); assert.equal(r.attempts[0].status, 'unsupported'); assert.equal(r.results[0].rank, 11);
  const none = new GoogleSearch({ policy: googleSearchPolicy({}), browser: new BrowserProvider({ direct: null }) });
  const n = await none.search({ query: 'h' });
  assert.equal(n.status, 'engine_unavailable'); assert.equal(n.hint, 'No Google provider is configured.');
});

// ---- browser route (GoogleDirectSearch) ----
const directPolicy = { endpoint: 'http://camoufox.test', minIntervalMs: 120, dailyLimit: 50, cooldownMs: 60000 };

test('browser route: parses the returned page (organic only) and fills /goto links from the browser’s own resolution', async () => {
  const fetchImpl = async u => u.endsWith('/serp') ? json(200, { status: 'ok', params_applied: true, html: fixture, results: [{ title: 'Free-threaded CPython benchmarks', url: 'https://bench.example.org/nogil' }] }) : new Response(null, { status: 404 });
  const d = new GoogleDirectSearch({ policy: directPolicy, fetchImpl });
  const r = await d.search({ query: 'free threaded python' });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.results.map(x => x.url), ['https://peps.python.org/pep-0779/', 'https://docs.python.org/3/howto/free-threading-python.html', 'https://bench.example.org/nogil', 'https://discuss.python.org/t/pep-779/123']);
  assert.equal(r.results[2].link_kind, 'resolved'); assert.match(r.results[2].google_url, /goto\?url=/);
  assert.equal(r.left_out.ai_overview, 1);
  assert.equal(d.supportsPaging, true);
});

test('browser route: waits for its pacing slot instead of failing; paging on an old service is reported as unsupported', async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return json(200, { status: 'ok', results: [{ url: 'https://x' + n + '.example.org/', title: 'T' }] }); };
  const d = new GoogleDirectSearch({ policy: directPolicy, fetchImpl });
  assert.equal((await d.search({ query: 'a' })).status, 'ok');
  const t0 = Date.now();
  const second = await d.search({ query: 'b' }, { maxWaitMs: 1000 });
  assert.equal(second.status, 'ok'); assert.ok(Date.now() - t0 >= 100, 'waited for the interval');
  const third = await d.search({ query: 'c' });   // no wait allowed -> rate limited as before
  assert.equal(third.status, 'rate_limited');
  await new Promise(r => setTimeout(r, 150));
  const paged = await d.search({ query: 'd', page: 2 });
  assert.equal(paged.status, 'unsupported');
});
