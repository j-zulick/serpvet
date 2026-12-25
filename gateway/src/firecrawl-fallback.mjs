import { createHash } from 'node:crypto';
import { FirecrawlReader, firecrawlPolicy } from './firecrawl-reader.mjs';
import { looksBlocked } from './camoufox-reader.mjs';
import { ToolError } from '../vendor/page-analysis/src/common.js';

// Errors where the URL itself was refused by the gateway's safety checks: never escalate those.
const NEVER_ESCALATE = new Set(['blocked_url', 'dns_error', 'page_too_large', 'unsupported_content']);

export function createFirecrawl(env) {
  const policy = firecrawlPolicy(env);
  return policy ? new FirecrawlReader({ policy }) : null;
}

const asResult = (url, r, escalation, extra = []) => ({ source_url: url, final_url: r.final_url || url, title: r.title ?? null,
  coverage: { extractor: r.extractor, renderer: r.renderer || r.extractor, escalation, truncated: r.truncated, total_chars: r.total_chars, returned_chars: r.returned_chars, http_status: r.http_status ?? null },
  content_hash: createHash('sha256').update(r.markdown).digest('hex'), text: r.markdown,
  limitations: ['extracted_by_' + r.extractor + '_fallback', ...(r.truncated ? [r.extractor + '_output_truncated'] : []), ...extra] });

// Text the isolated worker read from an image or a PDF. Its bytes were checked to be that file, so words like "access
// denied" in it are its content, not a block page. The worker starts each page that has text with "[Page 1; ocr]".
const DOCUMENT_MODES = new Set(['image_ocr', 'pdf_text_ocr']);
const PAGE_MARKER = /\[Page (\d+); [a-z_]+\]/;
const hasWords = text => /[\p{L}\p{N}]/u.test(text);
// How much there is to read: letters and digits, without pictures, web addresses and links that only name a file.
const TARGET = String.raw`\((?:[^()]|\([^()]*\))*\)`;
const PICTURE = new RegExp(String.raw`!\[[^\[\]]*\]` + TARGET, 'g'), LINK = new RegExp(String.raw`\[([^\[\]]*)\]` + TARGET, 'g');
const wordCount = text => (String(text ?? '').replace(PICTURE, ' ')
  .replace(LINK, (_, label) => /\s/.test(label.trim()) && !/\.pdf\s*$/i.test(label) ? label : ' ')
  .replace(/https?:\/\/\S+/gi, ' ').match(/[\p{L}\p{N}]/gu) ?? []).length;
export function documentText(result) {
  const { mode, pages, truncated } = result?.coverage ?? {};
  if (!DOCUMENT_MODES.has(mode) || typeof result.text !== 'string') return { found: false, complete: false, words: 0 };
  const parts = result.text.split(PAGE_MARKER), withWords = new Set();   // [before, page, text, page, text, ...]
  for (let i = 1; i < parts.length; i += 2) if (hasWords(parts[i + 1])) withWords.add(Number(parts[i]));
  // An image's text has no better reader to go to: the others only return a link to the picture. A PDF is complete only
  // when every page gave words; otherwise another reader may still find more.
  const found = parts.some((part, i) => i % 2 === 0 && hasWords(part));
  const complete = mode === 'image_ocr' ? found
    : truncated === false && Array.isArray(pages) && pages.length > 0 && pages.every(p => withWords.has(p?.page));
  return { found, complete, words: found ? wordCount(parts.filter((_, i) => i % 2 === 0).join('\n')) : 0 };
}

