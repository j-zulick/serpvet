import test from 'node:test'; import assert from 'node:assert/strict';
import { dropMisreadEngines } from '../src/search/yacy.mjs';
import { createProviders } from '../src/search/providers.mjs';

// Synthetic rows: an engine that answered only the word "best" of the query.
const Q = 'best hiking boots for narrow feet';
const row = (engines, title, url, content = 'A page about something else.') => ({ engines, title, url, content });
const misread = (engine, n = 4) => Array.from({ length: n }, (_, i) => row([engine], ['Best Shop Official Store', 'BEST definition and meaning', 'Best series to watch', 'Best synonyms'][i % 4], `https://unrelated-${i}.example/best`));
const good = engine => row([engine], 'Hiking boots for narrow feet, tested', 'https://boots.example/narrow');

test('an engine whose rows all miss the query is dropped; the others keep every row', () => {
  const r = dropMisreadEngines([...misread('bing'), good('brave')], Q);
  assert.deepEqual([r.items.map(x => x.url), r.dropped, r.engines], [['https://boots.example/narrow'], 4, ['bing']]);
});

test('one fitting row keeps all of an engine\'s rows, and so do fewer than three rows', () => {
  assert.equal(dropMisreadEngines([...misread('bing'), good('bing')], Q).dropped, 0);
  assert.equal(dropMisreadEngines(misread('bing', 2), Q).dropped, 0);
});

test('a row found by several engines goes only when all of them misread the query', () => {
  const shared = row(['bing', 'brave'], 'Best Shop Official Store', 'https://shared.example/');
  assert.ok(dropMisreadEngines([...misread('bing'), shared, good('brave')], Q).items.includes(shared));
  assert.equal(dropMisreadEngines([...misread('bing'), ...misread('yahoo'), row(['bing', 'yahoo'], 'Best Shop', 'https://shared.example/')], Q).items.length, 0);
});

test('not judged: one-word queries, queries of only common words, and languages written without spaces', () => {
  for (const q of ['best', 'the best of the best', 'boots', '東京 おすすめ ラーメン 屋', '最好的 登山靴 推荐']) assert.equal(dropMisreadEngines(misread('bing'), q).dropped, 0, q);
});

test('other languages and word forms still count as fitting', () => {
  assert.equal(dropMisreadEngines([row(['bing'], 'Wanderschuhe für schmale Füße im Test', 'https://a.example/1'), ...misread('bing', 3)], 'beste Wanderschuhe für schmale Füße').dropped, 0);
  assert.equal(dropMisreadEngines([row(['bing'], 'Our favourite boot for hikes', 'https://a.example/2', 'Fits a narrower foot.'), ...misread('bing', 3)], 'hiking boots narrow').dropped, 0);
});

test('providers: the drop is reported, and an answer left empty is no_results, not ok', async () => {
  const run = async (name, results, attempts = []) => {
    const searchService = { engines: ['bing'], search: async () => ({ status: 'ok', results, attempts }) };
    return createProviders({ searchService }).find(p => p.name === name).run({ query: Q }, {});
  };
  for (const name of ['searxng', 'bing']) {
    const all = await run(name, misread('bing'));
    assert.deepEqual([all.status, all.items, all.reason], ['no_results', [], 'off_topic_dropped:4'], name);
    const fine = await run(name, [good('bing')]);
    assert.deepEqual([fine.status, fine.items.length, 'reason' in fine], ['ok', 1, false], name);
  }
  const some = await run('searxng', [...misread('bing'), good('brave')]);
  assert.deepEqual([some.status, some.items.length, some.reason], ['ok', 1, 'off_topic_dropped:4']);
});
