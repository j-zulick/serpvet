// Fixes F1-F3 to the Jev second check (packet 2026-12-09-serpvet-02). No network: every request goes to a fake fetch.
// Only entry points that existed at a53793b are imported, so on that tree each test fails on what it checks, not on an import.
//   F1  answer-engine citation checks keep a scorer's "contradicted", which ranks below "unsupported"
//   F2  research_status.support_jev.since_start: what Jev did since the process started
//   F3  RESEARCH_SUPPORT_UNSURE_RANGE: the gateway decides which NLI results are unsure
import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join, dirname } from 'node:path'; import { fileURLToPath } from 'node:url';
import { checkCitations } from '../src/answers/check.mjs';
import { summarizeAnswers } from '../src/answers/answers.mjs';
import { createSupportScorer, supportPolicy, createJev } from '../src/citations/nli-service.mjs';
import { createPlatform } from '../src/platform.mjs';

const URL_ = 'https://openrouter.ai/api/alpha/decisions', MODEL = 'typesafe/jev-1.14', KEY = 'sk-or-v1-not-a-real-key-0000';
const NLI = 'http://nli.test:8795', LLM = 'http://llm.test/v1', NLI_METHOD = 'nli:m', JEV_METHOD = 'nli:m->jev:typesafe/jev-1.14';
const dir = () => mkdtempSync(join(tmpdir(), 'jevfix-'));
const off = (extra = {}) => ({ RESEARCH_SUPPORT_NLI_URL: NLI, OPENROUTER_API_KEY: KEY, RESEARCH_STATE_DIR: dir(), ...extra });
const on = (extra = {}) => off({ RESEARCH_SUPPORT_JEV_ENABLED: 'true', RESEARCH_SUPPORT_JEV_DAILY_USD: '1', ...extra });
const UNSURE = { verdict: 'unsupported', entail: 0.45, contradict: 0.1, needs_llm: true, model: 'm' };
const answer = (supports, contradicts, extra = {}) => ({ model: MODEL + '-20261014', answers: { supports: { type: 'noul', noul: supports }, contradicts: { type: 'noul', noul: contradicts } }, usage: { cost: 0.00002 }, ...extra });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
function net({ nli = UNSURE, jev = () => json(answer(0.9, 0.02)), llm = () => json({ choices: [{ message: { content: '{"verdict":"supported"}' } }] }) } = {}) {
  const f = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url) === NLI + '/score') { f.nli.push(body); return typeof nli === 'function' ? nli(body) : json(nli); }
    if (String(url) === URL_) { f.jev.push(body); return jev(body); }
    if (String(url) === LLM + '/chat/completions') { f.llm.push(body); return llm(body); }
    throw new Error('unexpected request to ' + url);
  };
  f.nli = []; f.jev = []; f.llm = []; return f;
}
const QUIET = { RESEARCH_CAMOUFOX_ENABLED: 'false', RESEARCH_PLANNER_ENABLED: 'false', RESEARCH_GOOGLE_DIRECT_ENABLED: 'false', RESEARCH_BYPARR_ENABLED: 'false', RESEARCH_FIRECRAWL_ENABLED: 'false' };
const fakeSearch = { status: () => ({}), close() {} };

// ---------- F1 ----------
const SAT_PAGE = 'Opening hours. The Corner Bakery is never open on Saturday mornings. We bake from Monday to Friday.';
const read = async url => ({ text: url.includes('hours') ? SAT_PAGE : 'Prices. A loaf costs four dollars and a dozen rolls cost six dollars at the counter.', content_hash: 'h' });

test('F1: a scorer\'s "contradicted" is kept, never replaced by word overlap ("open" vs "never open" on Saturday mornings)', async () => {
  const cite = [{ url: 'https://bakery.example/hours', claims: ['The Corner Bakery is open on Saturday mornings.'] }];
  const r = await checkCitations(cite, { read, score: async () => ({ verdict: 'contradicted', method: 'nli' }) });
  assert.equal(r.checked[0].verdict, 'contradicted'); assert.equal(r.checked[0].method, 'nli');
  assert.equal(r.summary.contradicted, 1); assert.equal(r.summary.supported, 0); assert.equal(r.summary.citation_fidelity, 0);
  // without a scorer, or when it can't decide, word overlap still decides (it reads this claim as supported)
  for (const score of [null, async () => ({ verdict: 'unreviewed', method: 'jev:x:cap' }), async () => { throw new Error('nli down'); }]) {
    const w = await checkCitations(cite, { read, score });
    assert.equal(w.checked[0].verdict, 'supported', 'overlap'); assert.equal(w.summary.contradicted, 0);
  }
});

