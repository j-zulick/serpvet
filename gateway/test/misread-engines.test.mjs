import test from 'node:test'; import assert from 'node:assert/strict';
import { dropMisreadEngines } from '../src/search/misread.mjs';
import { createProviders } from '../src/search/providers.mjs';
import { z } from 'zod';
import { lensQuery } from '../src/search/refine.mjs';
import { SearchRegistry } from '../src/search/registry.mjs';
import { SerpStore } from '../src/search/store.mjs';
import { createSimpleTools, simpleSchemas } from '../src/simple-tools.mjs';

// Synthetic rows: an engine that answered only the word "best" of the query.
const Q = 'best hiking boots for narrow feet';
const row = (engines, title, url, content = 'A page about something else.') => ({ engines, title, url, content });
const misread = (engine, n = 4) => Array.from({ length: n }, (_, i) => row([engine], ['Best Shop Official Store', 'BEST definition and meaning', 'Best series to watch', 'Best synonyms'][i % 4], `https://unrelated-${i}.example/best`));
const good = engine => row([engine], 'Hiking boots for narrow feet, tested', 'https://boots.example/narrow');

test('an engine whose rows all miss the query is dropped; the others keep every row', () => {
  const r = dropMisreadEngines([...misread('bing'), good('brave')], Q);
  assert.deepEqual([r.items.map(x => x.url), r.dropped, r.engines], [['https://boots.example/narrow'], 4, ['bing']]);
});

test('one fitting row does not keep the rows around it; fewer than three rows are not judged', () => {
  const r = dropMisreadEngines([...misread('bing', 5), good('bing')], Q);
  assert.deepEqual([r.items.map(x => x.url), r.dropped, r.engines], [['https://boots.example/narrow'], 5, ['bing']]);
  assert.equal(dropMisreadEngines(misread('bing', 2), Q).dropped, 0);
});

test('a row found by several engines goes only when all of them misread the query', () => {
  const shared = row(['bing', 'brave'], 'Best Shop Official Store', 'https://shared.example/');
  assert.ok(dropMisreadEngines([...misread('bing'), shared, good('brave')], Q).items.includes(shared));
  assert.equal(dropMisreadEngines([...misread('bing'), ...misread('yahoo'), row(['bing', 'yahoo'], 'Best Shop', 'https://shared.example/')], Q).items.length, 0);
});

test('fewer than three rows are judged only against engines that did answer the query', () => {
  const others = [good('yahoo'), good('yahoo'), good('yahoo')];
  assert.deepEqual(dropMisreadEngines([...misread('bing', 2), ...others], Q).items.map(x => x.engines[0]), ['yahoo', 'yahoo', 'yahoo']);
  assert.equal(dropMisreadEngines([...misread('bing', 2), good('yahoo')], Q).dropped, 0);
  assert.equal(dropMisreadEngines([...misread('bing', 1), good('bing'), ...others], Q).dropped, 0);
  assert.equal(dropMisreadEngines(misread('bing', 1), Q, 'bing', { minRows: 1 }).items.length, 0);
});

test('an engine whose rows mostly fit keeps the ones that say it in other words', () => {
  const q = 'symptoms of low iron', fit = i => row(['bing'], 'Iron deficiency symptoms', `https://health-${i}.example/`), other = i => row(['bing'], 'Seven signs of iron deficiency', `https://signs-${i}.example/`);
  assert.equal(dropMisreadEngines([fit(1), fit(2), other(1)], q).dropped, 0);
  assert.equal(dropMisreadEngines([fit(1), fit(2), other(1), other(2)], q).dropped, 0, 'half is not most');
  assert.equal(dropMisreadEngines([fit(1), other(1), other(2)], q).dropped, 2);
});

test('rows are judged one by one: shared rows, rows with no text and the other engines', () => {
  const bare = row(['bing'], 'PEP', 'https://short.example/', null), shared = row(['bing', 'brave'], 'Best Shop Official Store', 'https://shared.example/');
  const some = dropMisreadEngines([...misread('bing', 5), good('bing'), bare, shared, good('brave')], Q);
  assert.ok(some.items.includes(bare), 'too little text to judge');
  assert.ok(some.items.includes(shared), 'brave found it too and did not misread the query');
  assert.equal(some.dropped, 5);
  const both = dropMisreadEngines([...misread('bing', 5), good('bing'), ...misread('yahoo'), row(['bing', 'yahoo'], 'Best Shop', 'https://shared.example/')], Q);
  assert.deepEqual([both.items.map(x => x.url), both.engines], [['https://boots.example/narrow'], ['bing', 'yahoo']]);
});

test('not judged: one-word queries, queries of only common words, and languages written without spaces', () => {
  for (const q of ['best', 'the best of the best', 'boots', '東京 おすすめ ラーメン 屋', '最好的 登山靴 推荐']) assert.equal(dropMisreadEngines(misread('bing'), q).dropped, 0, q);
});

