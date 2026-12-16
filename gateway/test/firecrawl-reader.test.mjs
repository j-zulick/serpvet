import test from 'node:test';
import assert from 'node:assert/strict';
import { firecrawlPolicy, FirecrawlReader, shouldEscalate, readWithFallback, searchAndRead } from '../src/firecrawl-reader.mjs';

const env = { RESEARCH_FIRECRAWL_ENABLED: 'true', RESEARCH_FIRECRAWL_URL: 'https://fc.example', RESEARCH_FIRECRAWL_API_KEY: 'k' };
const policy = (extra = {}) => firecrawlPolicy({ ...env, ...extra });
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const okBody = (md = 'hello world '.repeat(50)) => ({ success: true, data: { markdown: md, metadata: { title: 'T', url: 'https://a.example/final', statusCode: 200 } } });

test('policy: disabled by default, validates https and key', () => {
  assert.equal(firecrawlPolicy({}), null);
  assert.throws(() => firecrawlPolicy({ ...env, RESEARCH_FIRECRAWL_URL: 'http://fc.example' }), /https/);
  assert.throws(() => firecrawlPolicy({ ...env, RESEARCH_FIRECRAWL_API_KEY: '' }), /key_missing/);
  assert.throws(() => firecrawlPolicy({ ...env, RESEARCH_FIRECRAWL_ENABLED: 'yes' }), /invalid/);
});

test('read: success maps evidence fields and sends bearer key server-side', async () => {
  let seen;
  const r = new FirecrawlReader({ policy: policy(), fetchImpl: async (u, o) => { seen = { u, o }; return json(200, okBody()); } });
  const out = await r.read('https://a.example/');
  assert.equal(out.status, 'ok'); assert.equal(out.extractor, 'firecrawl');
  assert.equal(out.title, 'T'); assert.equal(out.final_url, 'https://a.example/final'); assert.equal(out.truncated, false);
  assert.equal(seen.u, 'https://fc.example/v2/scrape'); assert.equal(seen.o.headers.authorization, 'Bearer k');
  assert.deepEqual(JSON.parse(seen.o.body).formats, ['markdown']);
});

test('read: url guard runs before any request', async () => {
  let called = false;
  const r = new FirecrawlReader({ policy: policy(), fetchImpl: async () => { called = true; return json(200, okBody()); },
    urlGuard: async () => { throw Error('ssrf_blocked'); } });
  await assert.rejects(r.read('http://169.254.169.254/'), /ssrf_blocked/); assert.equal(called, false);
});

test('read: 401, empty, oversized and timeout outcomes', async () => {
  assert.equal((await new FirecrawlReader({ policy: policy(), fetchImpl: async () => json(401, {}) }).read('https://a.example/')).outcome, 'unauthorized');
  assert.equal((await new FirecrawlReader({ policy: policy(), fetchImpl: async () => json(200, { success: true, data: { markdown: '  ' } }) }).read('https://a.example/')).outcome, 'empty');
  const big = await new FirecrawlReader({ policy: policy({ RESEARCH_FIRECRAWL_MAX_CHARS: '1000' }), fetchImpl: async () => json(200, okBody('x'.repeat(5000))) }).read('https://a.example/');
  assert.equal(big.truncated, true); assert.equal(big.returned_chars, 1000); assert.equal(big.total_chars, 5000);
  const slow = new FirecrawlReader({ policy: policy({ RESEARCH_FIRECRAWL_TIMEOUT_MS: '1000' }),
    fetchImpl: (u, o) => new Promise((_, rej) => { const keep = setTimeout(() => {}, 5000); o.signal.addEventListener('abort', () => { clearTimeout(keep); rej(o.signal.reason); }); }) });
  assert.equal((await slow.read('https://a.example/')).outcome, 'timeout');
});