test('F1: when picking a citation\'s best claim, contradicted ranks below unsupported, and both count as judged', async () => {
  const verdicts = { 'The Corner Bakery is open on Saturday mornings.': 'contradicted', 'The Corner Bakery bakes from Monday to Friday only.': 'unsupported' };
  const score = async ({ claim }) => ({ verdict: verdicts[claim] || 'supported', method: 'nli' });
  const cites = [
    { url: 'https://bakery.example/hours', claims: Object.keys(verdicts) },                                 // contradicted + unsupported -> unsupported
    { url: 'https://bakery.example/hours?2', claims: ['The Corner Bakery is open on Saturday mornings.'] },  // contradicted alone
    { url: 'https://bakery.example/prices', claims: ['A loaf costs four dollars.'] },                        // supported
  ];
  const r = await checkCitations(cites, { read, score });
  assert.deepEqual(r.checked.map(c => c.verdict), ['unsupported', 'contradicted', 'supported']);
  assert.equal(r.checked[0].claim, 'The Corner Bakery bakes from Monday to Friday only.');
  assert.deepEqual({ supported: r.summary.supported, unsupported: r.summary.unsupported, contradicted: r.summary.contradicted, citation_fidelity: r.summary.citation_fidelity },
    { supported: 1, unsupported: 1, contradicted: 1, citation_fidelity: 0.333 });
  // the answer-engine totals add them up too
  const s = summarizeAnswers([{ status: 'ok', citations: cites, check_summary: r.summary }]);
  assert.equal(s.contradicted, 1); assert.equal(s.citation_fidelity, 0.333);
});

// ---------- F2 ----------
const CLAIMS = { changed: 'The shop opens at nine.', agreed: 'The shop sells bread.', error: 'claim http 500', bad: 'claim bad answer', other: 'claim other model', both: 'claim both yes', partial: 'claim partial kept' };
const jevByClaim = body => {
  const c = body.state.claim;
  if (c === CLAIMS.agreed) return json(answer(0.1, 0.2));
  if (c === CLAIMS.error) return json({}, 500);
  if (c === CLAIMS.bad) return json(answer('0.9', 0.1));
  if (c === CLAIMS.other) return json(answer(0.9, 0.02, { model: 'typesafe/jev-1.15' }));
  if (c === CLAIMS.both) return json(answer(0.9, 0.9));
  if (c === CLAIMS.partial) return json(answer(0.2, 0.1));
  return json(answer(0.9, 0.02));
};
const zeroKept = { cap: 0, no_answer: 0, bad_answer: 0, other_model: 0, both: 0, partial_kept: 0, too_long: 0, nothing_to_check: 0, error: 0 };

test('F2: support_jev.since_start counts asks, saved answers, changed and agreed NLI verdicts, and each reason the NLI verdict was kept', async () => {
  const env = on(), f = net({ nli: b => json(b.claim === CLAIMS.partial ? { ...UNSURE, verdict: 'partial' } : UNSURE), jev: jevByClaim });
  const jev = createJev(env, { fetchImpl: f }), s = createSupportScorer(env, f, { jev }).scorer;
  const ask = (claim, passage = 'Doors open at 9 a.m. on weekdays.') => s({ claim, passage });
  assert.equal((await ask(CLAIMS.changed)).method, JEV_METHOD);
  assert.equal((await ask(CLAIMS.changed)).method, JEV_METHOD, 'the saved answer');
  assert.equal((await ask(CLAIMS.agreed)).verdict, 'unsupported');
  for (const c of [CLAIMS.error, CLAIMS.bad, CLAIMS.other, CLAIMS.both, CLAIMS.partial]) assert.equal((await ask(c)).method, NLI_METHOD, c);
  await ask('A claim with a long passage.', 'x'.repeat(4001));
  assert.equal(f.jev.length, 7, 'seven requests: the saved answer and the long passage made none');
  const want = { asked: 9, answered_from_cache: 1, changed_nli_verdict: 2, agreed_with_nli: 1, kept_nli: { ...zeroKept, no_answer: 1, bad_answer: 1, other_model: 1, both: 1, partial_kept: 1, too_long: 1 } };
  const st = jev.status();
  assert.deepEqual(st.since_start, want);
  assert.equal(st.since_start.asked, st.since_start.changed_nli_verdict + st.since_start.agreed_with_nli + Object.values(st.since_start.kept_nli).reduce((a, b) => a + b, 0), 'every ask ends one way');
  assert.equal(st.calls_today, 7); assert.ok(!JSON.stringify(st).includes(KEY));
});

