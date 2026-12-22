// Public site mode (APP_MODE=public): what a visitor can reach, what reaches the gateway, the limits and the cache.
import test from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp, SECURITY_HEADERS, UserLimits, versionAssets } from '../server.mjs';
import { RateLimiter, ResponseCache, siteSearchArgs, siteView, SITE_ENGINES, siteOrigin, openSearchXml, siteDomain, cacheKey } from '../site.mjs';

const GATEWAY_ANSWER = {
  status: 'ok', query: 'gooseneck kettle', page: 1, fetched_at: '2026-12-02T03:00:00.000Z',
  results: [
    { url: 'https://kettles.example/guide', title: 'Gooseneck kettle guide', snippet: 'How to pour slowly.', ranks: { brave: 1, yacy: 3 }, independent_sources: 2, fused_rank: 1, capture: { device: 'desktop', session: 'signed_out' }, score: 0.03, url_key: 'x', segments: ['organic'] },
    { url: 'javascript:alert(1)', title: 'bad', ranks: { brave: 2 }, fused_rank: 2, capture: { device: 'desktop' } },
  ],
  engines: { searxng: { status: 'ok', state: 'results', results: 1, route: 'internal' }, yacy: { status: 'ok', state: 'results', results: 1 } },
  left_out: {}, request: { engines: SITE_ENGINES },
};
function fakeGateway(answer = GATEWAY_ANSWER) {
  const calls = [];
  return { calls, async call(tool, args) { calls.push({ tool, args }); return tool === 'search' ? structuredClone(answer) : { status: 'ok' }; } };
}
async function serve(t, { gateway = fakeGateway(), perMinute = 30, daily = 200, cacheMs = 600000 } = {}) {
  const limits = new UserLimits({ publicMode: true, searches: daily, jobs: 0 });
  const srv = createApp({ gateway, limits, site: { rate: new RateLimiter({ perMinute }), cache: new ResponseCache({ ttlMs: cacheMs }) } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const search = (q, extra = {}) => fetch(`${base}/api/search?${new URLSearchParams({ q, ...extra })}`, { headers: { 'x-requested-with': 'serpvet' } });
  return { base, search, gateway };
}

test('pages: home, about, privacy and terms with the strict headers; the signed-in app pages are not served', async t => {
  const { base } = await serve(t);
  for (const p of ['/', '/about', '/privacy', '/terms']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get('content-security-policy'), SECURITY_HEADERS['Content-Security-Policy']);
    const html = await r.text();
    assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(html) && !/\son[a-z]+\s*=/i.test(html), `${p}: no inline script or handler`);
    assert.match(html, /href="privacy"/);
  }
  assert.match(await (await fetch(base + '/')).text(), /role="search"/);
  assert.equal((await fetch(base + '/site.js')).headers.get('content-type'), 'text/javascript; charset=utf-8');
  for (const p of ['/app.js', '/grid', '/grid.js', '/app.css']) assert.equal((await fetch(base + p)).status, 404, p);
  assert.deepEqual(await (await fetch(base + '/healthz')).json(), { status: 'alive', mode: 'public' });
});

test('search: the gateway is asked for the open engines and YaCy only, desktop, never Google or a session', async t => {
  const { search, gateway } = await serve(t);
  const r = await search('  gooseneck   kettle ', { page: '2', mode: 'google', sources: 'both', engines: 'google', session: 'signed_in' });
  assert.equal(r.status, 200);
  assert.deepEqual(gateway.calls, [{ tool: 'search', args: { query: 'gooseneck kettle', engines: ['searxng', 'yacy'], device: 'desktop', language: 'en', safe: 'moderate', page: 2, num: 10 } }]);
  const body = await r.json();
  assert.deepEqual(body.results, [{ rank: 1, title: 'Gooseneck kettle guide', url: 'https://kettles.example/guide', snippet: 'How to pour slowly.', engines: ['brave', 'yacy'], ranks: { brave: 1, yacy: 3 }, device: 'desktop', independent: 2 }]);
  assert.deepEqual(body.engines, { searxng: 'results', yacy: 'results' });
  assert.equal(body.cached, false);
  assert.ok(!JSON.stringify(body).includes('url_key') && !JSON.stringify(body).includes('route'), 'only the visitor view leaves the app');
});

