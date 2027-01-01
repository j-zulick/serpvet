import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { plannerPolicy, parsePlan, ResearchPlanner } from '../src/local-planner.mjs';
import { byparrPolicy, ClearanceManager, ClearanceReader, domainOf, htmlToText } from '../src/byparr-clearance.mjs';
import { googleDirectPolicy, GoogleDirectSearch, cleanResults } from '../src/google-direct.mjs';

const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
const chat = (content) => json(200, { choices: [{ message: { content }, finish_reason: 'stop' }] });

// ---- planner
test('planner policy defaults, disable, invalid', () => {
  assert.equal(plannerPolicy({}).local.endpoint, 'http://llm:8080/v1');
  assert.equal(plannerPolicy({}).fallback, null);
  assert.equal(plannerPolicy({ PAGE_ANALYSIS_BASE_URL: 'https://api.x/v1/', PAGE_ANALYSIS_MODEL: 'm' }).fallback.endpoint, 'https://api.x/v1');
  assert.equal(plannerPolicy({ RESEARCH_PLANNER_ENABLED: 'false' }), null);
  assert.throws(() => plannerPolicy({ RESEARCH_PLANNER_ENABLED: 'yes' }));
});
test('parsePlan: think tags, dedupe, cap 5, junk rejected', () => {
  assert.deepEqual(parsePlan('<think>x</think>{"queries":["a b","A  B","c",1,"d","e","f","g"]}').queries, ['a b', 'c', 'd', 'e', 'f']);
  assert.equal(parsePlan('no json'), null); assert.equal(parsePlan('{"queries":[]}'), null); assert.equal(parsePlan('{"q":1}'), null);
});
test('planner: local ok', async () => {
  let seen; const p = new ResearchPlanner({ policy: plannerPolicy({}), fetchImpl: async (u, o) => { seen = u; return chat('{"queries":["x y"],"rationale":"r"}'); } });
  const r = await p.plan('what is x'); assert.equal(r.planner, 'local'); assert.deepEqual(r.queries, ['x y']); assert.equal(seen, 'http://llm:8080/v1/chat/completions');
});
test('planner: local down -> fallback provider with key; key never in output', async () => {
  const calls = [];
  const p = new ResearchPlanner({ policy: plannerPolicy({ PAGE_ANALYSIS_BASE_URL: 'https://api.x/v1', PAGE_ANALYSIS_MODEL: 'm', PAGE_ANALYSIS_API_KEY: 'sk-secret' }),
    fetchImpl: async (u, o) => { calls.push([u, o.headers.authorization]); if (u.startsWith('http://llm:')) throw new TypeError('fetch failed'); return chat('{"queries":["q1","q2"]}'); } });
  const r = await p.plan('q'); assert.equal(r.planner, 'fallback_provider'); assert.equal(calls[1][1], 'Bearer sk-secret'); assert.equal(calls[0][1], undefined);
  assert.ok(!JSON.stringify(r).includes('sk-secret')); assert.ok(r.limitations[0].startsWith('local_planner_unavailable'));
});
test('planner: invalid local output -> fallback; both fail -> passthrough', async () => {
  const p = new ResearchPlanner({ policy: plannerPolicy({}), fetchImpl: async () => chat('sure! here are queries') });
  const r = await p.plan('raw question'); assert.equal(r.planner, 'passthrough'); assert.deepEqual(r.queries, ['raw question']);
  const p2 = new ResearchPlanner({ policy: plannerPolicy({}), fetchImpl: async () => json(500, {}) });
  assert.ok((await p2.plan('q')).limitations[0].includes('http_500'));
});

// ---- byparr
const BP = (extra = {}) => byparrPolicy({ RESEARCH_BYPARR_ENABLED: 'true', ...extra });
const longText = 'Real content paragraph. '.repeat(40);
const solved = (cookies = [{ name: 'cf_clearance', value: 'abc', domain: '.example.com', expires: 4102444800 }]) =>
  json(200, { status: 'ok', solution: { url: 'https://www.example.com/p', status: 200, cookies, userAgent: 'UA/1', response: '<html><title>Page</title><body><p>' + longText + '</p></body></html>' } });
