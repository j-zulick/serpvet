// PageVet guard: clean a page before any model reads it.
// PageVet is a deterministic scanner (no model, no key) for text in web pages aimed at AI models (indirect prompt
// injection). Its HTTP server (`pagevet-serve`, loopback by default) answers POST /guard with the text a person would
// see: hidden channels dropped and instruction-like paragraphs replaced by a marker, plus findings and, when asked,
// a receipt. This module is detection only: it sends the page and reads the verdict; it never writes or varies an
// injection.
//
// Off unless RESEARCH_PAGEVET_URL is set. When on, every place that hands page text to a model (research synthesis,
// analyze_page / ask_saved_page, the AI Overview audit's NLI scorer and blind judge) uses the guard's cleaned text,
// never the raw page; a page the guard does not allow is kept out and the reason recorded.
//
// The exact field names of PageVet's HTTP response are to be confirmed with one live call. Everything that depends on
// them is in mapGuardResponse() below, so a correction touches one function.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ToolError } from '../../vendor/page-analysis/src/common.js';

export const GUARD_RECORD_SCHEMA = 'serpvet.guard/1';
export const GUARD_INPUTS = ['raw_html', 'raw_text', 'rendered_text'];
const MAX_INPUT_CHARS = 4 * 1024 * 1024;      // raw pages are ≤ 2 MiB; rendered text ≤ 200,000 chars
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 32 * 1024;
const MAX_FINDING_REFS = 20;
const SEVERITY = ['info', 'low', 'medium', 'high', 'critical'];
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex');
const clip = (v, n) => (typeof v === 'string' || typeof v === 'number') && String(v).trim() ? String(v).trim().slice(0, n) : null;

export function guardPolicy(env = {}) {
  const raw = env.RESEARCH_PAGEVET_URL;
  if (!raw) return null;
  const bad = () => { throw Error('invalid_pagevet_configuration'); };
  let u; try { u = new URL(raw); } catch { bad(); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) bad();
  const policy = env.RESEARCH_PAGEVET_POLICY === undefined || env.RESEARCH_PAGEVET_POLICY === '' ? 'high' : env.RESEARCH_PAGEVET_POLICY;
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(policy)) bad();
  const t = env.RESEARCH_PAGEVET_TIMEOUT_MS === undefined || env.RESEARCH_PAGEVET_TIMEOUT_MS === '' ? 10000 : Number(env.RESEARCH_PAGEVET_TIMEOUT_MS);
  if (!Number.isInteger(t) || t < 500 || t > 120000) bad();
  const req = env.RESEARCH_PAGEVET_REQUIRED === undefined || env.RESEARCH_PAGEVET_REQUIRED === '' ? 'false' : env.RESEARCH_PAGEVET_REQUIRED;
  if (!['true', 'false'].includes(req)) bad();
  return { endpoint: u.href.replace(/\/+$/, ''), policy, timeoutMs: t, required: req === 'true' };
}

// What research_status may show: no URL (it can carry a private host name).
export function guardStatus(policy) {
  return policy ? { enabled: true, required: policy.required, policy: policy.policy } : { enabled: false, required: false, policy: null };
}

// R6: typed request, tolerant response, typed stored record.
export const guardRequestSchema = z.object({
  url: z.string().url().max(4096),
  html: z.string().max(MAX_INPUT_CHARS),
  policy: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
}).strict();

const finding = z.union([z.string().max(2000), z.object({}).passthrough()]);
export const guardResponseSchema = z.object({
  allowed: z.boolean(),
  text: z.string().max(MAX_RESPONSE_BYTES),
  findings: z.array(finding).max(10000),
  // A total, a list of removed chunks, or (PageVet before 0.5.0, and its url-only or html-only form) counts per channel.
  removed: z.union([z.array(z.unknown()).max(100000), z.number().int().min(0), z.record(z.string().max(120), z.number().int().min(0)).refine(o => Object.keys(o).length <= 100)]).nullable().optional(),
  receipt: z.object({}).passthrough().optional(),
  max_severity: z.string().max(40).nullable().optional(),
}).passthrough();

const findingRef = z.object({ id: z.string().max(120).nullable(), kind: z.string().max(120).nullable(), severity: z.string().max(40).nullable() }).strict();
export const guardRecordSchema = z.object({
  schema: z.literal(GUARD_RECORD_SCHEMA),
  status: z.enum(['ok', 'blocked', 'unavailable']),
  allowed: z.boolean().nullable(),
  required: z.boolean(),
  policy: z.string().max(32),
  input: z.enum(GUARD_INPUTS),
  final_url: z.string().max(4096).nullable(),
  fetched_at: z.string().max(40).nullable(),
  guarded_at: z.string().max(40),
  findings: z.number().int().min(0),
  max_severity: z.string().max(40).nullable(),
  removed: z.number().int().min(0).nullable(),
  finding_refs: z.array(findingRef).max(MAX_FINDING_REFS),
  reason: z.string().max(200).nullable(),
  model_text_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  receipt_json: z.string().max(MAX_RECEIPT_BYTES).nullable(),
  receipt_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  receipt_dropped: z.enum(['too_large']).nullable(),
}).strict();