test('F2: the cap is counted as a reason; the counts live in memory, so a restart starts at zero while the day\'s spend stays', async () => {
  const env = on({ RESEARCH_SUPPORT_JEV_DAILY_USD: '0.002' }), f = net({ jev: () => json(answer(0.9, 0.02, { usage: {} })) });   // no reported cost: the reserve stays charged
  const jev = createJev(env, { fetchImpl: f }), s = createSupportScorer(env, f, { jev }).scorer;
  await s({ claim: 'claim one', passage: 'p' }); await s({ claim: 'claim two', passage: 'p' });
  assert.deepEqual(jev.status().since_start, { asked: 2, answered_from_cache: 0, changed_nli_verdict: 1, agreed_with_nli: 0, kept_nli: { ...zeroKept, cap: 1 } });
  const again = createJev(env, { fetchImpl: net() });
  assert.deepEqual(again.status().since_start, { asked: 0, answered_from_cache: 0, changed_nli_verdict: 0, agreed_with_nli: 0, kept_nli: zeroKept });
  assert.equal(again.status().calls_today, 1, 'the budget file is kept across restarts');
});

test('F2: research_status shows since_start through the platform, and nothing when Jev is off', async () => {
  const real = globalThis.fetch, f = net(); globalThis.fetch = f;
  try {
    const p = createPlatform({ ...QUIET, ...on() }, { searchService: fakeSearch });
    const st = await p.call('c1', 'research_status', {}); p.close();
    assert.deepEqual(st.support_jev.since_start, { asked: 0, answered_from_cache: 0, changed_nli_verdict: 0, agreed_with_nli: 0, kept_nli: zeroKept });
    const o = createPlatform({ ...QUIET, ...off() }, { searchService: fakeSearch }); assert.equal('support_jev' in await o.call('c1', 'research_status', {}), false); o.close();
  } finally { globalThis.fetch = real; }
});

// ---------- F3 ----------
// a fresh state folder each time, so no answer is reused from the saved ones
const asked = async (env, nli) => { const f = net({ nli }); await createSupportScorer({ ...env, RESEARCH_STATE_DIR: dir() }, f).scorer({ claim: 'The shop opens at nine.', passage: 'Doors open at 9 a.m.' }); return f.jev.length === 1; };

test('F3: with RESEARCH_SUPPORT_UNSURE_RANGE set, the gateway decides "unsure" from entail, contradict and parts, as nli_scorer.py does', async () => {
  const env = on({ RESEARCH_SUPPORT_UNSURE_RANGE: '0.30,0.70' });
  const r = (o, needs_llm) => ({ verdict: 'unsupported', entail: 0.1, contradict: 0.05, parts: [], model: 'm', needs_llm, ...o });
  const cases = [
    ['entail in range, service says sure', r({ entail: 0.45 }, false), true],
    ['contradict in range', r({ contradict: 0.6 }, false), true],
    ['low edge counts', r({ entail: 0.3 }, false), true], ['high edge counts', r({ entail: 0.7 }, false), true],
    ['just above', r({ entail: 0.7001, verdict: 'supported' }, false), false], ['just below', r({ entail: 0.2999 }, false), false],
    ['sure, service says unsure', r({ entail: 0.95, verdict: 'supported' }, true), false],
    ['max(e, c) decides: high contradiction', r({ entail: 0.5, contradict: 0.9, verdict: 'contradicted' }, true), false],
    ['partial with a part in range', r({ verdict: 'partial', entail: 0.2, parts: [{ entail: 0.8, contradict: 0 }, { entail: 0.5, contradict: 0 }] }, false), true],
    ['partial with no part in range', r({ verdict: 'partial', entail: 0.2, parts: [{ entail: 0.8, contradict: 0 }, { entail: 0.1, contradict: 0 }] }, true), false],
    ['parts in range do not count unless partial', r({ entail: 0.2, parts: [{ entail: 0.5, contradict: 0 }] }, false), false],
    ['an older service without scores: its own flag', { verdict: 'unsupported', needs_llm: true, model: 'm' }, true],
  ];
  for (const [name, nli, want] of cases) assert.equal(await asked(env, nli), want, name);
  // the same range drives the local-LLM tie-break when that is the second step
  const f = net({ nli: r({ entail: 0.5 }, false) });
  const llm = createSupportScorer(off({ RESEARCH_SUPPORT_LLM_URL: LLM, RESEARCH_SUPPORT_LLM_MODEL: 'q', RESEARCH_SUPPORT_UNSURE_RANGE: '0.3,0.7' }), f).scorer;
  assert.equal((await llm({ claim: 'c', passage: 'p' })).method, 'nli:m->llm:q'); assert.equal(f.llm.length, 1);
});