test('byparr policy: off by default, on, invalid', () => {
  assert.equal(byparrPolicy({}), null); assert.equal(BP().endpoint, 'http://172.17.0.1:8191'); assert.throws(() => byparrPolicy({ RESEARCH_BYPARR_ENABLED: '1' }));
});
test('domainOf + htmlToText', () => { assert.equal(domainOf('https://a.b.example.com/x'), 'example.com'); assert.equal(htmlToText('<script>x</script><p>a&amp;b</p>'), 'a&b');
  // An escaped entity stays one level escaped: &amp;lt; is the text "&lt;", not "<".
  assert.equal(htmlToText('<p>use &amp;lt;b&amp;gt; for bold</p>'), 'use &lt;b&gt; for bold'); });
test('clearance: solve caches cookies with expiry; per-domain interval enforced', async () => {
  let t = 1_800_000_000_000; const m = new ClearanceManager({ policy: BP(), now: () => t, fetchImpl: async () => solved() });
  assert.equal((await m.solve('https://www.example.com/p')).status, 'ok');
  assert.equal(m.cached('example.com').userAgent, 'UA/1');
  assert.equal((await m.solve('https://www.example.com/q')).outcome, 'rate_limited');
  t += 31 * 60000; assert.equal(m.cached('example.com'), null, 'expires at cookie TTL cap (30 min)');
  assert.equal((await m.solve('https://www.example.com/q')).status, 'ok', 'interval passed');
});
test('clearance: daily per-domain cap', async () => {
  let t = Date.UTC(2026, 10, 7, 1); const m = new ClearanceManager({ policy: BP({ RESEARCH_BYPARR_DOMAIN_DAILY_LIMIT: '2', RESEARCH_BYPARR_DOMAIN_INTERVAL_MS: '60000' }), now: () => t, fetchImpl: async () => solved() });
  for (let i = 0; i < 2; i++) { assert.equal((await m.solve('https://example.com/')).status, 'ok'); t += 61000; }
  assert.equal((await m.solve('https://example.com/')).outcome, 'rate_limited');
});
const blockedLadder = { read: async () => ({ text: 'Just a moment', title: 'Just a moment...', limitations: ['camoufox_fallback_unavailable:blocked_by_site', 'blocked_by_site'] }) };
test('ClearanceReader: not blocked -> untouched; blocked -> solved and labelled', async () => {
  const ok = { read: async () => ({ text: longText, limitations: [] }) }; let called = false;
  const m0 = new ClearanceManager({ policy: BP(), fetchImpl: async () => { called = true; return solved(); } });
  assert.equal((await new ClearanceReader(ok, m0).read('https://example.com/')).text, longText); assert.equal(called, false);
  const m = new ClearanceManager({ policy: BP(), fetchImpl: async () => solved() });
  const r = await new ClearanceReader(blockedLadder, m).read('https://www.example.com/p');
  assert.equal(r.coverage.clearance, 'byparr'); assert.equal(r.coverage.clearance_mode, 'solved'); assert.equal(r.title, 'Page'); assert.ok(r.limitations.includes('clearance:byparr'));
});
test('ClearanceReader: cached cookies reused via camoufox, scoped and sent with UA', async () => {
  let body; const m = new ClearanceManager({ policy: BP(), fetchImpl: async (u, o) => { if (u.endsWith('/v1')) return solved(); body = JSON.parse(o.body); return json(200, { status: 'ok', text: longText, title: 'T', http_status: 200 }); } });
  await m.solve('https://www.example.com/a');
  const r = await new ClearanceReader(blockedLadder, m).read('https://www.example.com/b');
  assert.equal(r.coverage.clearance_mode, 'cookie_reuse'); assert.equal(body.user_agent, 'UA/1'); assert.equal(body.cookies[0].name, 'cf_clearance');
});
test('ClearanceReader: nonstandard port and solve failure keep ladder result', async () => {
  let called = false; const m = new ClearanceManager({ policy: BP(), fetchImpl: async () => { called = true; return json(500, { status: 'error' }); } });
  await new ClearanceReader(blockedLadder, m).read('https://example.com:8443/'); assert.equal(called, false);
  const r = await new ClearanceReader(blockedLadder, m).read('https://example.com/'); assert.ok(r.limitations.some(l => l.startsWith('byparr_clearance_unavailable')));
});
test('ClearanceReader: errors from ladder (e.g. blocked_url) propagate, byparr never called', async () => {
  let called = false; const m = new ClearanceManager({ policy: BP(), fetchImpl: async () => { called = true; return solved(); } });
  const bad = { read: async () => { throw Object.assign(Error('x'), { code: 'blocked_url' }); } };
  await assert.rejects(new ClearanceReader(bad, m).read('http://10.0.0.1/')); assert.equal(called, false);
});

