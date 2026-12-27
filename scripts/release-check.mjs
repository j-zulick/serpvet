#!/usr/bin/env node
// Release gate: run before tagging any version. Exits 1 on the first list of problems.
//   node scripts/release-check.mjs               static checks (docs, versions, links, engines, private details)
//   node scripts/release-check.mjs --run-tests   also runs the gateway suite: 0 failed, 0 skipped, count = README
//   node scripts/release-check.mjs --run-tests --write-count   the same, and first corrects that count in the README when the
//                                                suite passed with 0 failed and 0 skipped (not in CI)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const problems = [], ok = [];
const check = (cond, pass, fail) => (cond ? ok.push(pass) : problems.push(fail));
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

const writeCount = process.argv.includes('--write-count');
if (writeCount && (process.env.GITHUB_ACTIONS === 'true' || !process.argv.includes('--run-tests'))) {
  console.error('--write-count works only together with --run-tests, and not in GitHub Actions.'); process.exit(2);
}

// 1. Node 24
const major = Number(process.versions.node.split('.')[0]);
check(major >= 24, `node ${process.versions.node}`, `run with Node 24+ (this is ${process.versions.node})`);
check(existsSync(join(root, '.nvmrc')) && read('.nvmrc').trim() === '24', '.nvmrc = 24', '.nvmrc must contain 24');
const gw = JSON.parse(read('gateway/package.json')), app = JSON.parse(read('app/package.json'));
check(/>=\s*24/.test(gw.engines?.node || ''), 'gateway engines node >=24', 'gateway/package.json engines.node must be >=24');

// 2. One version everywhere
// CHANGELOG follows Keep a Changelog: the first entry under [Unreleased] is "## [X.Y.Z] - YYYY-MM-DD".
const top = /^## \[(\d+\.\d+\.\d+(?:-rc\.\d+)?)\] - \d{4}-\d{2}-\d{2}$/m.exec(read('CHANGELOG.md'))?.[1];
check(top && gw.version === top && app.version === top, `version ${top} (CHANGELOG, gateway, app)`,
  `versions differ: CHANGELOG ${top}, gateway ${gw.version}, app ${app.version}`);

// 2b. A new release names its milestone and its live evidence (docs/release-evidence/X.Y.Z.md)
const { checkEvidence, splitEvidence } = await import('./release-evidence.mjs');
const evFile = `docs/release-evidence/${top}.md`;
const ev = splitEvidence(checkEvidence(top, existsSync(join(root, evFile)) ? read(evFile) : undefined));
const warnings = ev.warn;
check(ev.fail.length === 0, `release evidence for ${top} (or not required)${ev.warn.length ? ', Result pending on a draft pull request' : ''}`, ev.fail.join('; '));

// 3. Required docs
for (const f of ['README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE', 'SECURITY.md', 'docs/ARCHITECTURE.md', 'docs/CONTRIBUTIONS.md'])
  check(existsSync(join(root, f)), `has ${f}`, `missing ${f}`);

// 4. Every relative Markdown link resolves
const mdFiles = tracked.filter(f => f.endsWith('.md'));
let links = 0;
for (const f of mdFiles) {
  for (const m of read(f).matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)|<img[^>]+src="([^"]+)"/g)) {
    const target = (m[1] || m[2]).split('#')[0];
    if (!target || /^[a-z]+:/i.test(target)) continue;
    links++;
    const p = target.startsWith('/') ? join(root, target) : join(root, dirname(f), target);
    if (!existsSync(p)) problems.push(`${f}: broken link ${target}`);
  }
}
ok.push(`${links} relative links checked`);

// 5. Default engines are ones verified to work (a search route that no longer works is never shipped)
// yahoo: tested from the live server on 30 Nov 2026 (docs/SEARCH.md, "Open engines, tested from the server").
const VERIFIED = new Set(['brave', 'bing', 'yahoo', 'duckduckgo', 'google', 'google_direct', 'duckduckgo_direct', 'yacy', 'wikipedia', 'arxiv', 'semantic scholar']);
const envEngines = (/^RESEARCH_ENGINES=(.*)$/m.exec(read('deploy/.env.example'))?.[1] || '').split(',').map(s => s.trim()).filter(Boolean);
const keepOnly = (/keep_only:\s*\[([^\]]*)\]/.exec(read('deploy/searxng/settings.yml'))?.[1] || '').split(',').map(s => s.trim()).filter(Boolean);
const unverified = [...envEngines, ...keepOnly].filter(e => !VERIFIED.has(e));
check(unverified.length === 0, `default engines verified (${[...new Set([...envEngines, ...keepOnly])].join(', ')})`, `unverified default engines: ${unverified.join(', ')}`);

