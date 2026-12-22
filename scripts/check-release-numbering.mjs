#!/usr/bin/env node
// Release numbering check: one Semantic Versioning scheme across version fields, CHANGELOG and tags.
// Usage: node scripts/check-release-numbering.mjs [--root DIR] [--next X.Y.Z] [--tags]
//   --next X.Y.Z  the version about to be released (must be free and higher than every existing tag)
//   --tags        also check the repository's tags (run it in the repo being released)
// Exit 0 when every check passes. Exit 1 when a check fails or cannot run: unknown counts as failed.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;
const HEADING = /^## \[((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.(?:0|[1-9]\d*))?)\] - (\d{4}-\d{2}-\d{2})$/;
const SKIP = new Set(['node_modules', '.git', 'vendor', 'dist', 'build', '.venv', 'fixtures']);
const argv = process.argv.slice(2);
const opt = n => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const root = opt('--root') || process.cwd();
const next = opt('--next');
let failed = 0;
const ok = m => console.log(`✅ ${m}`);
const bad = m => { failed += 1; console.log(`❌ ${m}`); };
const parts = v => { const m = SEMVER.exec(v); return m && [+m[1], +m[2], +m[3], m[4] === undefined ? Infinity : +m[4]]; };
const cmp = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 4; i += 1) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (['package.json', 'pyproject.toml', 'CITATION.cff', 'version.mjs', '__init__.py', 'server.json'].includes(name)) out.push(p);
  }
  return out;
}
function versionIn(file, text) {
  if (file.endsWith('package.json')) { const j = JSON.parse(text); return j.version ?? null; }
  if (file.endsWith('server.json')) {   // MCP Registry metadata: its version and every image tag must match the release
    const j = JSON.parse(text); const tags = (j.packages || []).map(p => String(p.identifier || '').split(':').pop());
    return tags.every(t => t === j.version) ? j.version ?? null : `${j.version} (image tags: ${tags.join(', ')})`;
  }
  if (file.endsWith('pyproject.toml')) return (text.match(/^version\s*=\s*"([^"]+)"/m) || [])[1] ?? null;
  if (file.endsWith('CITATION.cff')) return (text.match(/^version:\s*"?([^"\s]+)"?\s*$/m) || [])[1] ?? null;
  if (file.endsWith('__init__.py')) return (text.match(/__version__\s*=\s*["']([^"']+)["']/) || [])[1] ?? null;
  return (text.match(/VERSION\s*=\s*['"]([^'"]+)['"]/) || [])[1] ?? null;
}

// 1. Every version field is valid SemVer and they all agree.
const fields = [];
for (const f of walk(root)) {
  try { const v = versionIn(f, readFileSync(f, 'utf8')); if (v !== null) fields.push({ file: relative(root, f), v }); }
  catch (e) { bad(`${relative(root, f)}: cannot read (${e.message})`); }
}
if (!fields.length) bad('no version fields found');
for (const x of fields) if (!SEMVER.test(x.v)) bad(`${x.file}: "${x.v}" is not MAJOR.MINOR.PATCH (optionally -rc.N)`);
const distinct = [...new Set(fields.map(x => x.v))];
if (distinct.length === 1) ok(`version fields agree: ${distinct[0]} (${fields.length} files)`);
else if (distinct.length > 1) bad(`version fields disagree: ${fields.map(x => `${x.file}=${x.v}`).join(', ')}`);
const version = next || distinct[0];
if (next && distinct.length === 1 && distinct[0] !== next) bad(`--next ${next} but the files say ${distinct[0]}; bump every field first`);

