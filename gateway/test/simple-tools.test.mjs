import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { z } from 'zod';
import { createResearchJobs } from '../src/research-jobs/jobs.mjs';
import { simpleSchemas, createSimpleTools, simpleDescriptions } from '../src/simple-tools.mjs';
import { toolSchemas, descriptions } from '../src/platform.mjs';
import { PRESETS } from '../bin/clients.mjs';

const S = simpleSchemas(z);
function fake(responses) {
  const calls = [];
  const call = async (id, name, args) => { calls.push({ name, args }); const r = responses[name]; return typeof r === 'function' ? r(args, calls) : r; };
  return { calls, tools: createSimpleTools({ call, sleep: async () => {}, now: (() => { let t = 0; return () => (t += 1000); })() }) };
}
const COMPARE = { status: 'ok', google: { status: 'ok', provider: 'browser', left_out: { ai_overview: 1, ad: 2 } }, others: { engines: ['bing', 'brave'] }, summary: { both: 1 },
  results: [
    { url: 'https://docs.python.org/3/a.pdf', title: 'Docs PDF', snippet: 's', google_rank: 1, ranks: { bing: 2 }, agreement: 'both' },
    { url: 'https://blog.example.com/x', title: 'Blog', google_rank: 2, ranks: {}, agreement: 'google_only' },
    { url: 'https://www.python.org/b.pdf', title: 'Python PDF', ranks: { brave: 1 }, agreement: 'others_only' },
  ] };

test('five simple tools are registered with schemas and descriptions; "simple" preset grants exactly them', () => {
  for (const t of ['search', 'read', 'research', 'verify', 'status']) { assert.ok(toolSchemas[t], t); assert.equal(descriptions[t], simpleDescriptions[t]); }
  assert.deepEqual(PRESETS.simple, ['search', 'read', 'research', 'verify', 'status']);
});

test('search (both): one list with Google rank beside other ranks; operators added; site / exclude / filetype also post-filtered', async () => {
  const { calls, tools } = fake({ compare_search: COMPARE });
  const a = S.search.parse({ query: 'free threading', site: 'python.org', exclude_sites: ['blog.example.com'], filetype: 'pdf', safe: 'strict', time_range: 'week' });
  const r = await tools.handle('c', 'search', a);
  assert.equal(calls[0].name, 'compare_search');
  assert.equal(calls[0].args.query, 'free threading site:python.org -site:blog.example.com filetype:pdf');
  assert.deepEqual([calls[0].args.safesearch, calls[0].args.time_range], ['2', 'week']);
  assert.deepEqual(r.results.map(x => x.title), ['Docs PDF', 'Python PDF'], 'subdomains of the site kept; excluded site and non-PDF dropped');
  assert.deepEqual(r.results[0], { rank: 1, title: 'Docs PDF', url: 'https://docs.python.org/3/a.pdf', snippet: 's', google_rank: 1, other_ranks: { bing: 2 }, found_by: ['google', 'bing'], agreement: 'both' });
  assert.deepEqual(r.left_out, { ai_overview: 1, ad: 2 });
  assert.equal(r.google.provider, 'browser');
});

test('search (google / open): routed to the right tool, same result shape', async () => {
  const { calls, tools } = fake({
    google_search: { status: 'ok', provider: 'serper', results: [{ rank: 1, url: 'https://a.example/', title: 'A', snippet: 'x', google_url: 'https://www.google.com/url?q=https://a.example/' }], left_out: { aiOverview: 1 } },
    research_search: { status: 'ok', results: [
      { url: 'https://b.example/', title: 'B', content: 'y', engines: ['bing'], ranking: { observations: [{ engine: 'bing', rank: 1 }, { engine: 'google cse', rank: 3 }] } },
      { url: 'http://www.b.example', title: 'B dup', engines: ['brave'] },
    ] },
  });
  const g = await tools.handle('c', 'search', S.search.parse({ query: 'q q', sources: 'google', safe: 'off' }));
  assert.equal(calls[0].args.safe, 'off'); assert.equal(g.results[0].google_rank, 1); assert.match(g.results[0].google_url, /google\.com\/url/); assert.equal(g.google.provider, 'serper');
  const o = await tools.handle('c', 'search', S.search.parse({ query: 'q q', sources: 'open', time_range: 'week' }));
  assert.equal(calls[1].name, 'research_search'); assert.equal(calls[1].args.time_range, 'month');
  assert.equal(o.results.length, 1, 'same page spelled twice is one result');
  assert.deepEqual(o.results[0].other_ranks, { bing: 1 }, 'Google-family engines are not "open" engines');
});