test('search exposes the YaCy off-topic count separately from its state', async t => {
  const yacy = { status: 'no_results', state: 'zero_results', results: 0, reason: 'off_topic_dropped:5' };
  const { search } = await serve(t, { gateway: fakeGateway({ status: 'no_results', results: [], engines: { yacy } }) });
  const body = await (await search('running shoes')).json();
  assert.deepEqual(body.off_topic_dropped, { yacy: 5 });
  assert.equal(body.engines.yacy, 'zero_results');
  assert.ok(!JSON.stringify(body).includes(yacy.reason));
});

test('search omits off-topic counts for invalid reasons or engine names', async t => {
  const engines = {
    yacy: { state: 'zero_results', reason: 'off_topic_dropped:5; drop table' },
    searxng: { state: 'failed', reason: 'auth_failed' },
    other: { state: 'results', reason: 'off_topic_dropped:12345' },
    prefixed: { state: 'results', reason: 'x off_topic_dropped:3' },
    'bad name': { state: 'results', reason: 'off_topic_dropped:2' },
  };
  const { search } = await serve(t, { gateway: fakeGateway({ ...GATEWAY_ANSWER, engines }) });
  const body = await (await search('running shoes')).json();
  assert.deepEqual(body.engines, { yacy: 'zero_results', searxng: 'failed', other: 'results', prefixed: 'results' });
  assert.ok(!Object.hasOwn(body, 'off_topic_dropped'));
  for (const { reason } of Object.values(engines)) assert.ok(!JSON.stringify(body).includes(reason));
  assert.ok(!Object.hasOwn(siteView(GATEWAY_ANSWER), 'off_topic_dropped'));
});

