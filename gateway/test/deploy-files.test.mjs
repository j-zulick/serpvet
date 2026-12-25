import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClearance } from '../src/byparr-clearance.mjs';

// Komodo replaces every double-square-bracket name in a stack file with that variable's value, comments included
// (a placeholder in a comment failed a live deploy; a secret's name in a comment wrote its value into the file on
// disk). Stack files take secrets only through the stack Environment.
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'deploy', 'komodo');

test('Komodo stack files contain no double-square-bracket variable references', () => {
  const files = readdirSync(dir).filter(f => f.endsWith('.yaml'));
  assert.ok(files.length >= 2, 'both stack files are present');
  for (const f of files) assert.doesNotMatch(readFileSync(join(dir, f), 'utf8'), /\[\[/, f);
});

test('the searxng settings label matches the inline settings, so a settings change recreates SearXNG', async () => {
  const { createHash } = await import('node:crypto');
  const s = readFileSync(join(dir, 'serpvet.stack.yaml'), 'utf8');
  const content = s.match(/\n    content: \|\n([\s\S]*?)\n(?=\S)/)[1];
  const label = s.match(/serpvet\.searxng-settings-sha256: "([0-9a-f]{12})"/)[1];
  assert.equal(label, createHash('sha256').update(content).digest('hex').slice(0, 12),
    'update serpvet.searxng-settings-sha256 to the first 12 hex characters of the new settings hash');
});

test('the stack keeps Byparr off unless its Environment turns it on, whatever provider.env says', () => {
  const s = readFileSync(join(dir, 'serpvet.stack.yaml'), 'utf8');
  const lines = s.match(/^      RESEARCH_BYPARR_ENABLED: .*$/gm) || [];
  assert.equal(lines.length, 1);
  const fallback = lines[0].match(/: \$\{RESEARCH_BYPARR_ENABLED:-(\w+)\}/)?.[1];
  assert.equal(fallback, 'false');
  // The gateway starts with --env-file-if-exists=provider.env: what the stack sets must win over a line in that file.
  assert.match(s, /command: \["node", "--env-file-if-exists=\/run\/secrets\/provider\.env"/);
  const tmp = mkdtempSync(join(tmpdir(), 'provider-env-')), file = join(tmp, 'provider.env');
  try {
    writeFileSync(file, 'RESEARCH_BYPARR_ENABLED=true\n');
    const seen = (env) => execFileSync(process.execPath, ['--env-file-if-exists=' + file, '-p', 'process.env.RESEARCH_BYPARR_ENABLED'], { env, encoding: 'utf8' }).trim();
    assert.equal(seen({}), 'true');                                   // without the stack's line, the file would turn it on
    const live = seen({ RESEARCH_BYPARR_ENABLED: fallback });
    assert.equal(live, 'false');
    assert.equal(createClearance({ RESEARCH_BYPARR_ENABLED: live }), null);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