// Reading ladder: native (HTTP / isolated render) -> Firecrawl -> Camoufox. Same read() contract as the base reader.
export class FirecrawlFallbackReader {
  constructor(base, firecrawl, { minChars = 400, camoufox = null, urlCheck = null } = {}) { this.base = base; this.firecrawl = firecrawl; this.camoufox = camoufox; this.minChars = minChars; this.urlCheck = urlCheck; }
  // urlCheck is wired by platform.mjs (DNS-backed isPublicURL); unit tests without it keep the old behaviour.
  async #publicOk(u) { return this.urlCheck ? this.urlCheck(u) : true; }
  async read(url, signal, options = {}) {
    let result, error;
    try { result = await this.base.read(url, signal, options); } catch (e) { error = e; }
    if (signal?.aborted) { if (error) throw error; return result; }
    if (error && NEVER_ESCALATE.has(error.code)) throw error;
    const nativeText = result && typeof result.text === 'string' ? result.text : '';
    const doc = documentText(result);
    const thin = result && !doc.complete && nativeText.trim().length < this.minChars;
    const blocked = result && !doc.found && looksBlocked(nativeText, result.title, result.coverage?.http_status ?? null);
    if (!error && !thin && !blocked) return result;
    let u; try { u = new URL(url); } catch { if (error) throw error; return result; }
    if (!['http:', 'https:'].includes(u.protocol) || (u.port && !['80', '443'].includes(u.port)) || u.username || u.password) { if (error) throw error; return result; }
    const why = error ? 'native_' + (error.code || 'failed') : (blocked ? 'native_blocked' : 'native_thin');
    // A fallback that only fetched an error page is not a read. The page is gone (404/410 from the source) unless the
    // fallback itself saw a 2xx; any fallback that reports 4xx/5xx is refused whatever the native error was.
    const gone = error?.code === 'page_http_error' && [404, 410].includes(error.http_status);
    const errorPage = st => (Number.isInteger(st) && st >= 400) || (gone && !(Number.isInteger(st) && st >= 200 && st < 300));
    const notes = [];
    // A PDF read in part keeps its words unless the other answer has more of them.
    const less = text => doc.found && wordCount(text) <= doc.words;
    if (this.firecrawl) {
      const fc = await this.firecrawl.read(u.href, { signal });
      // Phase 7.2: a browser tier may have followed a redirect/navigation somewhere private; never return that content.
      if (fc.status === 'ok' && fc.final_url && !(await this.#publicOk(fc.final_url))) throw new ToolError('blocked_url', 'Fallback reader ended on a non-public address.');
      const fcRefused = fc.status !== 'ok' ? fc.outcome : errorPage(fc.http_status) ? 'http_' + (fc.http_status ?? 'unknown') : looksBlocked(fc.markdown, fc.title, fc.http_status) ? 'blocked_by_site' : less(fc.markdown) ? 'less_text' : null;
      if (!fcRefused) return asResult(url, { extractor: 'firecrawl', ...fc }, why);
      notes.push('firecrawl_fallback_unavailable:' + fcRefused);
      if (gone && error) throw error;   // the source said the page is gone; a browser can't change that
      if (signal?.aborted) { if (error) throw error; return { ...result, limitations: [...(result.limitations || []), ...notes] }; }
    }
    if (this.camoufox) {
      const cf = await this.camoufox.read(u.href, { signal });
      if (cf.status === 'ok' && cf.final_url && !(await this.#publicOk(cf.final_url))) throw new ToolError('blocked_url', 'Fallback reader ended on a non-public address.');
      const cfLess = cf.status === 'ok' && less(cf.markdown);
      if (cf.status === 'ok' && !errorPage(cf.http_status) && !cfLess) return asResult(url, { extractor: 'camoufox', ...cf }, why, notes);
      if (cf.status === 'ok') { notes.push('camoufox_fallback_unavailable:' + (errorPage(cf.http_status) ? 'http_' + (cf.http_status ?? 'unknown') : 'less_text')); if (error) throw error; return { ...result, limitations: [...(result.limitations || []), ...notes] }; }
      if (cf.outcome === 'blocked_url') throw new ToolError('blocked_url', 'Fallback reader refused a non-public address.');
      notes.push('camoufox_fallback_unavailable:' + cf.outcome);
    }
    if (error) throw error;
    return { ...result, limitations: [...(result.limitations || []), ...notes, ...(blocked ? ['blocked_by_site'] : [])] };
  }
}