// 6. No private hosts, addresses or excluded names in any tracked file. The list is kept as truncated SHA-256
//    hashes so this script does not itself publish what it looks for. Add one with:
//    node -e "console.log(require('crypto').createHash('sha256').update('term').digest('hex').slice(0,16))"
const PRIVATE_HASHES = new Set([
  '540ccb96e9f505a1', 'e4277f546682945c', '9d0bebc10593877a', '3f778eed441cc73a', '66394503a090aa0c', 'a5f3e12a767f8bbe',
  'f40003343aa18661', '35286e6a3672a11b', '0679a3e43295f125', '6edfdc067ab22831', 'ba5ac26d3b8e8429', '26a05696580846bd',
  'd01f059d12cf4495',
]);
const h16 = t => createHash('sha256').update(t).digest('hex').slice(0, 16);
const PRIVATE_PATHS = [/\/Users\/[a-z][\w.-]*\//i, /\/home\/(?!node\b|runner\b|user\b)[a-z][\w-]*\//];
let scanned = 0;
for (const f of tracked) {
  if (/\.(png|gif|jpe?g|gz|ico|woff2?|tar)$/.test(f)) continue;
  let text; try { text = read(f); } catch { continue; }
  scanned++;
  const hits = new Set();
  for (const tok of text.toLowerCase().match(/[a-z0-9][a-z0-9.-]*[a-z0-9]/g) || []) {
    // the token, every dotted suffix (sub.example.com -> example.com) and every dot- or dash-separated word
    const parts = tok.split('.'), cands = [tok, ...parts.map((_, i) => parts.slice(i).join('.')), ...tok.split(/[.-]/)];
    if (cands.some(c => PRIVATE_HASHES.has(h16(c)))) hits.add('a private name or address');
  }
  // container images legitimately use /home/<service-user>; personal paths are checked everywhere else
  for (const re of PRIVATE_PATHS) if (!(/(^|\/)Dockerfile$/.test(f) && re.source.includes('home')) && re.test(text)) hits.add('a personal file path');
  for (const h of hits) problems.push(`${f}: contains ${h}`);
}
ok.push(`${scanned} files scanned for private details`);

// 7. README: TL;DR first, nothing advertised that isn't in this release, test count stated
const readme = read('README.md');
check(/^## (.+)$/m.exec(readme)?.[1] === 'TL;DR', 'README opens with TL;DR', 'README: the first section must be "## TL;DR"');
const unfinished = readme.match(/\b(next release|next step|coming soon|TODO|TBD|WIP|not yet wired)\b/gi);
check(!unfinished, 'README advertises only shipped work', `README mentions unfinished work: ${[...new Set(unfinished || [])].join(', ')}`);
for (const s of ['## Limitations', '## My role and AI assistance']) check(readme.includes(s), `README has ${s}`, `README missing "${s}"`);
const row = readme.split('\n').find(l => l.startsWith('| Gateway test suite'));
const stated = row && /\|\s*(\d+)\s*\/\s*(\d+)\s*\|\s*$/.exec(row);
check(stated && stated[1] === stated[2], `README states gateway tests ${stated?.[1]} / ${stated?.[2]}`, 'README: gateway test row must read "N / N"');

// 7b. MCP tool count in the README and badge matches the gateway's tool list
try {
  // The README advertises the core tools; the older names are aliases and are counted separately.
  const { toolSchemas, HTTP_ONLY_TOOLS = new Set(), CORE_TOOLS } = await import(join(root, 'gateway/src/platform.mjs'));
  const n = CORE_TOOLS.length;
  const aliases = Object.keys(toolSchemas).filter(t => !HTTP_ONLY_TOOLS.has(t) && !CORE_TOOLS.includes(t)).length;
  const said = /any MCP client can call the same (\d+) tools/.exec(readme)?.[1], badge = /MCP-(\d+)%20tools/.exec(readme)?.[1];
  const saidAliases = /The (\d+) older tool names/.exec(readme)?.[1];
  check(Number(said) === n && Number(badge) === n, `README and badge say ${n} tools`, `gateway has ${n} core tools; README says ${said}, badge says ${badge}`);
  check(Number(saidAliases) === aliases, `README says ${aliases} older tool names`, `gateway keeps ${aliases} older tool names as aliases; README says ${saidAliases}`);
} catch (e) { problems.push(`could not load the tool list (run pnpm install in gateway/): ${e.code || e.message}`); }

// 8. Optional: run the suite and compare with the README
if (process.argv.includes('--run-tests')) {
  let out = '';
  try { out = execFileSync(process.execPath, ['--test', 'test/*.test.mjs'], { cwd: join(root, 'gateway'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const n = k => Number(new RegExp(`^ℹ ${k} (\\d+)`, 'm').exec(out)?.[1] ?? NaN);
  const [tests, fail, skipped] = [n('tests'), n('fail'), n('skipped')];
  check(fail === 0 && skipped === 0, `gateway suite ${tests} tests, 0 failed, 0 skipped`, `gateway suite: ${fail} failed, ${skipped} skipped (both must be 0)`);
  // name what failed or was skipped, so a CI log is enough to act on
  const named = new Set();
  for (const m of out.matchAll(/^\s*✖ (.+?) \([\d.]+m?s\)/gm)) named.add(`  failed: ${m[1]}`);
  for (const m of out.matchAll(/^\s*﹣ (.+?) \([\d.]+m?s\)(?: # (.*))?$/gm)) named.add(`  skipped: ${m[1]}${m[2] ? ' (' + m[2] + ')' : ''}`);
  problems.push(...named);
  if (writeCount && stated && stated[1] === stated[2] && fail === 0 && skipped === 0 && tests > 0 && Number(stated[1]) !== tests) {
    writeFileSync(join(root, 'README.md'), readme.replace(row, () => row.slice(0, stated.index) + `| ${tests} / ${tests} |`));
    ok.push(`README test count corrected from ${stated[1]} to ${tests}`); stated[1] = String(tests);
  }
  check(stated && Number(stated[1]) === tests, 'README test count matches the suite', `README says ${stated?.[1]} gateway tests, the suite has ${tests}`);
}

for (const line of ok) console.log('ok  ' + line);
for (const line of warnings) console.log('WARN ' + line);
for (const line of problems) console.log('FAIL ' + line);
console.log(problems.length ? `\n${problems.length} problem(s). Not ready to tag.` : '\nAll release checks passed.');
process.exit(problems.length ? 1 : 0);
