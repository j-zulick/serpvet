import test from 'node:test'; import assert from 'node:assert/strict';
import { z } from 'zod';
import { captureTags, mergeRecords, observationsOf, DEVICES, SESSIONS } from '../src/search/record.mjs';
import { SearchRegistry } from '../src/search/registry.mjs';
import { createProviders } from '../src/search/providers.mjs';
import { simpleSchemas, createSimpleTools } from '../src/simple-tools.mjs';

const FIXED = () => new Date('2026-11-26T12:00:00.000Z');
const GOOGLE = [
  { rank: 1, url: 'https://www.example.org/guide/?utm_source=x', title: 'Guide', snippet: 'g1' },
  { rank: 2, url: 'https://example.net/a', title: 'A', snippet: 'g2' },
];
const SEARX = [
  { url: 'http://example.org/guide', title: 'Guide (searx)', content: 's1', engines: ['bing', 'brave'], ranking: { observations: [{ engine: 'bing', rank: 1 }, { engine: 'brave', rank: 3 }] } },
  { url: 'https://example.com/only-open', title: 'Open', content: 's2', engines: ['brave'], source_rank: 2 },
];
const provider = (name, items, extra = {}) => ({ name, kind: 'free', run: async () => ({ status: 'ok', items }), ...extra });

test('capture tags: defaults are desktop + signed_out; unknown device or session is rejected', () => {
  assert.deepEqual(captureTags({}, 't'), { device: 'desktop', location: null, language: 'en', session: 'signed_out', fetched_at: 't' });
  assert.deepEqual(DEVICES, ['desktop', 'mobile', 'tablet']);
  assert.deepEqual(SESSIONS, ['signed_out', 'signed_in', 'signed_in_unpersonalized']);
  assert.throws(() => captureTags({ device: 'watch' }), /invalid_device/);
  assert.throws(() => captureTags({ session: 'guest' }), /invalid_session/);
});

test('observations: SearXNG per-engine ranks, then engines + source rank, then the provider name + position', () => {
  assert.deepEqual(observationsOf(SEARX[0], 0, 'searxng'), [{ engine: 'bing', rank: 1 }, { engine: 'brave', rank: 3 }]);
  assert.deepEqual(observationsOf(SEARX[1], 1, 'searxng'), [{ engine: 'brave', rank: 2 }]);
  assert.deepEqual(observationsOf(GOOGLE[1], 1, 'google'), [{ engine: 'google', rank: 2 }]);
  assert.deepEqual(observationsOf({ url: 'https://x.test/' }, 4, 'duckduckgo'), [{ engine: 'duckduckgo', rank: 5 }]);
});

test('merge: one record per page across engines (www, http/https, tracking, trailing slash), ranks per engine, fused order', () => {
  const tags = captureTags({ device: 'desktop' }, 't');
  const out = mergeRecords([{ provider: 'google', items: GOOGLE }, { provider: 'searxng', items: SEARX }], { limit: 10, tags });
  assert.equal(out.length, 3);
  const guide = out[0];
  assert.equal(guide.url_key, 'example.org/guide');
  assert.deepEqual(guide.ranks, { google: 1, bing: 1, brave: 3 });
  assert.equal(guide.engines_agreeing, 3);
  assert.equal(guide.fused_rank, 1);
  assert.equal(guide.title, 'Guide');
  assert.deepEqual(guide.segments, ['organic']);
  assert.deepEqual(guide.capture, tags);
  assert.deepEqual(out.map(r => r.fused_rank), [1, 2, 3]);
  assert.ok(out[0].score > out[1].score);
  assert.equal(mergeRecords([{ provider: 'google', items: GOOGLE }], { limit: 1, tags }).length, 1);
});

test('merge: redirect stubs with single-label hosts are dropped for every engine; your own YaCy index keeps intranet pages', () => {
  const items = [{ url: 'http://go/v1/Acxi123', title: 'stub' }, { url: 'https://kettle.example.com/', title: 'real' }, { url: 'https://dot.example.org./x', title: 'trailing dot' }];
  for (const provider of ['brave_api', 'kagi', 'marginalia', 'duckduckgo', 'google', 'searxng']) {
    const out = mergeRecords([{ provider, items }]);
    assert.deepEqual(out.map(r => r.title), ['real', 'trailing dot'], provider);
    assert.equal(out[0].ranks[provider], 2, 'the engine\'s own rank stays');
  }
  assert.deepEqual(mergeRecords([{ provider: 'yacy', items: [{ url: 'http://wiki/page', title: 'intranet' }] }]).map(r => r.url), ['http://wiki/page']);
});