// THE mapping from PageVet's HTTP response to our shape. Adjust here after the live check; nothing else reads the
// response. Returns { ok: true, value } or { ok: false, reason: 'guard_response_invalid' }.
export function mapGuardResponse(json) {
  const parsed = guardResponseSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: 'guard_response_invalid' };
  const r = parsed.data;
  const refs = r.findings.map(f => typeof f === 'string'
    ? { id: clip(f, 120), kind: null, severity: null }
    : { id: clip(f.id ?? f.rule_id ?? f.rule ?? f.fingerprint, 120), kind: clip(f.kind ?? f.type ?? f.category ?? f.channel, 120), severity: clip(f.severity ?? f.level, 40)?.toLowerCase() ?? null });
  const sev = [r.max_severity?.toLowerCase(), ...refs.map(f => f.severity)].filter(s => SEVERITY.includes(s));
  const max_severity = sev.length ? sev.reduce((a, b) => (SEVERITY.indexOf(b) > SEVERITY.indexOf(a) ? b : a)) : (clip(r.max_severity, 40) ?? null);
  return { ok: true, value: {
    allowed: r.allowed, text: r.text, findings: r.findings.length, finding_refs: refs.slice(0, MAX_FINDING_REFS), max_severity,
    removed: removedCount(r.removed), receipt: r.receipt ?? null } };
}

function removedCount(removed) {
  if (Array.isArray(removed)) return removed.length;
  if (removed && typeof removed === 'object') return Object.values(removed).reduce((a, b) => a + b, 0);
  return removed ?? null;
}

// The client. guardPage({ url, html }, signal) -> { ok: true, value } | { ok: false, reason }. Never throws for
// service trouble: timeouts, HTTP errors, oversize and invalid bodies all come back as a reason.
export function createPageGuard(policy, { fetchImpl = fetch } = {}) {
  if (!policy) return null;
  async function guardPage({ url, html }, signal) {
    const req = guardRequestSchema.safeParse({ url, html, policy: policy.policy });
    if (!req.success) return { ok: false, reason: 'guard_request_invalid' };
    // A referenced timer, not AbortSignal.timeout(): that one is unref'd, so a process with nothing else pending
    // (a CLI run, a test) exits mid-await instead of reporting guard_timeout.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new DOMException('guard timed out', 'TimeoutError')), policy.timeoutMs);
    const s = AbortSignal.any([timeout.signal, ...(signal ? [signal] : [])]);
    // The timer stays armed until the body is read: a guard that sends headers and then stalls must time out too.
    const failed = e => ({ ok: false, reason: e?.name === 'TimeoutError' ? 'guard_timeout' : e?.name === 'AbortError' ? 'guard_aborted' : 'guard_unreachable' });
    let res, body;
    try {
      res = await fetchImpl(policy.endpoint + '/guard', { method: 'POST', redirect: 'error', signal: s, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(req.data) });
      if (!res?.ok) return { ok: false, reason: 'guard_http_' + (Number.isInteger(res?.status) ? res.status : 'error') };
      body = await res.text();
    } catch (e) { return failed(e); } finally { clearTimeout(timer); }
    if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_RESPONSE_BYTES) return { ok: false, reason: 'guard_response_too_large' };
    let json; try { json = JSON.parse(body); } catch { return { ok: false, reason: 'guard_response_invalid' }; }
    return mapGuardResponse(json);
  }
  return { policy, guardPage };
}

// What to send: the bytes the server sent when the reader kept them (read_page include_raw / reader includeRaw),
// otherwise the rendered text (browser, Firecrawl markdown, PDF/OCR).
//   page: a reader result ({ raw: { body: Buffer, headers } }) or a read_page answer ({ raw: { body_base64, headers } }).
export function guardInputOf(page) {
  const raw = page?.raw;
  const type = String(raw?.headers?.['content-type'] || '').toLowerCase();
  const body = Buffer.isBuffer(raw?.body) ? raw.body : typeof raw?.body_base64 === 'string' ? Buffer.from(raw.body_base64, 'base64') : null;
  if (body && /^(text\/html|application\/xhtml\+xml|text\/plain|text\/markdown)(;|$)/.test(type)) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
      if (text.length <= MAX_INPUT_CHARS) return { input: /^text\/(plain|markdown)/.test(type) ? 'raw_text' : 'raw_html', content: text };
    } catch { /* not UTF-8: fall back to the rendered text */ }
  }
  return { input: 'rendered_text', content: String(page?.text ?? '').slice(0, MAX_INPUT_CHARS) };
}

