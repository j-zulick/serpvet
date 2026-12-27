// A CAPTCHA from the browser service, followed through every way to search: the answer itself says why Google gave nothing
// and when it is asked again.
import test from 'node:test'; import assert from 'node:assert/strict';
import { z } from 'zod';
import { googleDirectPolicy, GoogleDirectSearch } from '../src/google-direct.mjs';
import { BrowserProvider, GoogleSearch, googleSearchPolicy } from '../src/google-search.mjs';
import { compareSearch, compareSchema } from '../src/compare-search.mjs';
import { createSimpleTools, simpleSchemas } from '../src/simple-tools.mjs';
import { SearchRegistry } from '../src/search/registry.mjs';
import { createProviders } from '../src/search/providers.mjs';

const HOUR = 3600000;
function refused(body = { status: 'captcha' }) {   // a fresh Google route whose browser service answers with `body`
  const direct = new GoogleDirectSearch({ policy: googleDirectPolicy({}), fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }) });
  return new GoogleSearch({ policy: googleSearchPolicy({}), browser: new BrowserProvider({ direct }) });
}
const open = async () => ({ status: 'ok', results: [{ url: 'https://a.example/roadster', title: 'Acme roadster', engines: ['bing'], source_rank: 1 }] });
function simple(google) {
  const call = async (id, name, args) => name === 'google_search' ? google.search(args)
    : compareSearch({ args: compareSchema(z).parse(args), google, searchOthers: open });
  return createSimpleTools({ call });
}
const ask = (google, args) => simple(google).handle('c', 'search', simpleSchemas(z).search.parse({ query: 'acme roadster', ...args }));
const named = async google => (await new SearchRegistry({ providers: createProviders({ google }) }).search({ query: 'acme roadster', engines: ['google'] })).engines.google;

for (const [how, entry] of [['default search', async g => (await ask(g, {})).google], ['sources: google', async g => (await ask(g, { sources: 'google' })).google], ['engines: ["google"]', named]]) {
  test(`${how}: a search Google just refused, and the next one, say why and when Google is asked again`, async () => {
    const google = refused(), before = Date.now();
    const first = await entry(google), next = await entry(google);
    assert.equal(first.reason, 'captcha_or_consent'); assert.equal(next.reason, 'engine_cooldown');
    for (const e of [first, next]) { const wait = Date.parse(e.retry_at) - before; assert.ok(wait > HOUR - 5000 && wait < HOUR + 60000, String(e.retry_at)); }
  });
}
test('a good Google answer has no reason and no retry time', async () => {
  const google = { search: async () => ({ status: 'ok', provider: 'serper', results: [{ rank: 1, url: 'https://a.example/', title: 'A' }], attempts: [{ provider: 'browser', status: 'engine_blocked', retry_after_s: 3600 }, { provider: 'serper', status: 'ok' }] }) };
  for (const args of [{}, { sources: 'google' }]) { const { google: g } = await ask(google, args); assert.equal(g.status, 'ok'); assert.ok(!('reason' in g) && !('retry_at' in g)); }
});