test('research: starts, waits, returns a compact cited answer; or returns job_id when it takes longer; collects later', async () => {
  let polls = 0;
  const report = { status: 'ok', report_sha256: 'abc', report: { job_id: 'rj_' + 'a'.repeat(24), objective: 'Q?', summary: 'S', gaps: [], contradictions: [], limitations: ['L'],
    sources: [{ source_id: 'S1', url: 'https://peps.python.org/pep-0779/', title: 'PEP 779', captured_at: 't' }],
    findings: [{ claim: 'C', citations: [{ source_id: 'S1', url: 'https://peps.python.org/pep-0779/', quote: 'exact quote here', semantic_support: { label: 'supported' } }] }] } };
  const { calls, tools } = fake({ research_start: { status: 'queued', job_id: 'rj_' + 'a'.repeat(24) }, research_progress: () => ({ status: 'ok', state: 'running', report_ready: ++polls >= 3 }), research_report: report });
  const r = await tools.handle('c', 'research', S.research.parse({ question: 'What changed in PEP 779?', depth: 3 }));
  assert.equal(calls[0].args.depth, 3); assert.equal(r.status, 'ok'); assert.equal(r.summary, 'S');
  assert.deepEqual(r.findings[0], { claim: 'C', citations: [{ source_id: 'S1', url: 'https://peps.python.org/pep-0779/', quote: 'exact quote here', support: 'supported' }] });
  assert.equal(r.sources.S1.title, 'PEP 779');
  const slow = fake({ research_start: { status: 'queued', job_id: 'rj_' + 'b'.repeat(24) }, research_progress: { status: 'ok', state: 'running', report_ready: false, elapsed_seconds: 9 } });
  const s = await slow.tools.handle('c', 'research', S.research.parse({ question: 'A longer question', wait_seconds: 0 }));
  assert.deepEqual([s.status, s.job_id], ['running', 'rj_' + 'b'.repeat(24)]);
  const later = fake({ research_progress: { status: 'ok', report_ready: true }, research_report: report });
  const l = await later.tools.handle('c', 'research', S.research.parse({ question: 'ignored when job_id', job_id: 'rj_' + 'a'.repeat(24) }));
  assert.equal(l.status, 'ok'); assert.ok(!later.calls.some(c => c.name === 'research_start'));
  const failed = fake({ research_start: { status: 'queued', job_id: 'rj_' + 'c'.repeat(24) }, research_progress: { status: 'ok', state: 'failed', stop_reason: 'budget' } });
  assert.equal((await failed.tools.handle('c', 'research', S.research.parse({ question: 'q that fails' }))).status, 'failed');
});

test('research: a report that cannot be fetched or has no findings list is an error, never ok with nothing found', async () => {
  const id = 'rj_' + 'd'.repeat(24), ready = { status: 'ok', report_ready: true };
  const collect = report => fake({ research_progress: ready, research_report: report }).tools.handle('c', 'research', S.research.parse({ question: 'collect it', job_id: id }));
  assert.deepEqual(await collect({ status: 'report_tampered', error: true, message: 'm', job_id: undefined }), { status: 'report_tampered', error: true, message: 'm', job_id: id });
  for (const bad of [undefined, {}, { status: 'ok' }, { status: 'ok', report: null }, { status: 'ok', report: { job_id: id, objective: 'Q?' } }]) {
    const r = await collect(bad);
    assert.deepEqual([r.status, r.error, r.job_id], ['invalid_report', true, id]);
    assert.equal('findings' in r, false);
  }
  const none = await collect({ status: 'ok', report_sha256: 'abc', report: { job_id: id, objective: 'Q?', findings: [] } });
  assert.deepEqual([none.status, none.findings, none.error], ['ok', [], undefined], 'a finished report that found nothing is still ok');
});

