import test from 'node:test'; import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { yacyPolicy, parseDigestChallenge, digestAuthorization, yacyItems, yacyProvider, createYacy } from '../src/search/yacy.mjs';

const md5 = s => createHash('md5').update(s).digest('hex');

test('policy: off without a URL or a password; credentials in the URL and odd users are refused', () => {
  assert.equal(yacyPolicy({}), null);
  assert.equal(yacyPolicy({ RESEARCH_YACY_URL: 'http://yacy.internal:8090' }), null, 'no password, not registered');
  assert.deepEqual(yacyPolicy({ RESEARCH_YACY_URL: 'http://yacy.internal:8090/', RESEARCH_YACY_PASSWORD: 'pw' }),
    { endpoint: 'http://yacy.internal:8090', user: 'admin', password: 'pw', timeoutMs: 8000 });
  assert.throws(() => yacyPolicy({ RESEARCH_YACY_URL: 'http://u:p@yacy.internal:8090', RESEARCH_YACY_PASSWORD: 'pw' }), /invalid_yacy_configuration/);
  assert.throws(() => yacyPolicy({ RESEARCH_YACY_URL: 'ftp://yacy.internal', RESEARCH_YACY_PASSWORD: 'pw' }), /invalid_yacy_configuration/);
  assert.throws(() => yacyPolicy({ RESEARCH_YACY_URL: 'http://yacy.internal', RESEARCH_YACY_PASSWORD: 'pw', RESEARCH_YACY_USER: 'a b' }), /invalid_yacy_configuration/);
  assert.equal(createYacy({}), null);
});

test('digest: challenge parsed; response matches RFC 7616 MD5 with qop=auth (and without qop)', () => {
  const ch = parseDigestChallenge('Digest realm="The YaCy access is limited to administrators", nonce="abc123", qop="auth", opaque="o1"');
  assert.deepEqual(ch, { realm: 'The YaCy access is limited to administrators', nonce: 'abc123', qop: 'auth', opaque: 'o1' });
  assert.equal(parseDigestChallenge('Basic realm="x"'), null);
  const h = digestAuthorization({ challenge: ch, user: 'admin', password: 'pw', method: 'GET', uri: '/yacysearch.json?query=a', cnonce: 'cn', nc: '00000001' });
  const ha1 = md5(`admin:${ch.realm}:pw`), ha2 = md5('GET:/yacysearch.json?query=a');
  assert.match(h, new RegExp(`response="${md5(`${ha1}:abc123:00000001:cn:auth:${ha2}`)}"`));
  assert.match(h, /qop=auth, nc=00000001, cnonce="cn"/); assert.match(h, /opaque="o1"/);
  const noQop = digestAuthorization({ challenge: { realm: 'r', nonce: 'n' }, user: 'admin', password: 'pw', method: 'GET', uri: '/x' });
  assert.match(noQop, new RegExp(`response="${md5(`${md5('admin:r:pw')}:n:${md5('GET:/x')}`)}"`));
  assert.equal(digestAuthorization({ challenge: { realm: 'r', nonce: 'n', algorithm: 'SHA-256' }, user: 'a', password: 'p', method: 'GET', uri: '/' }), null);
});

test('items: http(s) links only, no duplicates, tags stripped from title and snippet', () => {
  const j = { channels: [{ items: [{ link: 'https://docs.example/a', title: 'A <b>title</b>', description: 'one\n two' }, { link: 'https://docs.example/a' }, { link: 'javascript:alert(1)' }, { link: 'http://b.example/', title: '' }] }] };
  assert.deepEqual(yacyItems(j), [
    { url: 'https://docs.example/a', title: 'A title', snippet: 'one two', engine: 'yacy', rank: 1 },
    { url: 'http://b.example/', title: null, snippet: null, engine: 'yacy', rank: 2 }]);
  assert.deepEqual(yacyItems({}), []);
  const nested = yacyItems({ channels: [{ items: [{ link: 'https://example.org/n', title: '<scr<script>ipt>alert(1)</script> ok', description: 'a <b>b</b> > c' }] }] })[0];
  assert.ok(!/[<>]/.test(nested.title) && !/[<>]/.test(nested.snippet), 'no angle brackets survive');
});

test('provider: answers the Digest challenge, asks the local index only, never exposes the password', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, auth: opts.headers.authorization || null, redirect: opts.redirect });
    if (!opts.headers.authorization) return new Response('', { status: 401, headers: { 'www-authenticate': 'Digest realm="r", nonce="n1", qop="auth"' } });
    return new Response(JSON.stringify({ channels: [{ items: [{ link: 'https://peps.example/pep-0779/', title: 'PEP 779' }] }] }), { status: 200 });
  };
  const p = yacyProvider({ policy: { endpoint: 'http://yacy.internal:8090', user: 'admin', password: 's3cret', timeoutMs: 5000 }, fetchImpl });
  assert.equal(p.kind, 'free'); assert.equal(p.name, 'yacy');
  const r = await p.run({ query: 'pep 779 free threaded python', num: 5 });
  assert.equal(r.status, 'ok'); assert.equal(r.items[0].url, 'https://peps.example/pep-0779/');
  assert.equal(calls.length, 2);
  const u = new URL(calls[0].url);
  assert.equal(u.pathname, '/yacysearch.json'); assert.equal(u.searchParams.get('resource'), 'local'); assert.equal(u.searchParams.get('maximumRecords'), '5');
  assert.match(calls[1].auth, /^Digest username="admin", realm="r", nonce="n1"/);
  assert.equal(calls.every(c => c.redirect === 'error'), true);
  assert.doesNotMatch(JSON.stringify({ r, status: p.status(), p }), /s3cret/);
});