test('read: concurrency, daily limit and cooldown', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const r = new FirecrawlReader({ policy: policy({ RESEARCH_FIRECRAWL_CONCURRENCY: '1' }), fetchImpl: async () => { await gate; return json(200, okBody()); } });
  const first = r.read('https://a.example/');
  assert.equal((await r.read('https://b.example/')).outcome, 'busy'); release(); assert.equal((await first).status, 'ok');
  const q = new FirecrawlReader({ policy: policy({ RESEARCH_FIRECRAWL_DAILY_LIMIT: '1' }), fetchImpl: async () => json(200, okBody()) });
  await q.read('https://a.example/'); assert.equal((await q.read('https://a.example/')).outcome, 'daily_limit');
  let t = 0; const c = new FirecrawlReader({ policy: policy(), now: () => t, fetchImpl: async () => json(500, {}) });
  for (let i = 0; i < 3; i++) await c.read('https://a.example/');
  assert.equal((await c.read('https://a.example/')).outcome, 'cooldown'); t += 61000;
  assert.equal((await c.read('https://a.example/')).outcome, 'http_500');
});

test('escalation rules', () => {
  const good = { status: 'ok', markdown: 'x'.repeat(1000) };
  assert.equal(shouldEscalate(good, { url: 'https://a.example/' }), null);
  assert.equal(shouldEscalate({ status: 'ok', markdown: 'short' }, { url: 'https://a.example/' }), 'native_thin');
  assert.equal(shouldEscalate({ status: 'failed' }, { url: 'https://a.example/' }), 'native_failed');
  assert.equal(shouldEscalate(good, { url: 'https://app.js.example/', jsHosts: ['js.example'] }), 'js_heavy_host');
  assert.equal(shouldEscalate(good, { url: 'https://a.example/', render: true }), 'render_requested');
});

test('readWithFallback: never fails the read because Firecrawl failed', async () => {
  const fc = new FirecrawlReader({ policy: policy(), fetchImpl: async () => json(500, {}) });
  const out = await readWithFallback('https://a.example/', { nativeRead: async () => ({ status: 'ok', markdown: 'short' }), firecrawl: fc });
  assert.equal(out.status, 'ok'); assert.equal(out.extraction_limited, true); assert.equal(out.firecrawl_outcome, 'http_500');
  const ok = await readWithFallback('https://a.example/', { nativeRead: async () => ({ status: 'ok', markdown: 'short' }),
    firecrawl: new FirecrawlReader({ policy: policy(), fetchImpl: async () => json(200, okBody()) }) });
  assert.equal(ok.extractor, 'firecrawl'); assert.equal(ok.escalation_reason, 'native_thin');
  const off = await readWithFallback('https://a.example/', { nativeRead: async () => ({ status: 'ok', markdown: 'short' }), firecrawl: null });
  assert.equal(off.status, 'ok'); assert.equal(off.extractor, 'native');
});

test('searchAndRead: per-source provenance, partial results, time budget', async () => {
  const search = async () => ({ status: 'ok', results: [1, 2, 3].map(i => ({ url: `https://s${i}.example/`, title: 'T' + i, engine: 'brave', content: 'snip' })) });
  const nativeRead = async url => url.includes('s2') ? { status: 'failed', outcome: 'http_404' } : { status: 'ok', markdown: 'x'.repeat(1000) };
  const out = await searchAndRead({ query: 'q', num_read: 3 }, { search, nativeRead, firecrawl: null });
  assert.equal(out.status, 'partial'); assert.equal(out.sources.length, 3);
  assert.deepEqual(out.sources.map(s => s.engine), ['brave', 'brave', 'brave']); assert.equal(out.sources[0].rank, 1);
  let t = 0; const timed = await searchAndRead({ query: 'q', num_read: 3 }, { search, firecrawl: null, now: () => t,
    nativeRead: async () => { t += 40000; return { status: 'ok', markdown: 'x'.repeat(1000) }; }, timeBudgetMs: 60000 });
  assert.equal(timed.sources[2].status, 'skipped_time_budget');
});
