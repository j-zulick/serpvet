// Free Kagi-style refinements (lenses, domain rules, rewrites, listicles, small web, archive links), Marginalia,
// and keyword-list import. Synthetic data only.
import test from 'node:test'; import assert from 'node:assert/strict';
import { z } from 'zod';
import { refine, lensQuery, isListicle, smallWebHosts, marginaliaProvider } from '../src/search/refine.mjs';
import { parseKeywords } from '../src/serp/keywords.mjs';
import { SearchRegistry } from '../src/search/registry.mjs';
import { SerpStore } from '../src/search/store.mjs';
import { simpleSchemas, createSimpleTools } from '../src/simple-tools.mjs';

const rec = (url, title, i) => ({ url, url_key: url, title, snippet: 's', ranks: { google: i + 1 }, engines_agreeing: 1, fused_rank: i + 1, segments: ['organic'] });
const LIST = [rec('https://m.wiki.example/kettle', 'Kettle', 0), rec('https://spam.example/x', '10 Best Kettles for 2026', 1), rec('https://brightkettle.example/pro', 'Brightkettle Pro', 2),
  rec('https://steamco.example/k', 'Steamco kettles', 3), rec('https://blog.smallsite.example/post', 'Why I descale weekly', 4), rec('https://docs.example/manual.pdf', 'Kettle manual', 5)];

test('listicles are recognised by title', () => {
  for (const t of ['Top 10 kettles', '15 Best Gooseneck Kettles', '7 ways to descale', 'Best kettles for 2026']) assert.ok(isListicle(t), t);
  for (const t of ['Brightkettle Pro review', 'How a kettle works', 'Kettle 2000 manual']) assert.ok(!isListicle(t), t);
});

test('rules: rewrite, block, pin, raise and lower; listicles grouped; small web and archive tagged', () => {
  const out = refine(LIST, { rules: { rewrite: [{ from_host: 'm.wiki.example', to_host: 'wiki.example' }], block: ['spam.example'], pin: ['brightkettle.example'], lower: ['steamco.example'] },
    listicles: 'group', smallWeb: new Set(['smallsite.example']), archive: true });
  assert.deepEqual(out.results.map(r => r.url), ['https://brightkettle.example/pro', 'https://wiki.example/kettle', 'https://blog.smallsite.example/post', 'https://docs.example/manual.pdf', 'https://steamco.example/k']);
  assert.deepEqual(out.results.map(r => r.fused_rank), [1, 2, 3, 4, 5]);
  assert.equal(out.results[0].rule, 'pinned'); assert.equal(out.results[4].rule, 'lowered');
  assert.equal(out.results[1].rewritten_from, 'https://m.wiki.example/kettle');
  assert.ok(out.results[2].segments.includes('small_web'));
  assert.equal(out.results[0].archive_url, 'https://web.archive.org/web/2/https://brightkettle.example/pro');
  assert.deepEqual(out.removed, { lens: 0, blocked: 1, listicles: 0 }, 'the listicle was blocked first');
  const g = refine(LIST, { listicles: 'group' });
  assert.deepEqual(g.listicles.map(r => r.url), ['https://spam.example/x']); assert.equal(g.removed.listicles, 1);
  assert.equal(refine(LIST, { listicles: 'hide' }).listicles.length, 0);
});

test('lens: query operators for engines, and every result checked afterwards', () => {
  const lens = { sites_out: ['spam.example'], keywords_out: ['descale'], filetype: 'pdf' };
  assert.equal(lensQuery('kettle', lens), 'kettle -site:spam.example -"descale" filetype:pdf');
  assert.equal(lensQuery('kettle', { sites_in: ['a.example', 'b.example'] }), 'kettle (site:a.example OR site:b.example)');
  const out = refine(LIST, { lens });
  assert.deepEqual(out.results.map(r => r.url), ['https://docs.example/manual.pdf']); assert.equal(out.removed.lens, 5);
});

