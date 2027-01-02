import test from 'node:test'; import assert from 'node:assert/strict';
import { z } from 'zod';
import { gzipSync } from 'node:zlib';
import { simpleSchemas, createSimpleTools } from '../src/simple-tools.mjs';
import { SerpStore } from '../src/search/store.mjs';
import { pageSession, isImportCall, BODY_MAX, IMPORT_BODY_MAX } from '../src/serp-import.mjs';

// Synthetic results pages (no real capture): the desktop layout's #search/#rso, three organic results and an ad.
const result = (url, title) => `<div class="g"><a href="${url}"><h3>${title}</h3></a><div class="VwiC3b">About ${title}, a synthetic snippet.</div></div>`;
const page = account => `<!doctype html><html><head><title>acme roadster - Google Search</title></head><body>
  <div id="gb">${account === 'in' ? '<a href="https://accounts.google.com/SignOutOptions?hl=en" aria-label="Google Account: Test User">T</a>' : '<a href="https://accounts.google.com/ServiceLogin?hl=en&continue=https://www.google.com/search?q=acme">Sign in</a>'}</div>
  <form action="/search"></form>
  <div id="search"><div id="rso">
    <div data-text-ad="1"><span>Sponsored</span><a href="https://ads.example.com/x"><h3>Buy an Acme today</h3></a></div>
    ${result('https://www.example.org/acme-roadster-review', 'Acme Roadster review')}
    ${result('https://dealer.example.net/used/acme-roadster', 'Used Acme Roadster')}
    ${result('https://www.example.com/acme/roadster/specs', 'Acme Roadster specs')}
  </div></div>${' '.repeat(200)}</body></html>`;

const S = simpleSchemas(z);
const setup = () => { const store = new SerpStore({ file: ':memory:' }); return { store, tools: createSimpleTools({ call: async () => ({}), store: () => store, sleep: async () => {} }) }; };
const imp = extra => S.serp.parse({ query: 'acme roadster', action: 'import', devices: ['desktop'], sessions: ['signed_in'], account: 'dedicated_test', capture_method: 'browser_pane', captured_at: '2026-11-30T18:00:00.000Z', ...extra });

test('serp import: a signed-in page from the browser pane is saved as signed in with the dedicated test account', async () => {
  const { store, tools } = setup();
  const r = await tools.handle('c1', 'serp', imp({ html: page('in') }));
  assert.equal(r.status, 'ok');
  assert.equal(r.condition, 'desktop/signed_in');
  assert.equal(r.account, 'dedicated test account');
  assert.equal(r.label, 'import:browser_pane:dedicated_test');
  assert.equal(r.page.session_seen_on_page, 'signed_in');
  assert.deepEqual(r.results.map(x => x.url), ['https://www.example.org/acme-roadster-review', 'https://dealer.example.net/used/acme-roadster', 'https://www.example.com/acme/roadster/specs']);
  assert.equal(r.left_out.ad, 1, 'the ad is left out and counted');
  const [saved] = store.history('c1', { query: 'acme roadster', session: 'signed_in' });
  assert.equal(saved.source, 'import'); assert.equal(saved.label, 'import:browser_pane:dedicated_test'); assert.equal(saved.fetched_at, '2026-11-30T18:00:00.000Z');
  assert.equal(saved.engine_outcomes.google.provenance, 'imported_html');
  // compared side by side with a signed-out import of the same query
  const out = await tools.handle('c1', 'serp', imp({ html: page('out').replace('specs', 'owners manual'), sessions: ['signed_out'], account: undefined, capture_method: 'other' }));
  assert.equal(out.status, 'ok'); assert.equal(out.label, 'import:other'); assert.equal(out.account, null);
  const cmp = await tools.handle('c1', 'serp', S.serp.parse({ query: 'acme roadster', action: 'compare', sessions: ['signed_out', 'signed_in'] }));
  assert.equal(cmp.status, 'ok');
});

test('serp import: the session is checked against the page, and a signed-in import must name the dedicated test account', async () => {
  const { tools } = setup();
  assert.equal((await tools.handle('c1', 'serp', imp({ html: page('out') }))).status, 'page_signed_out');
  assert.equal((await tools.handle('c1', 'serp', imp({ html: page('in'), sessions: ['signed_out'], account: undefined }))).status, 'page_signed_in');
  const noAccount = await tools.handle('c1', 'serp', imp({ html: page('in'), account: undefined }));
  assert.equal(noAccount.status, 'invalid_arguments'); assert.match(noAccount.reason, /dedicated_test/);
  assert.throws(() => imp({ html: page('in'), account: 'personal' }), 'only the dedicated test account is a valid label');
  assert.equal((await tools.handle('c1', 'serp', imp({ html: '<html><body>' + 'not a results page '.repeat(20) + '</body></html>' }))).status, 'not_a_results_page');
  assert.equal((await tools.handle('c1', 'serp', imp({ html: page('in'), devices: ['desktop', 'mobile'] }))).status, 'invalid_arguments');
  assert.equal(pageSession('<a href="https://accounts.google.com/SignOutOptions">x</a>'), 'signed_in');
  assert.equal(pageSession('<p>nothing</p>'), 'unknown');
});

test('serp import: a page whose only links are redirect stubs has no results', async () => {
  const { tools } = setup();
  const stubs = page('in').replace(/https:\/\/(www\.example\.org|dealer\.example\.net|www\.example\.com)\//g, 'http://go/v1/');
  const r = await tools.handle('c1', 'serp', imp({ html: stubs }));
  assert.equal(r.status, 'no_results'); assert.deepEqual(r.results ?? [], []);
});

test('serp import: gzipped pages, size limits, and only an import may exceed the 16 KB request cap', async () => {
  const { tools } = setup();
  const big = page('in').replace('</body>', `<div style="display:none">${'padding '.repeat(5000)}</div></body>`);
  const r = await tools.handle('c1', 'serp', imp({ html_gz_b64: gzipSync(big).toString('base64'), capture_method: 'devtools_save', devices: ['mobile'] }));
  assert.equal(r.status, 'ok'); assert.equal(r.condition, 'mobile/signed_in'); assert.equal(r.label, 'import:devtools_save:dedicated_test');
  assert.equal((await tools.handle('c1', 'serp', imp({ html_gz_b64: Buffer.from('plain text, not gzip').toString('base64') }))).status, 'invalid_arguments');
  assert.equal((await tools.handle('c1', 'serp', imp({ html: page('in'), html_gz_b64: 'AAAA'.repeat(10) }))).status, 'invalid_arguments');
  assert.equal(isImportCall({ tool: 'serp', arguments: { action: 'import' } }), true);
  assert.equal(isImportCall({ method: 'tools/call', params: { name: 'serp', arguments: { action: 'import' } } }), true);
  assert.equal(isImportCall({ tool: 'serp', arguments: { action: 'capture' } }), false);
  assert.equal(isImportCall({ tool: 'read', arguments: { action: 'import' } }), false);
  assert.ok(BODY_MAX === 16384 && IMPORT_BODY_MAX === 1048576);
});