test('registry: an engine that sent only redirect stubs counts as zero results, with the reason', async () => {
  const stub = { url: 'http://go/v1/Acxi123', title: 'stub' };
  const reg = new SearchRegistry({ now: FIXED, providers: [provider('kagi', [stub, { ...stub, url: 'http://go/v1/b' }]), provider('searxng', [...SEARX, stub])] });
  const r = await reg.search({ query: 'q', engines: ['kagi', 'searxng'] });
  assert.deepEqual([r.engines.kagi.state, r.engines.kagi.results, r.engines.kagi.reason], ['zero_results', 0, 'not_public_dropped:2']);
  assert.deepEqual([r.engines.searxng.state, r.engines.searxng.results, r.engines.searxng.reason], ['results', SEARX.length, 'not_public_dropped:1']);
  assert.ok(r.results.length && r.results.every(x => !x.url.includes('//go/')));
});

test('registry: your own YaCy index keeps intranet pages, and an engine keeps its own reason', async () => {
  const wiki = { url: 'http://wiki/page', title: 'intranet' };
  const reg = new SearchRegistry({ now: FIXED, providers: [provider('yacy', [wiki]), provider('kagi', [], { run: async () => ({ status: 'ok', items: [wiki], reason: 'off_topic_dropped:3' }) })] });
  const r = await reg.search({ query: 'q', engines: ['yacy', 'kagi'] });
  assert.deepEqual(r.results.map(x => [x.url, Object.keys(x.ranks)]), [['http://wiki/page', ['yacy']]]);
  assert.deepEqual([r.engines.yacy.results, r.engines.kagi.results, r.engines.kagi.reason], [1, 0, 'off_topic_dropped:3']);
});

test('registry: free / all / named selection; unknown names reported, never fatal', () => {
  const reg = new SearchRegistry({ providers: [provider('google', GOOGLE), provider('searxng', SEARX), provider('paidx', [], { kind: 'paid' })] });
  assert.deepEqual(reg.select('free').chosen.map(p => p.name), ['google', 'searxng']);
  assert.deepEqual(reg.select('all').chosen.map(p => p.name), ['google', 'searxng', 'paidx']);
  const named = reg.select(['searxng', 'nope']);
  assert.deepEqual(named.chosen.map(p => p.name), ['searxng']);
  assert.deepEqual(named.unknown, ['nope']);
  assert.deepEqual(reg.list().find(p => p.name === 'google').supports, { devices: ['desktop'], sessions: ['signed_out'], location: false });
  assert.throws(() => reg.add({ name: 'broken' }), /invalid_provider/);
});

test('registry search: merged records, per-engine status, capture tags and request echo', async () => {
  const reg = new SearchRegistry({ providers: [provider('google', GOOGLE), provider('searxng', SEARX)], now: FIXED });
  const r = await reg.search({ query: 'guide', num: 5 });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.request, { engines: 'free', device: 'desktop', location: null, language: 'en', session: 'signed_out', num: 5 });
  assert.deepEqual(r.engines, { google: { status: 'ok', state: 'results', results: 2 }, searxng: { status: 'ok', state: 'results', results: 2 } });
  assert.equal(r.results[0].capture.fetched_at, '2026-11-26T12:00:00.000Z');
  assert.deepEqual(r.left_out, {});
});

test('registry search: engines that cannot honour device, session or location are left out with the reason', async () => {
  const mobileOk = provider('mobileok', GOOGLE, { supports: { devices: ['desktop', 'mobile'], sessions: ['signed_out'] } });
  const reg = new SearchRegistry({ providers: [provider('searxng', SEARX), mobileOk], now: FIXED });
  const r = await reg.search({ query: 'guide', device: 'mobile' });
  assert.equal(r.status, 'partial');
  assert.deepEqual(r.left_out, { searxng: 'device_not_supported' });
  assert.ok(r.results.every(x => x.capture.device === 'mobile'));
  const s = await reg.search({ query: 'guide', session: 'signed_in' });
  assert.equal(s.status, 'no_engines');
  assert.deepEqual(s.left_out, { searxng: 'session_not_supported', mobileok: 'session_not_supported' });
  const l = await reg.search({ query: 'guide', location: 'Pittsburgh, PA', engines: ['searxng'] });
  assert.deepEqual(l.left_out, { searxng: 'location_not_supported' });
});