// ---- google direct
const serpOk = json(200, { status: 'ok', results: [{ url: 'https://a.com/1', title: 'A', snippet: 's' }, { url: 'https://www.google.com/x', title: 'G' }, { url: 'https://a.com/1', title: 'dup' }, { url: 'javascript:1' }, { url: 'https://b.org/', title: 'B' }] });
test('google policy + cleanResults filters google/dupes/non-http and labels provenance', () => {
  assert.equal(googleDirectPolicy({}).minIntervalMs, 20000); assert.equal(googleDirectPolicy({ RESEARCH_GOOGLE_DIRECT_ENABLED: 'false' }), null);
  const r = cleanResults([{ url: 'https://a.com/1' }, { url: 'https://maps.google.com/' }, { url: 'https://a.com/1' }, { url: 'ftp://x' }, { url: 'https://b.org' }], 10);
  assert.deepEqual(r.map(x => x.url), ['https://a.com/1', 'https://b.org/']); assert.equal(r[0].engine, 'google_direct'); assert.equal(r[0].provenance, 'camoufox_browser');
});
test('google: ok, then rate limited within interval', async () => {
  let t = 1e12; const g = new GoogleDirectSearch({ policy: googleDirectPolicy({}), now: () => t, fetchImpl: async () => serpOk });
  const r = await g.search({ query: 'x' }); assert.equal(r.status, 'ok'); assert.equal(r.results.length, 2);
  assert.equal((await g.search({ query: 'y' })).status, 'rate_limited'); t += 20001; assert.equal((await g.search({ query: 'y' })).status, 'ok');
});
test('google: captcha -> cooldown; daily limit', async () => {
  let t = 1e12; const g = new GoogleDirectSearch({ policy: googleDirectPolicy({}), now: () => t, fetchImpl: async () => json(200, { status: 'captcha' }) });
  assert.equal((await g.search({ query: 'x' })).status, 'engine_blocked'); t += 30000; assert.equal((await g.search({ query: 'x' })).status, 'engine_cooldown');
  const g2 = new GoogleDirectSearch({ policy: googleDirectPolicy({ RESEARCH_GOOGLE_DIRECT_DAILY_LIMIT: '1', RESEARCH_GOOGLE_DIRECT_INTERVAL_MS: '5000' }), now: () => t, fetchImpl: async () => serpOk });
  await g2.search({ query: 'a' }); t += 6000; assert.equal((await g2.search({ query: 'b' })).status, 'daily_limit');
});
test('google: refusals in a row double the pause up to 20 hours, across a restart; a results page resets it', async () => {
  const H = 3600000, dir = mkdtempSync(join(tmpdir(), 'gd-')), stateFile = join(dir, 'direct.json');
  let t = 1e12, answer = { status: 'captcha' }, asked = 0;
  const make = (env = {}) => new GoogleDirectSearch({ policy: googleDirectPolicy(env), now: () => t, stateFile, fetchImpl: async () => { asked++; return answer === serpOk ? serpOk : json(200, answer); } });
  let g = make(); const pauses = [];
  for (let i = 0; i < 7; i++) {
    answer = { status: i % 2 ? 'challenge' : 'captcha' };
    const refused = await g.search({ query: 'q' + i }); assert.equal(refused.status, 'engine_blocked');
    const again = await g.search({ query: 'again' }); assert.equal(again.status, 'engine_cooldown'); pauses.push(again.retry_after_s / 3600);
    assert.equal(refused.retry_after_s, again.retry_after_s);   // the refusal itself already says when Google is asked again
    if (i === 2) g = make();   // a redeploy keeps the row
    t += again.retry_after_s * 1000 - 1000; assert.equal((await g.search({ query: 'early' })).status, 'engine_cooldown'); t += 2000;
  }
  assert.deepEqual(pauses, [1, 2, 4, 8, 16, 20, 20]); assert.equal(asked, 7); assert.equal(g.status().blocks_in_a_row, 7);
  answer = { status: 'failed' }; assert.equal((await g.search({ query: 'down' })).status, 'engine_unavailable'); assert.equal(g.status().blocks_in_a_row, 7); t += 21000;   // no answer says nothing about the block
  answer = serpOk; assert.equal((await g.search({ query: 'back' })).status, 'ok'); assert.equal(g.status().blocks_in_a_row, 0); assert.equal(make().status().blocks_in_a_row, 0); t += 21000;
  answer = { status: 'captcha' }; await g.search({ query: 'new' }); assert.equal((await g.search({ query: 'x' })).retry_after_s, 3600);
  assert.equal(g.status().cooldown_until, new Date(t + H).toISOString());
  rmSync(dir, { recursive: true, force: true });
});
test('google: every way Google refuses counts, in search and AI Mode, and an AI Mode answer ends the row', async () => {
  let t = 1e12, answer; const g = new GoogleDirectSearch({ policy: googleDirectPolicy({}), now: () => t, fetchImpl: async () => json(200, answer) });
  const page = { title: 'Google', path: '/search', challenge_text: true };
  const refusals = [['aiMode', { status: 'captcha' }], ['aiMode', { status: 'unrecognised_page', page }], ['search', { status: 'ok', html: '<html><body><div id="main"></div></body></html>', results: [], page }]];
  for (const [i, [how, a]] of refusals.entries()) {
    answer = a; const refused = await g[how]({ query: 'q' + i }); assert.equal(refused.status, 'engine_blocked', how + i); assert.equal(refused.retry_after_s, 3600 * 2 ** i, how + i); assert.equal(g.status().blocks_in_a_row, i + 1);
    const wait = (await g.search({ query: 'x' })).retry_after_s; assert.equal(wait, 3600 * 2 ** i); t += wait * 1000 + 1;
  }
  answer = { status: 'unrecognised_page', page: { ...page, challenge_text: false } }; assert.equal((await g.aiMode({ query: 'odd' })).status, 'engine_unavailable'); assert.equal(g.status().blocks_in_a_row, 3); t += 21000;
  answer = { status: 'ok', results: [], page }; await g.search({ query: 'no html' }); assert.equal(g.status().blocks_in_a_row, 3); t += 21000;
  answer = { status: 'ok', mode: 'ai_mode', html: readFileSync(new URL('./fixtures/answers/ai-mode-synthetic.html', import.meta.url), 'utf8') };
  assert.equal((await g.aiMode({ query: 'back' })).status, 'ok'); assert.equal(g.status().blocks_in_a_row, 0);
});
test('google: a configured pause above 20 hours is kept', async () => {
  const g = new GoogleDirectSearch({ policy: googleDirectPolicy({ RESEARCH_GOOGLE_DIRECT_COOLDOWN_MS: '86400000' }), now: () => 1e12, fetchImpl: async () => json(200, { status: 'captcha' }) });
  await g.search({ query: 'a' }); assert.equal((await g.search({ query: 'b' })).retry_after_s, 86400);
});
test('google: a damaged state file neither breaks the status nor pauses for more than a day', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gd-')), stateFile = join(dir, 'direct.json'), t = 1e12;
  for (const cooldownUntil of [1e300, t + 400 * 86400000]) {
    writeFileSync(stateFile, JSON.stringify({ cooldownUntil, blocksInARow: 'x' }));
    const s = new GoogleDirectSearch({ policy: googleDirectPolicy({}), now: () => t, stateFile }).status();
    assert.equal(s.cooldown_until, new Date(t + 86400000).toISOString()); assert.equal(s.blocks_in_a_row, 0);
  }
  rmSync(dir, { recursive: true, force: true });
});
test('google: captcha -> one byparr clearance -> retry with cookies succeeds, labelled', async () => {
  let t = 1e12, serpCalls = 0, lastSerp;
  const fetchImpl = async (u, o) => {
    if (u.endsWith('/v1')) return solved([{ name: 'SOCS', value: 'v', domain: '.google.com', expires: 4102444800 }]);
    serpCalls++; lastSerp = JSON.parse(o.body); return serpCalls === 1 ? json(200, { status: 'captcha' }) : serpOk;
  };
  const m = new ClearanceManager({ policy: BP(), now: () => t, fetchImpl });
  const g = new GoogleDirectSearch({ policy: googleDirectPolicy({}), clearance: m, now: () => t, fetchImpl });
  const r = await g.search({ query: 'x' }); assert.equal(r.status, 'ok'); assert.equal(r.clearance, 'byparr'); assert.equal(lastSerp.cookies[0].name, 'SOCS');
});
test('google: transport failure -> engine_unavailable, empty query invalid', async () => {
  const g = new GoogleDirectSearch({ policy: googleDirectPolicy({}), fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal((await g.search({ query: 'x' })).status, 'engine_unavailable'); assert.equal((await g.search({ query: ' ' })).status, 'invalid_arguments');
});