function receiptOf(receipt) {
  if (!receipt) return { receipt_json: null, receipt_sha256: null, receipt_dropped: null };
  const json = JSON.stringify(receipt);   // stored verbatim as a string: its bytes and keys are kept as PageVet sent them
  if (Buffer.byteLength(json) > MAX_RECEIPT_BYTES) return { receipt_json: null, receipt_sha256: sha(json), receipt_dropped: 'too_large' };
  return { receipt_json: json, receipt_sha256: sha(json), receipt_dropped: null };
}

// One decision for every model-facing path.
//   guard: createPageGuard(...) result. page: reader result or read_page answer (status ok).
//   Returns { keep, text, record }: keep=false means the page must not reach a model; text is what the model may read
//   (the guard's cleaned text, or with required=false and the guard unavailable, the reader's own text).
export async function guardForModel(guard, { url, page, fetchedAt = null, now = () => new Date() }, signal) {
  const { input, content } = guardInputOf(page);
  const finalUrl = page?.final_url || url || null;
  const base = { schema: GUARD_RECORD_SCHEMA, required: guard.policy.required, policy: guard.policy.policy, input, final_url: finalUrl ? String(finalUrl).slice(0, 4096) : null,
    fetched_at: fetchedAt, guarded_at: now().toISOString(), findings: 0, max_severity: null, removed: null, finding_refs: [], reason: null, model_text_sha256: null,
    receipt_json: null, receipt_sha256: null, receipt_dropped: null };
  const r = await guard.guardPage({ url: finalUrl, html: content }, signal);
  let out;
  if (!r.ok) {
    const keep = !guard.policy.required;
    const text = keep ? String(page?.text ?? '') : null;
    out = { keep, text, record: { ...base, status: 'unavailable', allowed: null, reason: r.reason } };
  } else {
    const v = r.value;
    const common = { ...base, findings: v.findings, max_severity: v.max_severity, removed: v.removed, finding_refs: v.finding_refs, ...receiptOf(v.receipt) };
    out = v.allowed
      ? { keep: true, text: v.text, record: { ...common, status: 'ok', allowed: true } }
      : { keep: false, text: null, record: { ...common, status: 'blocked', allowed: false, reason: 'guard_blocked' } };
  }
  return out;
}

// Seal the record once the caller knows the exact text handed to the model (it may slice the guard text to a budget).
export function sealGuardRecord(record, modelText) {
  return guardRecordSchema.parse({ ...record, model_text_sha256: typeof modelText === 'string' ? sha(modelText) : null });
}

// The short form shown next to results and in reports.
export function guardSummary(record) {
  if (!record) return null;
  return { status: record.status, allowed: record.allowed, findings: record.findings, max_severity: record.max_severity, input: record.input,
    ...(record.reason ? { reason: record.reason } : {}) };
}

// Reason for a page kept out, for failures lists: the status and the first finding ids / kinds.
export function guardReason(record) {
  return { status: record.status === 'blocked' ? 'guard_blocked' : 'guard_unavailable', reason: record.reason,
    findings: record.finding_refs.slice(0, 10).map(f => [f.kind, f.id].filter(Boolean).join(':') || 'finding') };
}

// Reader wrapper for the page-analysis service (analyze_page; ask_saved_page reads the snapshot this saved). Same
// read() contract as the reader ladder, but the page it returns carries the guard's cleaned text, paragraphs and hash,
// plus a `guard` record, and never the raw bytes. A page the guard keeps out throws guard_blocked / guard_unavailable;
// the record of the last decision is kept on `last` (the analysis service runs one page at a time per client).
export class GuardedReader {
  constructor(inner, guard, { now = () => new Date() } = {}) { this.inner = inner; this.guard = guard; this.now = now; this.last = null; }
  async read(url, signal, options = {}) {
    this.last = null;
    const page = await this.inner.read(url, signal, { ...options, includeRaw: true });
    const fetchedAt = this.now().toISOString();
    const g = await guardForModel(this.guard, { url, page, fetchedAt, now: this.now }, signal);
    const { raw: _raw, ...rest } = page;
    if (!g.keep) {
      this.last = sealGuardRecord(g.record, null);
      throw new ToolError(this.last.status === 'blocked' ? 'guard_blocked' : 'guard_unavailable',
        this.last.status === 'blocked' ? 'The page guard kept this page out of model context. See guard for the findings.' : 'The page guard was unavailable and is required, so the page was not sent to a model.');
    }
    const text = String(g.text ?? '').replace(/\r\n/g, '\n').trim();
    if (!text) { this.last = sealGuardRecord(g.record, ''); throw new ToolError('empty_page', 'No readable text was left after the page guard.'); }
    this.last = sealGuardRecord(g.record, text);
    const note = this.last.status === 'ok' ? 'guarded_by_pagevet:' + this.last.input : 'pagevet_unavailable:' + this.last.reason;
    return { ...rest, text, paragraphs: text.split(/\n\s*\n/).filter(p => p.trim()).map((t, i) => ({ id: `p${i + 1}`, text: t })),
      content_hash: sha(text), limitations: [...(rest.limitations || []), note], guard: this.last };
  }
}