test('registry search: one engine failing or unavailable never fails the search', async () => {
  const boom = { name: 'boom', kind: 'free', run: async () => { throw Object.assign(Error('x'), { code: 'transport_error' }); } };
  const off = provider('off', GOOGLE, { available: () => false });
  const reg = new SearchRegistry({ providers: [provider('searxng', SEARX), boom, off], now: FIXED });
  const r = await reg.search({ query: 'guide' });
  assert.equal(r.status, 'partial');
  assert.equal(r.engines.boom.status, 'transport_error');
  assert.equal(r.left_out.off, 'engine_unavailable');
  assert.equal(r.results.length, 2);
  const none = await new SearchRegistry({ providers: [boom] }).search({ query: 'guide' });
  assert.equal(none.status, 'failed');
});

test('providers: existing engine services are wrapped without changing their arguments', async () => {
  const seen = {};
  const providers = createProviders({
    searchService: { search: async (a, id) => { seen.searx = { a, id }; return { status: 'ok', results: SEARX }; } },
    google: { search: async a => { seen.google = a; return { status: 'ok', provider: 'browser', results: GOOGLE }; } },
    ddg: { search: async a => { seen.ddg = a; return { status: 'ok', results: [{ url: 'https://example.org/guide', title: 'D' }] }; } },
  });
  assert.deepEqual(providers.map(p => p.name), ['searxng', 'google', 'duckduckgo']);
  const reg = new SearchRegistry({ providers, now: FIXED });
  const r = await reg.search({ query: 'guide', num: 4, safe: 'strict', language: 'de' }, { clientID: 'c1' });
  assert.equal(seen.searx.id, 'c1');
  assert.deepEqual(seen.searx.a, { query: 'guide', language: 'de', safesearch: '2', pageno: 1, num_results: 8 });
  assert.equal(seen.google.prefer, 'free');
  assert.equal(seen.google.fresh, undefined, 'an ordinary search may be answered from the cache');
  await reg.search({ query: 'guide', engines: ['google'], fresh: true }, { clientID: 'c1' });
  assert.equal(seen.google.fresh, true, 'fresh reaches the Google provider');
  assert.equal(seen.ddg.region, 'de-de');
  assert.equal(r.engines.google.route, 'browser');
  assert.deepEqual(r.results[0].ranks, { google: 1, bing: 1, brave: 3, duckduckgo: 1 });
  const t = await providers[2].run({ query: 'x', time_range: 'day' }, {});
  assert.equal(t.status, 'time_range_not_supported');
});

test('simple search: no new options = the old path; engines/device/session use the registry and keep the site filter', async () => {
  const S = simpleSchemas(z);
  const calls = [];
  const call = async (id, name, args) => { calls.push(name); return { status: 'ok', results: [] }; };
  const registry = new SearchRegistry({ providers: [provider('google', GOOGLE), provider('searxng', SEARX)], now: FIXED });
  const tools = createSimpleTools({ call, registry, sleep: async () => {} });
  await tools.handle('c', 'search', S.search.parse({ query: 'guide' }));
  assert.deepEqual(calls, ['compare_search']);
  const r = await tools.handle('c', 'search', S.search.parse({ query: 'guide', engines: 'free', site: 'example.org' }));
  assert.deepEqual(calls, ['compare_search']);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.results.map(x => x.url_key), ['example.org/guide']);
  assert.equal(r.results[0].fused_rank, 1);
  assert.throws(() => S.search.parse({ query: 'guide', device: 'watch' }));
  const noReg = createSimpleTools({ call, sleep: async () => {} });
  assert.equal((await noReg.handle('c', 'search', S.search.parse({ query: 'guide', device: 'mobile' }))).status, 'engines_unavailable');
});

