// Saved yes/no probabilities by SHA-256 key, so asking the same question again costs nothing, also after a restart. One
// JSON line per answer; only the hash and two numbers are written, never the claim or the passage. Best effort: a file
// that can't be read or written only means asking again.
import { readFileSync, appendFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

const KEY = /^[0-9a-f]{64}$/;
const ok = v => typeof v === 'number' && v >= 0 && v <= 1;

export class AnswerCache {
  constructor({ file = null, max = 10000 } = {}) { this.file = file; this.max = max; this.map = null; }
  #open() {
    if (this.map) return;
    this.map = new Map();
    if (!this.file) return;
    let lines = []; try { lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean); } catch { return; }
    for (const line of lines) { try { const { k, s, c } = JSON.parse(line); if (KEY.test(k) && ok(s) && ok(c)) this.#put(k, { supports: s, contradicts: c }); } catch { /* a cut-off line */ } }
    if (lines.length > this.max) { try { const tmp = this.file + '.tmp'; writeFileSync(tmp, [...this.map].map(([k, a]) => this.#line(k, a)).join('')); renameSync(tmp, this.file); } catch {} }
  }
  #put(k, a) { this.map.delete(k); this.map.set(k, a); if (this.map.size > this.max) this.map.delete(this.map.keys().next().value); }
  #line(k, a) { return JSON.stringify({ k, s: a.supports, c: a.contradicts }) + '\n'; }
  get(k) { this.#open(); return this.map.get(k) ?? null; }
  set(k, { supports, contradicts }) {
    this.#open();
    if (this.map.has(k)) return;
    this.#put(k, { supports, contradicts });
    if (this.file) { try { mkdirSync(dirname(this.file), { recursive: true }); appendFileSync(this.file, this.#line(k, { supports, contradicts })); } catch {} }
  }
}
