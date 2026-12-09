import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { braveApiPolicy, braveApiProvider, braveApiItems, braveApiBlocks, braveApiParams, createBraveApi, BRAVE_API_ENDPOINT } from '../src/search/brave-api.mjs';
import { SearchRegistry } from '../src/search/registry.mjs';

const FX = JSON.parse(readFileSync(new URL('./fixtures/brave-api-search.json', import.meta.url), 'utf8'));
const KEY = 'synthetic-brave-key-000';
function fake(responses) {
  const calls = [];
  const queue = Array.isArray(responses) ? [...responses] : null;
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); const r = queue ? queue.shift() : responses; return { status: r.status ?? 200, ok: (r.status ?? 200) < 300, json: async () => r.body }; };
  return { calls, fetchImpl };
}
const make = (f, { monthly = 900, daily = 40, stateDir = null, now } = {}) => braveApiProvider({ policy: { key: KEY, monthlyLimit: monthly, dailyLimit: daily }, fetchImpl: f.fetchImpl, stateDir, ...(now ? { now } : {}) });

test('brave api policy: off without a key; key file preferred; caps validated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'brave-'));
  try {
    assert.equal(braveApiPolicy({}).key, null); assert.equal(braveApiPolicy({}).monthlyLimit, 900); assert.equal(braveApiPolicy({}).dailyLimit, 40);
    writeFileSync(join(dir, 'k'), 'from-file\n');
    assert.equal(braveApiPolicy({ RESEARCH_BRAVE_API_KEY_FILE: join(dir, 'k'), RESEARCH_BRAVE_API_KEY: 'from-env' }).key, 'from-file');
    assert.equal(braveApiPolicy({ RESEARCH_BRAVE_API_KEY: 'from-env' }).key, 'from-env');
    assert.throws(() => braveApiPolicy({ RESEARCH_BRAVE_API_KEY_FILE: join(dir, 'missing') }), /invalid_brave_api_configuration/);
    assert.throws(() => braveApiPolicy({ RESEARCH_BRAVE_API_MONTHLY_LIMIT: '-1' }), /invalid_brave_api_configuration/);
    assert.throws(() => braveApiPolicy({ RESEARCH_BRAVE_API_DAILY_LIMIT: '1.5' }), /invalid_brave_api_configuration/);
    assert.equal(createBraveApi({}), null);
    assert.equal(createBraveApi({ RESEARCH_BRAVE_API_KEY: 'x' }).name, 'brave_api');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('brave api params: count, offset, safesearch, freshness, language', () => {
  const p = braveApiParams({ query: 'q', num: 50, page: 3, safe: 'off', time_range: 'week', language: 'EN' });
  assert.equal(p.get('count'), '20'); assert.equal(p.get('offset'), '2'); assert.equal(p.get('safesearch'), 'off'); assert.equal(p.get('freshness'), 'pw'); assert.equal(p.get('search_lang'), 'en');
  const d = braveApiParams({ query: 'q' });
  assert.equal(d.get('count'), '10'); assert.equal(d.get('offset'), null); assert.equal(d.get('safesearch'), 'moderate'); assert.equal(d.get('freshness'), null);
  assert.equal(braveApiParams({ query: 'q', language: 'en-US' }).get('search_lang'), null);
});

test('brave api items: web results only, deduped, tags stripped, non-web links dropped; blocks counted', () => {
  const items = braveApiItems(FX, 10);
  assert.deepEqual(items.map(x => x.url), ['https://example.com/widgets', 'https://example.org/compare', 'https://example.net/faq']);
  assert.equal(items[0].title, 'Synthetic widgets guide'); assert.equal(items[0].snippet, 'A made-up page about widgets.');
  assert.equal(items[2].snippet, null); assert.deepEqual(items.map(x => x.rank), [1, 2, 3]); assert.ok(items.every(x => x.engine === 'brave_api'));
  assert.deepEqual(braveApiBlocks(FX), { news: 2, faq: 1 });
  assert.deepEqual(braveApiItems({}, 10), []); assert.equal(braveApiBlocks(null), null);
});

test('brave api provider: sends the key as a header only, never in the URL; display-only and paid', async () => {
  const f = fake({ body: FX });
  const p = make(f);
  assert.equal(p.kind, 'paid'); assert.equal(p.storable, false);
  const r = await p.run({ query: 'synthetic widget query', num: 5 });
  assert.equal(r.status, 'ok'); assert.equal(r.items.length, 3); assert.deepEqual(r.blocks, { news: 2, faq: 1 });
  assert.ok(f.calls[0].url.startsWith(BRAVE_API_ENDPOINT + '?')); assert.ok(!f.calls[0].url.includes(KEY));
  assert.equal(f.calls[0].opts.headers['x-subscription-token'], KEY);
  assert.ok(!JSON.stringify(p).includes(KEY)); assert.ok(!JSON.stringify(p.status()).includes(KEY));
  assert.equal(p.status().display_only, true); assert.equal(p.status().used_today, 1);
});

test('brave api provider: 401 stops calls; 402 and quota 429 stop for the month; plain 429 is rate_limited', async () => {
  const a = fake([{ status: 401, body: {} }]); const pa = make(a);
  assert.equal((await pa.run({ query: 'q' })).status, 'auth_failed'); assert.equal((await pa.run({ query: 'q' })).status, 'auth_failed');
  assert.equal(a.calls.length, 1); assert.equal(pa.available(), false);
  const b = fake([{ status: 402, body: {} }]); const pb = make(b);
  assert.equal((await pb.run({ query: 'q' })).status, 'quota_exhausted'); assert.equal((await pb.run({ query: 'q' })).status, 'quota_exhausted'); assert.equal(b.calls.length, 1);
  const c = fake([{ status: 429, body: { type: 'ErrorResponse', error: { code: 'USAGE_LIMIT_EXCEEDED' } } }]); const pc = make(c);
  assert.equal((await pc.run({ query: 'q' })).status, 'quota_exhausted');
  const d = fake([{ status: 429, body: { error: { code: 'RATE_LIMITED' } } }, { status: 200, body: FX }]); const pd = make(d);
  assert.equal((await pd.run({ query: 'q' })).status, 'rate_limited'); assert.equal((await pd.run({ query: 'q' })).status, 'ok');
});

test('brave api provider: daily and monthly caps persist across restarts and roll over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brave-cap-'));
  try {
    let t = Date.parse('2026-12-08T10:00:00Z');
    const f = fake({ body: FX });
    const p1 = make(f, { daily: 2, monthly: 3, stateDir: dir, now: () => t });
    assert.equal((await p1.run({ query: 'q' })).status, 'ok'); assert.equal((await p1.run({ query: 'q' })).status, 'ok');
    const p2 = make(f, { daily: 2, monthly: 3, stateDir: dir, now: () => t });   // a restart
    assert.equal((await p2.run({ query: 'q' })).status, 'daily_limit');
    t = Date.parse('2026-12-09T10:00:00Z');
    assert.equal((await p2.run({ query: 'q' })).status, 'ok'); assert.equal((await p2.run({ query: 'q' })).status, 'monthly_limit');
    t = Date.parse('2027-01-01T00:05:00Z');
    assert.equal((await p2.run({ query: 'q' })).status, 'ok');
    assert.equal(f.calls.length, 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('registry: brave_api is asked only when named or engines=all, and never for a search that will be saved', async () => {
  const f = fake({ body: FX });
  const free = { name: 'free1', kind: 'free', run: async () => ({ status: 'ok', items: [{ url: 'https://example.com/a', title: 'A', engine: 'free1', rank: 1 }] }) };
  const reg = new SearchRegistry({ providers: [free, make(f)] });
  const dflt = await reg.search({ query: 'q' });
  assert.equal(dflt.engines.brave_api, undefined); assert.equal(f.calls.length, 0);
  const named = await reg.search({ query: 'q', engines: ['brave_api'] });
  assert.equal(named.engines.brave_api.state, 'results'); assert.equal(f.calls.length, 1);
  const all = await reg.search({ query: 'q', engines: 'all' });
  assert.equal(all.engines.brave_api.state, 'results');
  const saved = await reg.search({ query: 'q', engines: ['free1', 'brave_api'], store: true });
  assert.equal(saved.left_out.brave_api, 'display_only'); assert.equal(saved.engines.brave_api, undefined);
  assert.ok(saved.results.every(x => !String(JSON.stringify(x)).includes('brave_api')));
  assert.equal(f.calls.length, 2);
});
