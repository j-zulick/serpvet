import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as search from '../src/search.mjs';
import { createProviders } from '../src/search/providers.mjs';

// Synthetic engines behind the real SearchService: bing answers only the word "best", yahoo answers the query.
const Q = ['best hiking boots for narrow feet', 'best hiking boots for wide feet', 'best hiking boots for flat feet', 'best hiking boots for long feet'];
const wrong = Array.from({ length: 10 }, (_, i) => ({ url: `https://unrelated-${i}.example/best`, title: 'BEST definition and meaning', content: 'A page about something else.', engines: ['bing'] }));
const right = Array.from({ length: 7 }, (_, i) => ({ url: `https://boots-${i}.example/`, title: 'Hiking boots, tested on many feet', content: 'Which pair fits.', engines: ['yahoo'] }));
const fails = why => name => ({ results: [], unresponsive_engines: [[name, why]] });
function setup(t, answers, { engines = ['brave', 'bing', 'yahoo'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'another-engine-')), asked = []; let now = 1e6;
  const all = { brave: fails('too many requests'), bing: () => ({ results: wrong }), yahoo: () => ({ results: right }), ...answers };
  const service = new search.SearchService({ url: 'https://searxng.test', stateDir: dir, intervalMs: 0, now: () => now, routingEnabled: true, engines,
    fetcher: async url => {
      const u = new URL(url), name = u.searchParams.get('engines');
      if (u.pathname === '/config') return Response.json({ version: 't', engines: engines.map(n => ({ name: n, enabled: true, categories: ['general'], time_range_support: true })) });
      asked.push(name); return Response.json(all[name](name));
    } });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const provider = name => createProviders({ searchService: service }).find(p => p.name === name);
  return { service, asked, set: a => Object.assign(all, a), advance: ms => { now += ms; }, run: (query, name = 'searxng') => provider(name).run({ query }, { clientID: 'c' }), until: n => service.status().engines.find(e => e.name === n)?.until };
}
const enginesOf = r => [...new Set(r.items.flatMap(x => x.engines))];

test('one unreadable answer from an engine does not empty the searches after it', async t => {
  const s = setup(t, { yahoo: fails('parsing error') });
  const first = await s.run(Q[0]);
  assert.deepEqual([first.status, first.items.length], ['answered_another_query', 0], 'nothing else to show: yahoo failed twice');
  s.set({ yahoo: () => ({ results: right }) }); s.advance(11_000);   // yahoo is still paused for the rest of the minute
  const next = await s.run(Q[1]);
  assert.deepEqual([next.items.length, enginesOf(next), next.reason], [7, ['yahoo'], 'off_topic_dropped:10']);
  assert.equal(s.until('yahoo'), 0, 'it answered, so the pause is over');
});

test('repeating a search while the misread answer is still saved asks only the engine that can help', async t => {
  const s = setup(t, { yahoo: fails('parsing error') });
  assert.equal((await s.run(Q[0])).items.length, 0);
  s.set({ yahoo: () => ({ results: right }) }); s.advance(11_000); s.asked.length = 0;
  assert.deepEqual(enginesOf(await s.run(Q[0])), ['yahoo']); assert.deepEqual(s.asked, ['yahoo']);
});

test('an engine that refused this server is left alone', async t => {
  const s = setup(t, { yahoo: fails('Suspended: too many requests') });
  await s.run(Q[0]); const n = s.asked.filter(x => x === 'yahoo').length;
  s.advance(11_000); await s.run(Q[1]);
  assert.equal(s.asked.filter(x => x === 'yahoo').length, n);
  assert.equal(s.asked.filter(x => x === 'brave').length, 1);
});

test('a failed retry does not lengthen the pause, and retries are at least ten seconds apart', async t => {
  const s = setup(t, { yahoo: fails('parsing error') });
  await s.run(Q[0]); const until = s.until('yahoo'), count = () => s.asked.filter(x => x === 'yahoo').length;
  assert.equal(count(), 2);
  s.advance(5_000); await s.run(Q[1]); assert.equal(count(), 2, 'too soon');
  s.advance(6_000); await s.run(Q[2]); assert.equal(count(), 3);
  assert.equal(s.until('yahoo'), until);
  s.set({ yahoo: fails('access denied') }); s.advance(11_000); await s.run(Q[3]);
  assert.equal(count(), 4); assert.ok(s.until('yahoo') > until, 'a refusal starts a real pause');
});

test('an engine the router had not asked is asked, and the Google engine never is', async t => {
  // "best" and "boots" are enough for the router to stop at two engines, but not for a result to fit.
  const shops = e => () => ({ results: wrong.map(x => ({ ...x, title: 'Best boots shop, official store', engines: [e] })) });
  const s = setup(t, { brave: shops('brave'), bing: shops('bing'), 'google cse': () => ({ results: right.map(x => ({ ...x, engines: ['google cse'] })) }) }, { engines: ['brave', 'bing', 'google cse', 'yahoo'] });
  const r = await s.run(Q[0]);
  assert.deepEqual(s.asked, ['brave', 'bing', 'yahoo']);
  assert.deepEqual(enginesOf(r), ['yahoo']);
});

test('no extra request when enough results fit, when nothing was dropped, or when one engine was named', async t => {
  const good = setup(t, { bing: () => ({ results: right.map(x => ({ ...x, engines: ['bing'] })) }), yahoo: fails('parsing error') });
  await good.run(Q[0]); assert.equal(good.asked.filter(x => x === 'yahoo').length, 1);
  const none = setup(t, { bing: () => ({ results: [] }), yahoo: () => ({ results: [] }) });
  await none.run(Q[0]); assert.equal(none.asked.filter(x => x === 'yahoo').length, 1);
  const named = setup(t, {});
  assert.equal((await named.run(Q[0], 'bing')).status, 'answered_another_query'); assert.deepEqual(named.asked, ['bing']);
});

test('a normal search still waits out every pause', async t => {
  const s = setup(t, { yahoo: fails('parsing error') });
  await s.service.search({ query: Q[0], engines: ['yahoo'] }, 'c'); s.advance(11_000);
  assert.equal((await s.service.search({ query: Q[1], engines: ['yahoo'] }, 'c')).attempts[0].status, 'cooldown');
});

test('refusals and brief failures are told apart', () => {
  for (const x of ['too many requests', 'Suspended: too many requests', 'CAPTCHA', 'Suspended: CAPTCHA', 'access denied', 'upstream_http_429', 'Suspended']) assert.equal(search.engineRefused(x), true, x);
  for (const x of ['parsing error', 'timeout', 'Suspended: timeout', 'HTTP connection error', 'unexpected crash', 'upstream_http_502']) assert.equal(search.engineRefused(x), false, x);
});
