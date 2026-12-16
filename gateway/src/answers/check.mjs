// Check an answer engine's citations against the real pages, with the pieces SerpVet already uses for its own
// citations: the page is read live through the client's SSRF-safe reader (and kept as evidence, like any read), the
// engine's excerpt is looked for with the verify path's quote check (citations/verify.mjs), and each claim the citation
// is attached to is matched against the page with the AI Overview audit's passage matcher (exact, then word overlap,
// then the NLI scorer when one is configured). A model only ever sees text the PageVet guard let through.
//
// Verdict per citation: supported, partial, unsupported, contradicted (only from the scorer: word overlap can't tell "open"
// from "never open"), no_claim (cited but not attached to any sentence), page_gone (404/410), blocked, unreachable.
import { checkQuote } from '../citations/verify.mjs';
import { bestPassage } from '../serp/ai-overview-audit.mjs';
import { createHash } from 'node:crypto';

const norm = s => String(s || '').toLowerCase().normalize('NFKC').replace(/\[\.\.\.\]|…/g, ' ').replace(/\s+/g, ' ').trim();
const lexical = ({ overlap, exact }) => exact || overlap >= 0.75 ? 'supported' : overlap >= 0.5 ? 'partial' : 'unsupported';
// The best of a citation's claims is the one with the highest rank. A contradicted claim ranks below an unsupported one.
const RANK = { supported: 4, partial: 3, unsupported: 2, contradicted: 1 };

// Is the engine's excerpt on the page? Exact (the verify path's check), else normalised, else the share of its pieces
// found (Exa joins excerpts from one page with "[...]").
export function excerptOnPage(text, excerpt) {
  if (!excerpt || !text) return null;
  if (checkQuote(text, { quote: excerpt }).status !== 'missing') return 'present';
  const t = norm(text), parts = String(excerpt).split(/\[\.\.\.\]|\n{2,}/).map(norm).filter(p => p.length >= 30);
  if (!parts.length) return t.includes(norm(excerpt)) ? 'present' : 'missing';
  const hit = parts.filter(p => t.includes(p.slice(0, 200))).length;
  return hit === parts.length ? 'present' : hit ? 'partly_present' : 'missing';
}

function readFailure(e) {
  const code = String(e?.code || e?.message || '');
  if (/404|410|not_found|gone/.test(code) || [404, 410].includes(e?.http_status)) return 'page_gone';
  if (/blocked|robots|forbidden|403|ssrf/.test(code) || [401, 403, 451].includes(e?.http_status)) return 'blocked';
  return 'unreachable';
}

export async function checkCitations(citations, { read, score = null, guard = null, max = 6, signal } = {}) {
  const rows = [];
  for (const c of (citations || []).slice(0, max)) {
    if (signal?.aborted) break;
    const row = { url: c.url, title: c.title ?? null, claims: (c.claims || []).length };
    let page;
    try { page = await read(c.url, signal); }
    catch (e) { rows.push({ ...row, status: e?.code || 'read_failed', ...(Number.isInteger(e?.http_status) ? { http_status: e.http_status } : {}), verdict: readFailure(e) }); continue; }
    const text = typeof page?.text === 'string' ? page.text : '';
    if (!text) { rows.push({ ...row, status: 'empty_page', verdict: 'unreachable' }); continue; }
    row.status = 'read';
    row.content_sha256 = page.content_hash || createHash('sha256').update(text).digest('hex');
    if (page.final_url && page.final_url !== c.url) row.final_url = page.final_url;
    row.excerpt_on_page = excerptOnPage(text, c.excerpt);
    let modelText = text;
    if (guard) { try { const g = await guard(c.url, page, signal); modelText = g?.keep ? (g.text || '') : null; } catch { modelText = null; } }
    let best = null;
    for (const claim of (c.claims || []).slice(0, 3)) {
      const p = bestPassage(claim, text);
      let verdict = lexical(p), method = p.exact ? 'exact' : 'overlap';
      if (score && modelText) {
        const mp = modelText === text ? p : bestPassage(claim, modelText);
        if (mp.passage) { try { const s = await score({ claim, passage: mp.passage }); if (s?.verdict && RANK[s.verdict]) { verdict = s.verdict; method = s.method || 'nli'; } } catch {} }   // the scorer's verdict, contradicted included, replaces word overlap; anything else (unreviewed, an error) keeps it
      }
      const r = { claim: claim.slice(0, 300), verdict, method, overlap: p.overlap, quote: p.passage ? p.passage.slice(0, 300) : null };
      if (!best || RANK[r.verdict] > RANK[best.verdict] || (r.verdict === best.verdict && r.overlap > best.overlap)) best = r;
    }
    rows.push(best ? { ...row, verdict: best.verdict, method: best.method, overlap: best.overlap, claim: best.claim, quote: best.quote } : { ...row, verdict: 'no_claim' });
  }
  return { checked: rows, summary: summarizeChecks(rows, (citations || []).length) };
}

export function summarizeChecks(rows, cited = rows.length) {
  const n = v => rows.filter(r => r.verdict === v).length;
  const judged = n('supported') + n('partial') + n('unsupported') + n('contradicted');
  return { cited, checked: rows.length, read: rows.filter(r => r.status === 'read').length, supported: n('supported'), partial: n('partial'), unsupported: n('unsupported'), contradicted: n('contradicted'),
    no_claim: n('no_claim'), page_gone: n('page_gone'), blocked: n('blocked'), unreachable: n('unreachable'),
    citation_fidelity: judged ? Math.round(n('supported') / judged * 1000) / 1000 : null };
}
