// An open engine sometimes answers one word of a query instead of the query: "best hiking boots for narrow feet" can come
// back as shop and dictionary pages for "best". dropMisreadEngines leaves such rows out.
import { queryTerms } from './yacy.mjs';

// Case, accents and a few letters that don't decompose, so "elections presidentielles" fits "Élections présidentielles".
const LETTERS = { 'ß': 'ss', 'ø': 'o', 'đ': 'd', 'ł': 'l', 'æ': 'ae', 'œ': 'oe' };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').replace(/[ßøđłæœ]/g, c => LETTERS[c]);
// Words the searcher excluded (-word, -"a phrase") are not words a result should hold.
const withoutExcluded = q => q.replace(/(^|\s)-(?:"[^"]*"|\S+)/g, ' ');
// Languages written without spaces between words can't be split into words here.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const stem = t => t.length > 5 ? t.slice(0, Math.max(4, t.length - 3)) : t.length > 4 ? t.slice(0, 4) : t;
// Engines correct spelling, so good rows hold the corrected word: "forcast" must fit "forecast". One edit for words of five
// to seven letters, two for longer ones, and the first letter must match. Shorter words are too easy to confuse.
const editsFor = t => t.length < 5 || /\d/.test(t) ? 0 : t.length < 8 ? 1 : 2;
// Two swapped neighbours count as one edit ("recieve"). Words over 40 letters are not compared, which bounds the work.
function near(a, b, max) {
  if (a[0] !== b[0] || Math.abs(a.length - b.length) > max || a.length > 40) return false;
  let before = null, prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], before[j - 2] + 1);
    }
    if (Math.min(...cur) > max && Math.min(...prev) > max) return false;   // a swap reaches two rows back
    before = prev; prev = cur;
  }
  return prev[b.length] <= max;
}
const safeDecode = u => { try { return decodeURIComponent(String(u)); } catch { return String(u); } };

// Pure. Each row with enough text (a snippet, or a title of three or more words) is judged on its own: it fits when it holds
// two of the query's content words. An engine misread the query when it has three or more such rows and most of them miss.
// Its rows that miss go and its rows that fit stay; when none fits, everything it returned goes. An engine whose rows mostly
// fit understood the query, so a row of its that misses is kept: it is usually the same thing in other words ("signs of iron
// deficiency" for "symptoms of low iron"). A row several engines found goes only when all of them misread the query.
// An engine with fewer than three such rows is judged only against the others: when they have three or more fitting rows
// and none of its own fits, its rows go. Queries with under two content words are not judged.
export function dropMisreadEngines(items, query, fallbackEngine = 'unknown', { minRows = 3 } = {}) {
  const none = { items, dropped: 0, engines: [] };
  if (UNSPACED.test(String(query))) return none;
  const terms = queryTerms(withoutExcluded(fold(query)));
  if (terms.length < 2) return none;
  const need = Math.min(2, Math.ceil(terms.length / 2)), stems = terms.map(stem);
  const fits = x => {
    const hay = fold(`${x.title || ''} ${x.snippet || x.content || ''} ${safeDecode(x.url)}`), joined = hay.replace(/[\s-]+/g, '');
    // a model number may be written apart: "rtx5090" and "RTX 5090"
    const exact = stems.map(s => hay.includes(s) || (/\d/.test(s) && joined.includes(s)));
    if (exact.filter(Boolean).length >= need) return true;
    const words = [...new Set(hay.split(/[^\p{L}\p{N}]+/u))].slice(0, 200);
    return terms.filter((t, i) => exact[i] || (editsFor(t) && words.some(w => near(t, w, editsFor(t))))).length >= need;
  };
  const enginesOf = x => Array.isArray(x.engines) && x.engines.length ? x.engines : [x.engine || fallbackEngine];
  const by = new Map(), missed = new Set();
  let judged = 0;
  for (const x of items) {
    if (!(x.snippet || x.content) && String(x.title || '').split(/\s+/).filter(Boolean).length < 3) continue;
    const fit = fits(x);
    judged++; if (!fit) missed.add(x);
    for (const e of enginesOf(x)) { const c = by.get(e) || { rows: 0, fit: 0 }; c.rows++; if (fit) c.fit++; by.set(e, c); }
  }
  const fitting = judged - missed.size;
  const misread = new Map([...by].filter(([, c]) => c.rows >= minRows ? c.fit * 2 < c.rows : !c.fit && fitting >= 3));
  if (!misread.size) return none;
  const goes = (x, e) => misread.has(e) && (missed.has(x) || !misread.get(e).fit);
  const kept = items.filter(x => !enginesOf(x).every(e => goes(x, e)));
  return { items: kept, dropped: items.length - kept.length, engines: [...misread.keys()] };
}
