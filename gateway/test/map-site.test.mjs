// map_site (Firecrawl /v2/map).
import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { FirecrawlReader, firecrawlPolicy } from '../src/firecrawl-reader.mjs';
import { createPlatform, toolSchemas } from '../src/platform.mjs';

const policy = firecrawlPolicy({ RESEARCH_FIRECRAWL_ENABLED: 'true', RESEARCH_FIRECRAWL_URL: 'http://127.0.0.1:3002', RESEARCH_FIRECRAWL_API_KEY: 'k' });

test('map keeps same-host http(s) links, dedupes, strips fragments, honours limit', async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = { url, body: JSON.parse(init.body), auth: init.headers.authorization }; return new Response(JSON.stringify({ success: true, links: [
    'https://docs.example.com/a', { url: 'https://docs.example.com/b#top', title: 'B', description: 'About B' }, 'https://docs.example.com/b', 'https://evil.example/x',
    'javascript:alert(1)', 'https://user:pw@docs.example.com/c', 'not a url', 'https://docs.example.com/d', 'https://docs.example.com/e'] }), { status: 200 }); };
  const r = await new FirecrawlReader({ policy, fetchImpl }).map('https://docs.example.com/', { limit: 3, search: 'install' });
  assert.equal(sent.url, 'http://127.0.0.1:3002/v2/map'); assert.equal(sent.auth, 'Bearer k');
  assert.deepEqual(sent.body, { url: 'https://docs.example.com/', limit: 3, includeSubdomains: false, search: 'install' });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.links, [{ url: 'https://docs.example.com/a' }, { url: 'https://docs.example.com/b', title: 'B', description: 'About B' }, { url: 'https://docs.example.com/d' }]);
  assert.equal(r.dropped_off_site, 4);
});

test('map reads the v2 answer shape: every link a { url } object (as live Firecrawl v2 returns)', async () => {
  const body = { success: true, id: 'x', links: [{ url: 'https://quotes.example/' }, { url: 'https://quotes.example/login' }, { url: 'https://quotes.example/login#f' }, { url: 'https://other.example/' }, {}] };
  const r = await new FirecrawlReader({ policy, fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }) }).map('https://quotes.example/', { limit: 10 });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.links, [{ url: 'https://quotes.example/' }, { url: 'https://quotes.example/login' }]);
  assert.equal(r.dropped_off_site, 2);
});

test('map failures are structured and count towards cooldown', async () => {
  const rd = new FirecrawlReader({ policy, fetchImpl: async () => new Response('x', { status: 500 }) });
  for (let i = 0; i < 3; i++) assert.equal((await rd.map('https://a.example/')).outcome, 'http_500');
  assert.equal((await rd.map('https://a.example/')).outcome, 'cooldown');
  const unauth = new FirecrawlReader({ policy, fetchImpl: async () => new Response('x', { status: 401 }) });
  assert.equal((await unauth.map('https://a.example/')).outcome, 'unauthorized');
  const empty = new FirecrawlReader({ policy, fetchImpl: async () => new Response(JSON.stringify({ success: false }), { status: 200 }) });
  assert.equal((await empty.map('https://a.example/')).outcome, 'empty');
});

test('platform: schema, disabled without Firecrawl, private targets refused', async () => {
  assert.equal(toolSchemas.map_site.parse({ url: 'https://a.example/' }).limit, 100);
  assert.throws(() => toolSchemas.map_site.parse({ url: 'https://a.example/', limit: 501 }));
  const base = { RESEARCH_CAMOUFOX_ENABLED: 'false', RESEARCH_PLANNER_ENABLED: 'false', RESEARCH_GOOGLE_DIRECT_ENABLED: 'false', RESEARCH_BYPARR_ENABLED: 'false', RESEARCH_JOBS_ENABLED: 'false', RESEARCH_STATE_DIR: mkdtempSync('/tmp/map-') };
  const fakeSearch = { search: async () => ({ status: 'ok', results: [] }), status: () => ({}), close() {} };
  const off = createPlatform({ ...base, RESEARCH_FIRECRAWL_ENABLED: 'false' }, { searchService: fakeSearch });
  assert.deepEqual(await off.call('c1', 'map_site', { url: 'https://a.example/' }), { status: 'firecrawl_disabled', error: true });
  off.close();
  const on = createPlatform({ ...base, RESEARCH_FIRECRAWL_ENABLED: 'true', RESEARCH_FIRECRAWL_URL: 'http://127.0.0.1:1', RESEARCH_FIRECRAWL_API_KEY: 'k' }, { searchService: fakeSearch });
  assert.deepEqual(await on.call('c1', 'map_site', { url: 'http://169.254.169.254/latest/' }), { status: 'blocked_url', error: true });
  on.close();
});