test('small web list: feed or site URLs, one per line', () => {
  assert.deepEqual([...smallWebHosts('# list\nhttps://blog.one.example/feed.xml\nhttp://www.two.example/rss\nthree.example\n')], ['blog.one.example', 'two.example', 'three.example']);
});

test('Marginalia provider: path-encoded key and query, results mapped, 503 is rate_limited', async () => {
  const seen = [];
  const ok = marginaliaProvider({ fetchImpl: async url => { seen.push(url); return new Response(JSON.stringify({ license: 'CC-BY-NC-SA 4.0', results: [{ url: 'https://small.example/a', title: 'A', description: 'd' }, { url: 'javascript:x' }] }), { status: 200 }); } });
  const r = await ok.run({ query: 'gooseneck kettle', num: 5 });
  assert.equal(seen[0], 'https://api.marginalia.nu/public/search/gooseneck%20kettle?count=10');
  assert.deepEqual(r.items, [{ url: 'https://small.example/a', title: 'A', snippet: 'd', engine: 'marginalia', rank: 1 }]);
  const busy = marginaliaProvider({ fetchImpl: async () => new Response('', { status: 503 }) });
  assert.equal((await busy.run({ query: 'q' })).status, 'rate_limited');
});

test('search tool: saved lens and default rules apply through the registry', async () => {
  const store = new SerpStore({ file: ':memory:' });
  const asked = [];
  const reg = new SearchRegistry({ providers: [{ name: 'google', kind: 'free', run: async req => { asked.push(req.query); return { status: 'ok', items: LIST.map((r, i) => ({ url: r.url, title: r.title, engine: 'google', rank: i + 1 })) }; } }] });
  const tools = createSimpleTools({ call: async () => ({}), registry: reg, store: () => store });
  const S = simpleSchemas(z);
  const a = await tools.handle('c1', 'search', S.search.parse({ query: 'kettle', engines: ['google'], lens: { sites_out: ['spam.example'] }, save_lens: 'no-spam', rules: { lower: ['wiki.example', 'm.wiki.example'] }, save_rules: true }));
  assert.equal(asked[0], 'kettle -site:spam.example');
  assert.ok(!a.results.some(r => r.url.includes('spam.example'))); assert.equal(a.results.at(-1).url, 'https://m.wiki.example/kettle');
  const b = await tools.handle('c1', 'search', S.search.parse({ query: 'kettle', lens: 'no-spam', listicles: 'group', archive: true }));
  assert.equal(b.status, 'ok'); assert.equal(b.results.at(-1).url, 'https://m.wiki.example/kettle', 'saved default rules apply');
  assert.ok(b.results[0].archive_url);
  assert.equal((await tools.handle('c2', 'search', S.search.parse({ query: 'kettle', lens: 'no-spam' }))).status, 'lens_not_found', 'lenses are per client');
});

test('keyword import: Ahrefs and Semrush exports, plain lists, missing metrics stay null, queries deduplicated by volume', async () => {
  const ahrefs = '﻿Keyword,Volume,KD,CPC,Parent Topic,Traffic potential\n"gooseneck kettle",12000,34,0.9,gooseneck kettle,15000\nGooseneck  Kettle,,,,,\nbest kettle 2026,800,-,1.2,electric kettle,2100\n';
  const a = parseKeywords(ahrefs);
  assert.equal(a.format, 'csv'); assert.equal(a.provider, 'ahrefs'); assert.equal(a.rows.length, 3);
  assert.deepEqual(a.rows[0], { raw: 'gooseneck kettle', normalized: 'gooseneck kettle', volume: 12000, difficulty: 34, cpc: 0.9, parent_topic: 'gooseneck kettle', traffic_potential: 15000, intent: null });
  assert.equal(a.rows[1].volume, null); assert.equal(a.rows[2].difficulty, null);
  assert.deepEqual(a.queries, ['gooseneck kettle', 'best kettle 2026']);
  const semrush = 'Keyword\tIntent\tVolume\tKeyword Difficulty\tCPC (USD)\nkettle descaling\tinformational\t2,400\t28\t0.35\n';
  const s = parseKeywords(semrush);
  assert.equal(s.format, 'tsv'); assert.equal(s.provider, 'semrush'); assert.deepEqual([s.rows[0].volume, s.rows[0].difficulty, s.rows[0].intent], [2400, 28, 'informational']);
  const p = parseKeywords('# my list\nquiet kettle\nquiet kettle\nkettle for office\n');
  assert.equal(p.format, 'text'); assert.deepEqual(p.queries, ['quiet kettle', 'kettle for office']); assert.equal(p.rows.length, 2); assert.equal(p.duplicates_dropped, 1);
  const store = new SerpStore({ file: ':memory:' });
  const tools = createSimpleTools({ call: async () => ({}), store: () => store });
  const r = await tools.handle('c1', 'track', simpleSchemas(z).track.parse({ action: 'keywords', content: ahrefs, list: 'kettles' }));
  assert.equal(r.status, 'ok'); assert.deepEqual(r.set_queries, [{ query: 'gooseneck kettle' }, { query: 'best kettle 2026' }]);
  assert.equal(store.keywords('c1', 'kettles').rows.length, 3); assert.equal(store.keywords('c2', 'kettles'), null);
});