test('a configured open engine can be named alone: one SearXNG request to that engine; free and all never ask it twice', async () => {
  const asked = [];
  const searchService = { engines: ['brave', 'bing', 'yahoo', 'duckduckgo'],
    search: async args => { asked.push(args.engines || 'routed'); return { status: 'ok', results: [{ url: `https://${(args.engines || ['mix'])[0]}.example/1`, title: 't', content: 'c', engines: args.engines || ['bing'] }] }; } };
  const providers = createProviders({ searchService, ddg: { search: async () => ({ status: 'ok', results: [] }) } });
  assert.deepEqual(providers.map(p => `${p.name}:${p.kind}`), ['searxng:free', 'brave:open', 'bing:open', 'yahoo:open', 'duckduckgo:free'],
    'duckduckgo keeps its own browser provider');
  const reg = new SearchRegistry({ providers, now: FIXED });
  const r = await reg.search({ query: 'acme roadster', engines: ['yahoo'] });
  assert.equal(r.status, 'ok');
  assert.deepEqual(asked, [['yahoo']]);
  assert.deepEqual(r.results[0].ranks, { yahoo: 1 });
  assert.equal(r.engines.yahoo.state, 'results');
  asked.length = 0;
  await reg.search({ query: 'acme roadster', engines: 'all' });
  await reg.search({ query: 'acme roadster' });
  assert.deepEqual(asked, ['routed', 'routed'], 'free and all ask SearXNG once, not each open engine again');
  assert.equal((await reg.search({ query: 'q', engines: ['qwant'] })).left_out.qwant, 'unknown_engine');
});

test('a named open engine that fails says why: SearXNG\'s reason and retry time reach the engine entry', async () => {
  const searchService = { engines: ['brave'], search: async () => ({ status: 'degraded', results: [],
    attempts: [{ engine: 'brave', status: 'failed', reason: 'upstream_rate_limited', retry_at: '2026-11-30T22:30:00.000Z' }] }) };
  const reg = new SearchRegistry({ providers: createProviders({ searchService }), now: FIXED });
  const r = await reg.search({ query: 'acme roadster', engines: ['brave'] });
  assert.equal(r.status, 'failed');
  assert.equal(r.engines.brave.state, 'failed');
  assert.equal(r.engines.brave.reason, 'upstream_rate_limited');
  assert.equal(r.engines.brave.retry_at, '2026-11-30T22:30:00.000Z');
});

test('a paused Google says why and when it is asked again, from its last attempt', async () => {
  const answer = { status: 'engine_unavailable', results: [], retry_after_s: 7200, attempts: [{ provider: 'browser', status: 'engine_cooldown', retry_after_s: 7200 }] };
  const reg = new SearchRegistry({ providers: createProviders({ google: { search: async () => answer } }) });
  const before = Date.now(), g = (await reg.search({ query: 'acme roadster', engines: ['google'] })).engines.google;
  assert.equal(g.state, 'failed'); assert.equal(g.reason, 'engine_cooldown');
  const wait = Date.parse(g.retry_at) - before; assert.ok(wait >= 7200000 && wait < 7260000, g.retry_at);
  // a search Google has just refused says it too, not only the next one that isn't asked
  const refused = await new SearchRegistry({ providers: createProviders({ google: { search: async () => ({ ...answer, reason: 'captcha_or_consent', retry_after_s: 3600, attempts: [{ provider: 'browser', status: 'engine_blocked', reason: 'captcha_or_consent', retry_after_s: 3600 }] }) } }) }).search({ query: 'acme roadster', engines: ['google'] });
  assert.equal(refused.engines.google.reason, 'captcha_or_consent'); assert.ok(Date.parse(refused.engines.google.retry_at) >= before + 3600000);
  // the time belongs to the attempt that gave the reason; a good answer has neither
  const run = async a => (await new SearchRegistry({ providers: createProviders({ google: { search: async () => a } }) }).search({ query: 'acme roadster', engines: ['google'] })).engines.google;
  const other = await run({ ...answer, attempts: [...answer.attempts, { provider: 'serper', status: 'transport_error' }] });
  assert.equal(other.reason, 'transport_error'); assert.equal(other.retry_at, undefined);
  const good = await run({ status: 'ok', provider: 'serper', results: [{ url: 'https://a.com/acme-roadster', title: 'Acme roadster' }], attempts: [...answer.attempts, { provider: 'serper', status: 'ok', retry_after_s: 5 }] });
  assert.equal(good.reason, undefined); assert.equal(good.retry_at, undefined);
});