test('F3: unset or empty, the service\'s needs_llm decides exactly as before; the summary shows the range only when set', async () => {
  for (const v of [undefined, '', '  ']) {
    const env = on({ RESEARCH_SUPPORT_UNSURE_RANGE: v });
    assert.equal(await asked(env, { ...UNSURE, entail: 0.45, needs_llm: false }), false, 'in range but the service is sure');
    assert.equal(await asked(env, { ...UNSURE, entail: 0.95, needs_llm: true }), true, 'out of range but the service is unsure');
    assert.deepEqual(createSupportScorer(env, net()).summary, { nli: true, llm_tiebreak: null, jev: MODEL });
    assert.equal('unsureRange' in supportPolicy(env), false);
  }
  const set = on({ RESEARCH_SUPPORT_UNSURE_RANGE: ' 0.25 , 0.75 ' });
  assert.deepEqual(supportPolicy(set).unsureRange, [0.25, 0.75]);
  assert.deepEqual(createSupportScorer(set, net()).summary, { nli: true, llm_tiebreak: null, jev: MODEL, unsure_range: [0.25, 0.75] });
  assert.deepEqual(createSupportScorer(off({ RESEARCH_SUPPORT_UNSURE_RANGE: '0.3,0.7' }), net()).summary, { nli: true, llm_tiebreak: null, unsure_range: [0.3, 0.7] });
});

test('F3: an invalid range, or a range without the NLI service, refuses to start like the other support settings', () => {
  for (const v of ['0.7,0.3', 'a,b', '0.5', '0.3,0.7,0.9', '-0.1,0.5', '0.3,1.2', 'NaN,0.5', '1e-1,0.5', '0.3;0.7', ',']) {
    assert.throws(() => supportPolicy(on({ RESEARCH_SUPPORT_UNSURE_RANGE: v })), /^Error: invalid_support_configuration$/, v);
    assert.throws(() => createPlatform({ ...QUIET, ...off({ RESEARCH_SUPPORT_UNSURE_RANGE: v }) }, { searchService: fakeSearch }), /^Error: invalid_support_configuration$/, 'the gateway does not start: ' + v);
  }
  assert.throws(() => supportPolicy({ RESEARCH_SUPPORT_UNSURE_RANGE: '0.3,0.7' }), /^Error: invalid_support_configuration$/, 'no NLI service');
  assert.throws(() => supportPolicy({ RESEARCH_SUPPORT_LLM_URL: LLM, RESEARCH_SUPPORT_LLM_MODEL: 'q', RESEARCH_SUPPORT_UNSURE_RANGE: '0.3,0.7' }), /^Error: invalid_support_configuration$/, 'the local LLM alone');
});

test('F3: the Komodo stack and the example settings pass the range through, empty by default', () => {
  const deploy = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'deploy');
  const stack = readFileSync(join(deploy, 'komodo', 'serpvet.stack.yaml'), 'utf8'), example = readFileSync(join(deploy, '.env.example'), 'utf8');
  assert.ok(stack.includes('      RESEARCH_SUPPORT_UNSURE_RANGE: ${RESEARCH_SUPPORT_UNSURE_RANGE:-}'));
  assert.match(example, /^# RESEARCH_SUPPORT_UNSURE_RANGE=0\.30,0\.70$/m);
  assert.equal('unsureRange' in supportPolicy(off({ RESEARCH_SUPPORT_UNSURE_RANGE: '' })), false, 'what the stack passes when nothing is set');
});
