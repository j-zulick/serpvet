import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { ddgDirectPolicy, cleanDdgResults, DdgDirectSearch } from '../src/ddg-direct.mjs';
import { createPlatform, toolSchemas } from '../src/platform.mjs';
const json = (status, b) => ({ status, ok: status < 400, json: async () => b });

test('policy defaults and validation', () => {
  const p = ddgDirectPolicy({}); assert.equal(p.minIntervalMs, 10000); assert.equal(p.dailyLimit, 200); assert.equal(p.endpoint, 'http://172.17.0.1:8790');
  assert.equal(ddgDirectPolicy({ RESEARCH_DDG_DIRECT_ENABLED: 'false' }), null);
  assert.throws(() => ddgDirectPolicy({ RESEARCH_DDG_DIRECT_ENABLED: 'yes' }));
  assert.throws(() => ddgDirectPolicy({ RESEARCH_DDG_DIRECT_INTERVAL_MS: '10' }));
});
test('cleanDdgResults: direct links kept, /l/?uddg decoded, ddg/ads/dupes/non-http dropped, provenance labelled', () => {
  const r = cleanDdgResults([
    { url: 'https://www.postgresql.org/docs/current/sql-vacuum.html', title: 'VACUUM', snippet: 's' },
    { url: 'https://duckduckgo.com/l/?uddg=' + encodeURIComponent('https://dev.to/x') + '&rut=abc', title: 'dev' },
    { url: 'https://duckduckgo.com/y.js?ad_provider=x', title: 'ad' },
    { url: 'https://www.postgresql.org/docs/current/sql-vacuum.html', title: 'dup' },
    { url: 'javascript:alert(1)' }, { url: 'not a url' },
    { url: 'https://duckduckgo.com/l/?uddg=' + encodeURIComponent('javascript:alert(1)') },
  ], 10);
  assert.deepEqual(r.map(x => x.url), ['https://www.postgresql.org/docs/current/sql-vacuum.html', 'https://dev.to/x']);
  assert.equal(r[0].engine, 'duckduckgo_direct'); assert.equal(r[0].provenance, 'camoufox_browser'); assert.equal(r[1].rank, 2);
});
test('search: ok, rate limit, challenge -> cooldown, daily cap, old camoufox without /ddg', async () => {
  let t = 1e12; let calls = [];
  const ok = new DdgDirectSearch({ policy: ddgDirectPolicy({}), now: () => t, fetchImpl: async (u, init) => { calls.push({ u, body: JSON.parse(init.body) }); return json(200, { status: 'ok', results: [{ url: 'https://a.org/1', title: 'A' }] }); } });
  const r1 = await ok.search({ query: 'postgres vacuum', region: 'de-de' });
  assert.equal(r1.status, 'ok'); assert.equal(r1.results[0].url, 'https://a.org/1');
  assert.equal(calls[0].u, 'http://172.17.0.1:8790/ddg'); assert.deepEqual(calls[0].body, { query: 'postgres vacuum', num: 10, kl: 'de-de' });
  assert.equal((await ok.search({ query: 'again' })).status, 'rate_limited'); t += 10001;
  assert.equal((await ok.search({ query: 'again' })).status, 'ok');
  const cap = new DdgDirectSearch({ policy: ddgDirectPolicy({}), now: () => t, fetchImpl: async () => json(200, { status: 'captcha' }) });
  const refused = await cap.search({ query: 'x' }); assert.equal(refused.status, 'engine_blocked'); assert.equal(refused.retry_after_s * 1000, cap.policy.cooldownMs); t += 20000;
  assert.equal((await cap.search({ query: 'x' })).status, 'engine_cooldown');
  const day = new DdgDirectSearch({ policy: ddgDirectPolicy({ RESEARCH_DDG_DIRECT_DAILY_LIMIT: '1' }), now: () => t, fetchImpl: async () => json(200, { status: 'ok', results: [] }) });
  assert.equal((await day.search({ query: 'x' })).status, 'no_results'); t += 20000; assert.equal((await day.search({ query: 'x' })).status, 'daily_limit');
  const old = new DdgDirectSearch({ policy: ddgDirectPolicy({}), now: () => t, fetchImpl: async () => json(404, {}) });
  assert.deepEqual([(await old.search({ query: 'x' })).status, (await old.search({ query: 'y' })).status], ['engine_unavailable', 'rate_limited']);
  const boom = new DdgDirectSearch({ policy: ddgDirectPolicy({}), now: () => t + 1e6, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal((await boom.search({ query: 'x' })).status, 'engine_unavailable');
});
test('platform exposes duckduckgo_search with strict schema and status', async () => {
  assert.ok(toolSchemas.duckduckgo_search);
  assert.throws(() => toolSchemas.duckduckgo_search.parse({ query: 'x', region: '../etc' }));
  assert.throws(() => toolSchemas.duckduckgo_search.parse({ query: 'x', url: 'http://169.254.169.254' }));
  const env = { RESEARCH_STATE_DIR: mkdtempSync(join(tmpdir(), 'dd-')), RESEARCH_CAMOUFOX_ENABLED: 'false', RESEARCH_PLANNER_ENABLED: 'false', RESEARCH_GOOGLE_DIRECT_ENABLED: 'false', RESEARCH_BYPARR_ENABLED: 'false', RESEARCH_FIRECRAWL_ENABLED: 'false' };
  const p = createPlatform(env, { searchService: { status: () => ({}), close() {} } });
  const s = await p.call('c1', 'research_status', {}); assert.equal(s.duckduckgo_direct.enabled, true); p.close();
  const p2 = createPlatform({ ...env, RESEARCH_DDG_DIRECT_ENABLED: 'false' }, { searchService: { status: () => ({}), close() {} } });
  assert.equal((await p2.call('c1', 'duckduckgo_search', { query: 'x' })).status, 'engine_unavailable'); p2.close();
});

test('search: a page the renderer did not recognise is reported as such; challenge wording blocks and cools down (live, 30 Nov 2026)', async () => {
  let t = 1e12;
  const page = (challenge) => new DdgDirectSearch({ policy: ddgDirectPolicy({}), now: () => t, fetchImpl: async () =>
    json(200, { status: 'unrecognised_page', page: { title: 'DuckDuckGo'.repeat(20), markers: ['header', 'x'.repeat(90)], challenge_text: challenge, text: 'never passed on' } }) });
  const plain = await page(false).search({ query: 'acme roadster' });
  assert.equal(plain.status, 'engine_unavailable'); assert.equal(plain.reason, 'unrecognised_page');
  assert.equal(plain.page.title.length, 120); assert.equal(plain.page.markers[1].length, 40); assert.equal(plain.page.challenge_text, false);
  assert.ok(!('text' in plain.page));
  const ch = page(true);
  const blocked = await ch.search({ query: 'acme roadster' });
  assert.equal(blocked.status, 'engine_blocked'); assert.equal(blocked.reason, 'challenge'); assert.equal(blocked.retry_after_s * 1000, ch.policy.cooldownMs);
  t += 15000;
  assert.equal((await ch.search({ query: 'acme roadster' })).status, 'engine_cooldown');
});
test('redirect stubs with single-label hosts are dropped', () => {
  const r = cleanDdgResults([{ url: 'http://go/v1/Acxi123', title: 'stub' }, { url: 'https://kettle.example.com/', title: 'real' }], 10);
  assert.deepEqual(r.map(x => [x.title, x.rank]), [['real', 1]]);
});