// 1b. Every SerpVet image a Komodo stack deploys is pinned to the version itself, so no service (for example a
// profile-gated one) is left on an older image that lacks the release's code.
try {
  const dir = join(root, 'deploy', 'komodo');
  const stacks = existsSync(dir) ? readdirSync(dir).filter(n => /\.ya?ml$/.test(n)) : [];
  const stale = [];
  let pinned = 0;
  for (const n of stacks) {
    for (const m of readFileSync(join(dir, n), 'utf8').matchAll(/^\s*image:\s*\S*\/(serpvet-[a-z0-9-]+):([^\s"'#]+)/gm)) {
      pinned += 1;
      if (version && m[2] !== version) stale.push(`${n} ${m[1]}:${m[2]}`);
    }
  }
  if (stale.length) bad(`stack images not on ${version}: ${stale.join(', ')}`);
  else if (pinned) ok(`stack images pinned to ${version} (${pinned} in deploy/komodo)`);
} catch (e) { bad(`deploy/komodo: cannot read (${e.message})`); }

// 2. CHANGELOG top entry is "## [X.Y.Z] - YYYY-MM-DD" and matches the version.
try {
  const top = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').split('\n').find(l => l.startsWith('## ') && !/^## \[Unreleased\]/i.test(l));
  const m = top && HEADING.exec(top.trim());
  if (!m) bad(`CHANGELOG.md top entry "${top ?? '(none)'}" is not "## [X.Y.Z] - YYYY-MM-DD"`);
  else if (version && m[1] !== version) bad(`CHANGELOG.md top entry is ${m[1]}, expected ${version}`);
  else ok(`CHANGELOG.md top entry: [${m[1]}] - ${m[2]}`);
} catch (e) { bad(`CHANGELOG.md: cannot read (${e.message})`); }

// 2b. tag-on-merge reads the newest version with its own grep pattern: it must pick the same entry (rc included),
// or merging tags nothing while the stack already points at images that were never built.
for (const wf of ['.github/workflows/tag-on-merge.yml', 'ops/github/tag-on-merge.yml']) {
  if (!existsSync(join(root, wf))) continue;
  const pat = (readFileSync(join(root, wf), 'utf8').match(/grep -m1 -oE '([^']+)' CHANGELOG\.md/) || [])[1];
  if (!pat) { bad(`${wf}: cannot find the grep pattern that reads the newest version`); continue; }
  let re; try { re = new RegExp(pat); } catch (e) { bad(`${wf}: pattern does not parse (${e.message})`); continue; }
  const lines = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').split('\n');
  const want = (lines.map(l => HEADING.exec(l.trim())).find(Boolean) || [])[1];
  const got = ((lines.find(l => re.test(l)) || '').match(/^## \[([^\]]+)\]/) || [])[1];
  if (got && got === want) ok(`${wf} picks ${got} from CHANGELOG.md`);
  else bad(`${wf} picks ${got ?? 'nothing'} from CHANGELOG.md, but the newest entry is ${want ?? '(none)'}`);
}

// 3. Tags (in the repo being released): all vX.Y.Z[-rc.N]; the new version is free and higher than every tag.
if (argv.includes('--tags')) {
  try {
    const tags = execFileSync('git', ['-C', root, 'tag', '-l'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const wrong = tags.filter(t => !TAG.test(t));
    const blind = !tags.length && !/^0\.1\.0(-rc\.\d+)?$/.test(version || '');   // a first release has no tags yet
    if (blind) bad('no tags in this clone, so the number cannot be checked (run: git fetch --tags)');
    else if (wrong.length) bad(`tags not in vX.Y.Z form: ${wrong.join(', ')}`); else ok(`${tags.length} tags, all in vX.Y.Z form`);
    if (version && !blind) {
      const vs = tags.filter(t => TAG.test(t)).map(t => t.slice(1));
      if (vs.includes(version)) bad(`v${version} is already a tag`);
      else if (vs.some(v => cmp(v, version) >= 0)) bad(`v${version} is not higher than the latest tag (${vs.sort(cmp).at(-1)})`);
      else ok(`v${version} is free and higher than every existing tag`);
    }
  } catch (e) { bad(`git tags: cannot read (${e.message})`); }
}
console.log(failed ? `❌ release numbering: ${failed} problem(s)` : '✅ release numbering: all checks passed');
process.exit(failed ? 1 : 0);
