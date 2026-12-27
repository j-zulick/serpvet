// Release evidence: a new version (not a pre-release) ships only with docs/release-evidence/X.Y.Z.md, which names the
// milestone and the live measurement behind it. Versions up to 0.21.0 predate the rule.
//   checkEvidence(version, text) → [] when the file is complete, otherwise the problems
//   draftPull(env) → true on a CI run for a draft pull request (a release opened before its measurement); read from GitHub's
//   own event file. Marking it ready starts a new run, which is strict.
//   splitEvidence(problems, env) → { fail, warn }: on a draft pull request only the missing "Result:" line is a warning;
//   on ready pull requests, on every push and locally every problem fails.
import { readFileSync } from 'node:fs';
export const RULE_FROM = '0.21.0';
const FIELDS = ['Milestone', 'Baseline', 'Measured', 'Result'];
const parts = v => v.split('-')[0].split('.').map(Number);
export function needsEvidence(version) {
  if (!version || version.includes('-rc.')) return false;   // a pre-release is how a fix gets measured
  const [a, b, c] = parts(version), [x, y, z] = parts(RULE_FROM);
  return a !== x ? a > x : b !== y ? b > y : c > z;
}
export function checkEvidence(version, text) {
  if (!needsEvidence(version)) return [];
  if (typeof text !== 'string') return [`missing docs/release-evidence/${version}.md (milestone and live evidence for this release)`];
  return FIELDS.filter(f => !new RegExp(`^${f}:[ \\t]*\\S`, 'm').test(text)).map(f => `docs/release-evidence/${version}.md: "${f}:" line is missing or empty`);
}
export function draftPull(env = process.env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'pull_request') return false;
  try { return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request.draft === true; } catch { return false; }
}
export function splitEvidence(problems, env = process.env) {
  if (!draftPull(env)) return { fail: problems, warn: [] };
  const isResult = p => /: "Result:" line is missing or empty$/.test(p);
  return { fail: problems.filter(p => !isResult(p)), warn: problems.filter(isResult).map(p => p + ' (draft pull request: allowed until it is marked ready)') };
}