test('Bing AI Performance export: grounding queries become tracked-set queries, ordered by citations (synthetic)', async () => {
  const bing = 'Page,Grounding query,Citations,Intent\nhttps://dealer.example/a,best crm for small teams,40,Commercial\nhttps://dealer.example/b,crm pricing compare,10,Commercial\nhttps://dealer.example/c,Best CRM for small teams,5,Commercial\n';
  const k = parseKeywords(bing);
  assert.equal(k.provider, 'bing_ai_performance'); assert.equal(k.rows.length, 3);
  assert.deepEqual(k.queries, ['best crm for small teams', 'crm pricing compare']);
  assert.equal(k.rows[0].citations, 40); assert.equal(k.rows[0].intent, 'Commercial');
  const store = new SerpStore({ file: ':memory:' });
  const tools = createSimpleTools({ call: async () => ({}), store: () => store });
  const r = await tools.handle('c1', 'track', simpleSchemas(z).track.parse({ action: 'keywords', content: bing, list: 'bing-grounding' }));
  assert.equal(r.status, 'ok'); assert.equal(r.provider, 'bing_ai_performance'); assert.equal(r.set_queries[0].query, 'best crm for small teams');
});

test('keywords: a table with no keyword column is refused, not read as keywords; plain lists with commas still import', async () => {
  const { parseKeywords } = await import('../src/serp/keywords.mjs');
  const pages = parseKeywords('Page,Clicks,Impressions\nhttps://example.com/a,10,100\nhttps://example.com/b,5,80\n');
  assert.equal(pages.format, 'unrecognized_table'); assert.deepEqual(pages.rows, []); assert.deepEqual(pages.header, ['Page', 'Clicks', 'Impressions']);
  const plain = parseKeywords('red shoes, size 10\nblue shoes, size 9\n');
  assert.equal(plain.format, 'text'); assert.deepEqual(plain.queries, ['red shoes', 'blue shoes']);
  const gsc = parseKeywords('Top queries,Clicks,Impressions,CTR,Position\nsynthetic widget,4,40,10%,3.1\n');
  assert.equal(gsc.format, 'csv'); assert.deepEqual(gsc.queries, ['synthetic widget']);
});

test('keywords: exact repeats are dropped and counted; same keyword with other metrics is kept', async () => {
  const { parseKeywords } = await import('../src/serp/keywords.mjs');
  const k = parseKeywords('Keyword,Volume\nWidget Guide,100\nwidget  guide,100\nwidget guide,90\nother,5\n');
  assert.equal(k.rows.length, 3); assert.equal(k.duplicates_dropped, 1); assert.deepEqual(k.queries, ['Widget Guide', 'other']);
  const t = parseKeywords('alpha\nalpha\nbeta\n');
  assert.equal(t.rows.length, 2); assert.equal(t.duplicates_dropped, 1);
});