test('nothing else is reachable: jobs, audits, grounded answers, page reads, plans and the grid never reach the gateway', async t => {
  const { base, gateway } = await serve(t);
  const h = { 'content-type': 'application/json', 'x-requested-with': 'serpvet' };
  const tries = [
    ['POST', '/api/jobs', { objective: 'what is the best kettle?' }], ['POST', '/api/grounded', { objective: 'what is a kettle?' }],
    ['POST', '/api/plan', { objective: 'kettles' }], ['POST', '/api/read', { url: 'https://kettles.example/guide' }],
    ['POST', '/api/audit', { query: 'kettle' }], ['GET', '/api/audits?query=kettle'], ['GET', '/api/audits/status'], ['GET', '/api/grid?q=kettle'],
    ['GET', '/api/jobs/rj_' + 'a'.repeat(24) + '/report'],
  ];
  for (const [method, path, body] of tries) {
    const r = await fetch(base + path, { method, headers: h, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(r.status, 404, path); assert.equal((await r.json()).status, 'not_available_on_public_site', path);
  }
  assert.equal(gateway.calls.length, 0);
});

test('limits: about 30 requests a minute per visitor, then 429 with Retry-After; the daily count; CSRF header needed', async t => {
  const { search } = await serve(t, { perMinute: 3, cacheMs: 0 });
  for (let i = 0; i < 3; i++) assert.equal((await search('kettle ' + i)).status, 200);
  const r = await search('kettle 4');
  assert.equal(r.status, 429); assert.ok(Number(r.headers.get('retry-after')) >= 1); assert.equal((await r.json()).status, 'rate_limited');
  const d = await serve(t, { daily: 1, cacheMs: 0 });
  assert.equal((await d.search('kettle a')).status, 200);
  const over = await d.search('kettle b'); assert.equal(over.status, 429); assert.equal((await over.json()).status, 'user_quota_exceeded');
  const csrf = await fetch(`${d.base}/api/search?q=kettle`); assert.equal(csrf.status, 403);
});

test('cache: a repeated search is answered from memory; failures are not cached and not counted', async t => {
  const { search, gateway } = await serve(t);
  assert.equal((await (await search('Gooseneck Kettle')).json()).cached, false);
  assert.equal((await (await search('gooseneck kettle')).json()).cached, true);
  assert.equal(gateway.calls.length, 1);
  const down = await serve(t, { gateway: { calls: [], async call() { this.calls.push(1); return { status: 'gateway_unreachable', error: true, http: 502 }; } }, daily: 1 });
  assert.equal((await down.search('kettle')).status, 502);
  assert.equal((await down.search('kettle')).status, 502, 'refunded: the daily count was not used up');
  assert.equal(down.gateway.calls.length, 2, 'failures are not cached');
});

test('search options on the page (time, language, safe search) match what the API accepts', async t => {
  const { base, gateway } = await serve(t);
  const html = await (await fetch(base + '/')).text();
  const values = id => [...html.match(new RegExp(`<select id="${id}"[\\s\\S]*?</select>`))[0].matchAll(/value="([^"]*)"/g)].map(m => m[1]);
  assert.deepEqual(values('time'), ['', 'day', 'week', 'month', 'year']);
  assert.deepEqual(values('safe'), ['1', '2', '0']);
  for (const lang of values('lang')) assert.equal(siteSearchArgs(new URLSearchParams({ q: 'kettle', lang })).language, lang, lang);
  const js = await (await fetch(base + '/site.js')).text();
  for (const id of ['time', 'lang', 'safe']) assert.match(js, new RegExp(`${id}: \\[`), `site.js knows the ${id} values`);
  for (const bit of ['id="view-list"', 'id="view-engines"', 'data-download="csv"', 'data-download="json"', 'id="byengine"', 'id="copylink"', 'id="linkbox"', 'class="what"', 'href="https://github.com/j-zulick/serpvet"']) assert.ok(html.includes(bit), bit);
  assert.ok(js.includes("'How this was found'") && js.includes('navigator.clipboard.writeText'), 'how-this-was-found panel and copy link');
  assert.ok(js.includes("'https://web.archive.org/web/' + r.url") && js.includes("/^[=+\\-@\\t\\r]/"), 'saved-copy link and formula-safe CSV cells');
  const r = await fetch(`${base}/api/search?${new URLSearchParams({ q: 'gooseneck kettle', time: 'month', lang: 'de', safe: '2' })}`, { headers: { 'x-requested-with': 'serpvet' } });
  assert.equal(r.status, 200);
  assert.deepEqual(gateway.calls.at(-1).args, { query: 'gooseneck kettle', engines: ['searxng', 'yacy'], device: 'desktop', language: 'de', safe: 'strict', page: 1, num: 10, time_range: 'month' });
});

test('robots.txt keeps crawlers off the API; opensearch.xml lets a browser add the site as a search engine', async t => {
  const { base } = await serve(t);
  const robots = await fetch(base + '/robots.txt');
  assert.equal(robots.status, 200); assert.match(await robots.text(), /^Disallow: \/api\/$/m);
  const os = await fetch(base + '/opensearch.xml', { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(os.status, 200); assert.match(os.headers.get('content-type'), /opensearchdescription\+xml/);
  assert.match(await os.text(), /template="https:\/\/127\.0\.0\.1:\d+\/\?q=\{searchTerms\}"/);
  assert.match(await (await fetch(base + '/')).text(), /rel="search" type="application\/opensearchdescription\+xml"/);
  const req = h => ({ headers: h, socket: {} });
  assert.equal(siteOrigin(req({ host: 'serpvet.com', 'x-forwarded-proto': 'https' })), 'https://serpvet.com');
  assert.equal(siteOrigin(req({ host: 'evil.example"><x' })), null, 'a strange Host header is refused');
  assert.equal(siteOrigin(req({ host: 'anything' }), 'https://serpvet.com/path'), 'https://serpvet.com', 'APP_SITE_ORIGIN wins');
  assert.equal(siteOrigin(req({}), 'javascript:alert(1)'), null);
  assert.ok(!openSearchXml('https://a.example/"&').includes('"&'), 'the origin is escaped');
});

test('more from this site: a validated domain narrows the search; each result says how many independent indexes found it', async t => {
  const { search, gateway } = await serve(t);
  const r = await search('gooseneck kettle', { site: 'www.Kettles.Example' });
  assert.equal(r.status, 200);
  assert.equal(gateway.calls.at(-1).args.site, 'kettles.example', 'www. dropped, lower case');
  const body = await r.json();
  assert.equal(body.results[0].independent, 2);
  for (const bad of ['https://kettles.example', 'kettles.example/path', 'localhost', '-x.example', 'a..example', 'kettles.example:8080']) {
    assert.equal((await search('gooseneck kettle', { site: bad })).status, 400, bad);
  }
  assert.equal(gateway.calls.filter(c => c.tool === 'search').length, 1, 'refused sites never reach the gateway');
  assert.notEqual(cacheKey(siteSearchArgs(new URLSearchParams({ q: 'kettle', site: 'a.example' }))), cacheKey(siteSearchArgs(new URLSearchParams({ q: 'kettle' }))), 'the site is part of the cache key');
  assert.equal(siteDomain('docs.python.org'), 'docs.python.org');
  assert.equal(siteView({ status: 'ok', results: [{ url: 'https://a.example/', ranks: { bing: 1, yahoo: 2 }, independent_sources: 1 }] }).results[0].independent, 1);
  assert.equal(siteView({ status: 'ok', results: [{ url: 'https://a.example/', ranks: { bing: 1 }, independent_sources: 9 }] }).results[0].independent, 1, 'never more than the engines that found it');
  assert.equal(siteView({ status: 'ok', results: [{ url: 'https://a.example/', ranks: { bing: 1 } }] }).results[0].independent, null);
});

test('pages ask for site.js and site.css under the app version, so a cached old copy is never used after a release', async t => {
  const { base } = await serve(t);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const home = await (await fetch(base + '/')).text();
  assert.ok(home.includes(`src="site.js?v=${version}"`) && home.includes(`href="site.css?v=${version}"`), 'home page');
  for (const p of ['/about', '/privacy', '/terms']) assert.ok((await (await fetch(base + p)).text()).includes(`href="site.css?v=${version}"`), p);
  const js = await fetch(`${base}/site.js?v=${version}`);
  assert.equal(js.status, 200); assert.match(js.headers.get('content-type'), /javascript/);
  assert.equal(versionAssets('<a href="site.css">x</a> site.js <script src="other.js"></script>', '1.2.3-rc.1'), '<a href="site.css?v=1.2.3-rc.1">x</a> site.js <script src="other.js"></script>', 'only the two asset attributes change');
});

test('pure helpers', () => {
  assert.equal(siteSearchArgs(new URLSearchParams({ q: 'a' })), null);
  assert.equal(siteSearchArgs(new URLSearchParams({ q: 'x'.repeat(301) })), null);
  assert.deepEqual(siteSearchArgs(new URLSearchParams({ q: 'kettle', lang: 'de', safe: '2', time: 'week', page: '99' })), { query: 'kettle', engines: ['searxng', 'yacy'], device: 'desktop', language: 'de', safe: 'strict', page: 10, num: 10, time_range: 'week' });
  assert.deepEqual(siteView({ status: 'open_engines_only', error: true }), { status: 'open_engines_only', error: true });
  assert.equal(siteView({ status: 'ok', results: [], engines: {}, left_out: { yacy: 'unknown_engine' } }).engines.yacy, 'not_asked');
  const rl = new RateLimiter({ perMinute: 1, now: () => 1000 }); assert.equal(rl.take('a'), null); assert.equal(rl.take('a'), 60); assert.equal(rl.take('b'), null);
});

test('an empty answer is kept in the cache only when no engine failed', () => {
  const c = new ResponseCache({ ttlMs: 60000 });
  c.set('all answered', { status: 'no_results', results: [], engines: { searxng: 'zero_results', yacy: 'zero_results' } });
  c.set('one failed', { status: 'no_results', results: [], engines: { searxng: 'failed', yacy: 'zero_results' } });
  c.set('results', { status: 'partial', results: [{}], engines: { searxng: 'failed', yacy: 'results' } });
  assert.deepEqual(['all answered', 'one failed', 'results'].map(k => Boolean(c.get(k))), [true, false, true]);
});
