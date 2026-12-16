// Public search page download: the JSON export keeps the result rows unchanged and records what the
// page knows (status, per-engine states, cache) and what it does not (location, session, organic depth).
import test from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const SITE_JS = readFileSync(new URL('../public/site/site.js', import.meta.url), 'utf8');
const SAVED = {
  query: 'gooseneck kettle', page: 1, options: {}, fetched_at: '2026-12-02T03:00:00.000Z',
  results: [
    { url: 'https://kettles.example/guide', title: 'Gooseneck kettle guide', snippet: 'How to pour slowly.', engines: ['yacy'], ranks: { yacy: 1 }, independent: 1, rank: 1, device: 'desktop' },
    { url: 'https://pour.example/review', title: 'Kettle review', snippet: 'Steady flow.', engines: ['searxng'], ranks: { searxng: 2 }, independent: 1, rank: 2, device: 'desktop' },
  ],
};

async function exportPage(responseFields, format) {
  const nodes = new Map();
  let body, filename, fetchCount = 0;
  const makeNode = () => ({
    events: {},
    addEventListener(type, listener) { this.events[type] = listener; },
    setAttribute() {}, append() {}, replaceChildren() {}, remove() {},
    classList: { toggle() {} },
    click() { filename = this.download; },
  });
  const document = {
    body: makeNode(), createElement: makeNode,
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, makeNode()); return nodes.get(id); },
  };
  class DownloadURL extends URL {
    static createObjectURL(blob) { body = blob; return 'blob:offline-test'; }
    static revokeObjectURL() {}
  }
  const params = new URLSearchParams({ q: SAVED.query, page: String(SAVED.page) });
  runInNewContext(SITE_JS, {
    document, window: makeNode(), URLSearchParams, URL: DownloadURL,
    location: { search: '?' + params }, Blob, AbortController,
    fetch: async () => {
      fetchCount++;
      return { ok: true, json: async () => ({ fetched_at: SAVED.fetched_at, results: structuredClone(SAVED.results), ...responseFields }) };
    },
    setTimeout(callback) { callback(); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nodes.get('tools').hidden, false);
  nodes.get('tools').events.click({ target: { closest: () => ({ dataset: { download: format } }) } });
  assert.equal(fetchCount, 1, 'the download uses the response already on the page');
  return { body: await body.text(), filename };
}

test('JSON export keeps result rows and records status, engine states, cache and unknown capture context', async () => {
  const engines = { searxng: 'results', yacy: 'zero_results', spare: 'failed' };
  const { body, filename } = await exportPage({ status: 'partial', engines, cached: true }, 'json');
  const out = JSON.parse(body);
  assert.equal(filename, 'serpvet-gooseneck-kettle-p1.json');
  assert.equal(out.source, 'SerpVet public search');
  assert.deepEqual(out.results, SAVED.results);
  assert.equal(out.status, 'partial');
  assert.deepEqual(out.engine_statuses, engines);
  assert.equal(out.cached, true);
  assert.deepEqual(out.capture, { scope: 'open_web', rank_kind: 'fused_display', location: null, upstream_session: null, organic_depth: null });
});

test('missing status, engines and cache stay unknown (null), never guessed', async () => {
  const out = JSON.parse((await exportPage({}, 'json')).body);
  assert.equal(out.status, null);
  assert.equal(out.engine_statuses, null);
  assert.equal(out.cached, null);
  assert.equal(JSON.parse((await exportPage({ cached: 'yes' }, 'json')).body).cached, null, 'a non-boolean cache flag is unknown');
});

test('CSV export is unchanged by the provenance fields', async () => {
  const plain = await exportPage({}, 'csv');
  const withFields = await exportPage({ status: 'ok', engines: { yacy: 'results' }, cached: false }, 'csv');
  assert.equal(withFields.body, plain.body);
  assert.equal(withFields.filename, 'serpvet-gooseneck-kettle-p1.csv');
});