test('other languages and word forms still count as fitting', () => {
  assert.equal(dropMisreadEngines([row(['bing'], 'Wanderschuhe für schmale Füße im Test', 'https://a.example/1'), ...misread('bing', 3)], 'beste Wanderschuhe für schmale Füße').items[0].url, 'https://a.example/1');
  assert.equal(dropMisreadEngines([row(['bing'], 'Our favourite boot for hikes', 'https://a.example/2', 'Fits a narrower foot.'), ...misread('bing', 3)], 'hiking boots narrow').items[0].url, 'https://a.example/2');
});

test('providers: the drop is reported, and an engine left with nothing counts as failed, not as an empty answer', async () => {
  const run = async (name, results, attempts = []) => {
    const searchService = { engines: ['bing'], search: async () => ({ status: 'ok', results, attempts }) };
    return createProviders({ searchService }).find(p => p.name === name).run({ query: Q }, {});
  };
  for (const name of ['searxng', 'bing']) {
    const all = await run(name, misread('bing'));
    assert.deepEqual([all.status, all.items, all.reason], ['answered_another_query', [], 'off_topic_dropped:4'], name);
    const fine = await run(name, [good('bing')]);
    assert.deepEqual([fine.status, fine.items.length, 'reason' in fine], ['ok', 1, false], name);
  }
  const some = await run('searxng', [...misread('bing'), good('brave')]);
  assert.deepEqual([some.status, some.items.length, some.reason], ['ok', 1, 'off_topic_dropped:4']);
});

test('excluded words are not required: typed, quoted, or from a lens', () => {
  const rows = [1, 2, 3].map(i => row(['bing'], 'Mechanical keyboard review', `https://keys.example/${i}`));
  for (const q of ['mechanical keyboard -video -youtube -beginner -cheap', 'mechanical keyboard -"gift guide" -"coupon code"',
    lensQuery('mechanical keyboard', { keywords_out: ['best buy', 'amazon deals', 'coupon code', 'gift guide'] })]) assert.equal(dropMisreadEngines(rows, q).dropped, 0, q);
});

test('long queries need two words, not half; accents, split model numbers and rows with no text do not cause a drop', () => {
  const three = (title, content = 'x') => [1, 2, 3].map(i => row(['bing'], title, `https://ok.example/${i}`, content));
  assert.equal(dropMisreadEngines(three('Groundhog Day (1993) movie', 'A man relives one day.'), 'movie where guy wakes up same day over and over again funny').dropped, 0);
  assert.equal(dropMisreadEngines(three('Résultats des élections'), 'resultats elections presidentielles').dropped, 0);
  assert.equal(dropMisreadEngines(three('GeForce RTX 5090 or Radeon RX 9900'), 'rtx5090 vs rx9900').dropped, 0);
  assert.equal(dropMisreadEngines(three('PEP', null), 'python free threading status').dropped, 0);
  // Misspelled queries: the engine corrected the spelling and answered well.
  for (const [q, title] of [['wether forcast pittsburg', '10-Day Weather Forecast for Pittsburgh'], ['restarant nere me', 'The 10 best restaurants in town'], ['acomodate vs accomodate speling', 'Accommodate: definition and spelling']])
    assert.equal(dropMisreadEngines(three(title), q).dropped, 0, q);
  assert.equal(dropMisreadEngines([...misread('bing'), row(['bing'], 'Best TV programmes', 'https://tv.example/')], 'best budget mechanical keyboard for programming').items.length, 0, 'one shared word is not enough');
});

test('serp history: an empty capture is saved when every engine answered, not when one failed', async () => {
  const S = simpleSchemas(z);
  const saved = async results => {
    const store = new SerpStore({ file: ':memory:' });
    const empty = { name: 'other', kind: 'free', run: async () => ({ status: 'no_results', items: [] }) };
    const searchService = { engines: [], search: async () => ({ status: 'ok', results }) };
    const registry = new SearchRegistry({ providers: [...createProviders({ searchService }), empty] });
    const tools = createSimpleTools({ call: async () => ({}), registry, store: () => store });
    const r = await tools.handle('c1', 'serp', S.serp.parse({ action: 'capture', query: Q, engines: ['searxng', 'other'] }), undefined);
    return [store.status().searches, r.status];
  };
  assert.equal((await saved([]))[0], 1, 'both engines found nothing');
  assert.equal((await saved(misread('bing')))[0], 0, 'one engine misread the query');
  assert.equal((await saved([good('bing')]))[0], 1);
});

test('swapped letters count as one spelling mistake, and very long words are not compared letter by letter', () => {
  const rows = title => [1, 2, 3].map(i => ({ title, url: `https://example.com/${i}`, engine: 'bing' }));
  const dropped = (q, title) => dropMisreadEngines(rows(title), q).dropped;
  assert.equal(dropped('recieve iphnoe updates', 'How to receive a new iPhone'), 0, 'two swaps in words of six and seven letters');
  assert.equal(dropped('recieve iphnoe updates', 'Best stores and dictionary pages'), 3, 'an answer to something else still goes');
  const long = c => c.repeat(20_000), typo = c => c.repeat(9_999) + 'q' + c.repeat(10_000), t0 = Date.now();
  assert.equal(dropped(`${long('x')} ${long('z')}`, `${typo('x')} ${typo('z')} more`), 3);
  assert.ok(Date.now() - t0 < 2000);
});