test('research: a job that failed or was cancelled says so, using the real job service', async () => {
  const run = async ({ search, read }) => {
    let jobs;
    const call = async (c, n, a, s) => {
      if (n === 'plan_research') return { status: 'ok', planner: 'l', queries: ['q'], limitations: [] };
      if (n === 'research_search') return search;
      if (n === 'read_page') return read(s);
      return jobs.handle(c, n, a);
    };
    jobs = createResearchJobs({ env: {}, call, stateDir: mkdtempSync(join(tmpdir(), 'simple-research-')) });
    return { jobs, tools: createSimpleTools({ call, sleep: () => new Promise(r => setTimeout(r, 10)) }) };
  };
  const ask = (t, o = {}) => t.handle('c', 'research', S.research.parse({ question: 'what is the throughput', wait_seconds: 20, ...o }));
  const empty = await run({ search: { status: 'ok', results: [] }, read: () => ({ status: 'failed', error: true }) });
  const f = await ask(empty.tools);
  assert.deepEqual([f.status, f.stop_reason, f.findings], ['failed', 'no_readable_sources', []]);
  const hang = await run({ search: { status: 'ok', results: [{ url: 'https://ex.example.com/a', title: 'T', engines: ['brave'] }] },
    read: s => new Promise((_, no) => s.addEventListener('abort', () => no(Object.assign(Error('aborted'), { name: 'AbortError' })), { once: true })) });
  const started = await ask(hang.tools, { wait_seconds: 0 });
  await new Promise(r => setTimeout(r, 100));
  await hang.jobs.handle('c', 'research_cancel', { job_id: started.job_id });
  await hang.jobs.wait(started.job_id);
  const c = await ask(hang.tools, { job_id: started.job_id });
  assert.deepEqual([c.status, c.stop_reason, c.job_id], ['cancelled', 'cancelled', started.job_id]);
});

test('read, verify, status map to the detailed tools', async () => {
  const { calls, tools } = fake({ read_page: { status: 'ok', text: 'T' }, verify_citation: { status: 'ok' }, research_status: { status: 'ok', version: '1.2.0', search: { engines: ['bing'] }, page_formats: ['html'], firecrawl: { enabled: true }, camoufox: { enabled: true }, research_jobs: { enabled: true }, model_mode: 'local', google: { cache_entries: 2, providers: { browser: { configured: true, used_today: 3, daily_limit: 100 }, serper: { configured: false } } } } });
  assert.equal((await tools.handle('c', 'read', S.read.parse({ url: 'https://a.example' }))).text, 'T');
  assert.deepEqual(calls[0], { name: 'read_page', args: { url: 'https://a.example', max_chars: 6000, start_char: 0 } });
  await tools.handle('c', 'verify', S.verify.parse({ job_id: 'rj_' + 'a'.repeat(24), source_id: 'S1', quote: 'twelve chars ok' }));
  assert.equal(calls[1].args.check_live, true, 'verify checks the live page by default');
  const st = await tools.handle('c', 'status', {});
  assert.deepEqual(st.google, { providers: { browser: { used_today: 3, daily_limit: 100 } }, cached_queries: 2 });
  assert.deepEqual([st.reading.firecrawl, st.research.enabled, st.research.model], [true, true, 'local']);
});

test('schemas reject bad filters', () => {
  assert.throws(() => S.search.parse({ query: 'x' }));
  assert.throws(() => S.search.parse({ query: 'ok ok', site: 'not a domain' }));
  assert.throws(() => S.search.parse({ query: 'ok ok', filetype: 'exe' }));
  assert.throws(() => S.research.parse({ question: 'long enough', wait_seconds: 999 }));
});
