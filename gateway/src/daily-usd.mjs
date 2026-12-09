// A dollar cap per UTC day, kept across restarts in a small JSON file ({ day, spent, calls }). reserve() charges the worst
// case up front in one synchronous step, so concurrent calls can't pass the cap; settle() swaps it for the reported cost.
// A call that fails or reports no cost keeps its reserve charged.
// strict: read the file again before every reserve, so several holders share one cap, and refuse when the file can't be
// read or saved (instead of starting again from zero).
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

export class DailyUsd {
  constructor({ capUsd, callLimit = Infinity, stateFile = null, now = () => Date.now(), strict = false }) {
    this.capUsd = capUsd; this.callLimit = callLimit; this.stateFile = stateFile; this.now = now; this.strict = strict;
    this.day = null; this.spent = 0; this.calls = 0;
    this.#load();
  }
  #load() {
    if (!this.stateFile) return true;
    let s; try { s = JSON.parse(readFileSync(this.stateFile, 'utf8')); } catch (e) { return e?.code === 'ENOENT'; }
    if (typeof s?.day !== 'string' || !Number.isFinite(s.spent) || !Number.isInteger(s.calls)) return false;
    if (this.strict && (s.spent < 0 || s.calls < 0)) return false;
    this.day = s.day; this.spent = s.spent; this.calls = s.calls;
    return true;
  }
  #save() {
    if (!this.stateFile) return true;
    try { mkdirSync(dirname(this.stateFile), { recursive: true }); const tmp = this.stateFile + '.tmp'; writeFileSync(tmp, JSON.stringify({ day: this.day, spent: this.spent, calls: this.calls })); renameSync(tmp, this.stateFile); return true; } catch { return false; }
  }
  roll() { const d = new Date(this.now()).toISOString().slice(0, 10); if (d !== this.day) { this.day = d; this.spent = 0; this.calls = 0; } }
  // null = refused (nothing charged); otherwise pass the result to settle().
  reserve(usd) {
    if (this.strict && !this.#load()) return null;
    this.roll();
    if (this.calls >= this.callLimit || this.spent + usd > this.capUsd) return null;
    this.calls++; this.spent += usd;
    if (!this.#save() && this.strict) { this.calls--; this.spent -= usd; return null; }
    return { day: this.day, usd };
  }
  settle(hold, costUsd) {
    if (this.strict && !this.#load()) return;
    if (hold.day === this.day) this.spent = Math.max(0, this.spent + costUsd - hold.usd);   // a call that crossed midnight stays on its own day
    this.#save();
  }
  today() { if (this.strict) this.#load(); this.roll(); return { spent: this.spent, calls: this.calls }; }
}