test('provider: a rejected login stops further calls; a non-Digest challenge is reported, not guessed', async () => {
  let n = 0;
  const reject = async () => { n++; return new Response('', { status: 401, headers: { 'www-authenticate': 'Digest realm="r", nonce="n"' } }); };
  const p = yacyProvider({ policy: { endpoint: 'http://y:8090', user: 'admin', password: 'x', timeoutMs: 5000 }, fetchImpl: reject });
  assert.equal((await p.run({ query: 'q' })).status, 'auth_failed');
  assert.equal(p.available(), false);
  assert.equal((await p.run({ query: 'q' })).status, 'auth_failed'); assert.equal(n, 2, 'no more calls after the failed login');
  const basic = yacyProvider({ policy: { endpoint: 'http://y:8090', user: 'admin', password: 'x', timeoutMs: 5000 }, fetchImpl: async () => new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="r"' } }) });
  assert.equal((await basic.run({ query: 'q' })).status, 'auth_unsupported');
  const down = yacyProvider({ policy: { endpoint: 'http://y:8090', user: 'admin', password: 'x', timeoutMs: 5000 }, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal((await down.run({ query: 'q' })).status, 'transport_error');
});

test('off-topic filter: keeps results holding half the query words, drops the rest', async () => {
  const { queryTerms, yacyOnTopic } = await import('../src/search/yacy.mjs');
  assert.deepEqual(queryTerms('best running shoes for flat feet'), ['running', 'shoes', 'flat', 'feet']);
  assert.deepEqual(queryTerms('site:example.com the'), []);
  const items = [
    { url: 'https://docs.example/python/library/os.html', title: 'os — Miscellaneous operating system interfaces', snippet: 'This module provides a portable way of using operating system dependent functionality.', rank: 1 },
    { url: 'https://shoes.example/flat-feet', title: 'Running shoe guide', snippet: 'Stability picks for flat arches.', rank: 2 },
    { url: 'https://example.org/x', title: 'Flat arches', snippet: null, rank: 3 },
    { url: 'https://example.org/feet', title: 'Caring for your feet', snippet: 'Stretches and footwear tips for runners with flat feet.', rank: 4 },
  ];
  const r = yacyOnTopic(items, 'best running shoes for flat feet');
  assert.deepEqual(r.items.map(x => x.url), ['https://shoes.example/flat-feet', 'https://example.org/x', 'https://example.org/feet']);
  assert.deepEqual(r.items.map(x => x.rank), [1, 2, 3]); assert.equal(r.dropped, 1);
  assert.equal(yacyOnTopic(items, 'the and').dropped, 0);
  const fetchImpl = async () => new Response(JSON.stringify({ channels: [{ items: items.map(x => ({ link: x.url, title: x.title, description: x.snippet })) }] }), { status: 200 });
  const p = yacyProvider({ policy: { endpoint: 'http://yacy.internal:8090', user: 'admin', password: 's3cret', timeoutMs: 5000 }, fetchImpl });
  const out = await p.run({ query: 'best running shoes for flat feet', num: 10 });
  assert.equal(out.items.length, 3); assert.equal(out.reason, 'off_topic_dropped:1');
});

test('off-topic filter: a page with only a short title needs one of the query words in its title or address', async () => {
  const { yacyOnTopic } = await import('../src/search/yacy.mjs');
  const bare = (title, url) => ({ url, title, snippet: null, rank: 1 });
  const kept = (item, query) => yacyOnTopic([item], query).items.length;
  assert.equal(kept(bare('n8n', 'https://learn.example/'), 'best way to clean cast iron skillet'), 0, 'an unrelated one-word title ranked first');
  assert.equal(kept(bare('n8n', 'https://learn.example/'), 'n8n alternatives open source'), 1);
  assert.equal(kept(bare('PEP 779', 'https://peps.example/pep-0779/'), 'pep 779 free threading status'), 1);
  assert.equal(kept(bare('Home', 'https://skillets.example/'), 'best way to clean cast iron skillet'), 1, 'the address counts');
  assert.equal(kept(bare(null, 'https://learn.example/'), 'best way to clean cast iron skillet'), 0, 'no title, no snippet, no word in the address');
  assert.equal(kept(bare('n8n', 'https://learn.example/'), 'the best of the best'), 1, 'nothing to judge by');
  for (const [title, query] of [['Go', 'go language'], ['AI', 'ai agents'], ['C++', 'c++ tutorial'], ['C#', 'c# generics'], ['Résumé', 'resume tips'], ['Skillets', 'skillet care'], ['北京天气', '北京的天气预报']])
    assert.equal(kept(bare(title, 'https://learn.example/'), query), 1, title);
  assert.equal(kept(bare('n8n', 'https://learn.example/gateway/environment'), 'best way to clean cast iron skillet'), 0, 'whole words only');
  assert.equal(kept(bare('Go', 'https://learn.example/'), 'how to do it in a day'), 0);
});
