import test from 'node:test';
import assert from 'node:assert/strict';
import { FirecrawlFallbackReader } from '../src/firecrawl-fallback.mjs';
const fcOk = { read: async () => ({ status: 'ok', markdown: 'quote '.repeat(200), title: 'T', final_url: 'https://a.example/f', truncated: false, total_chars: 1200, returned_chars: 1200 }) };
const fcFail = { read: async () => ({ status: 'failed', outcome: 'http_500' }) };
const err = code => Object.assign(Error(code), { code });
test('native good: no escalation', async () => {
  let called = false; const r = new FirecrawlFallbackReader({ read: async () => ({ text: 'x'.repeat(1000), limitations: [] }) }, { read: async () => { called = true; } });
  assert.equal((await r.read('https://a.example/')).text.length, 1000); assert.equal(called, false);
});
test('native thin: firecrawl result with provenance', async () => {
  const out = await new FirecrawlFallbackReader({ read: async () => ({ text: 'short', limitations: [] }) }, fcOk).read('https://a.example/');
  assert.equal(out.coverage.extractor, 'firecrawl'); assert.equal(out.coverage.escalation, 'native_thin'); assert.match(out.content_hash, /^[0-9a-f]{64}$/);
});
test('native error escalates; blocked_url never does', async () => {
  const out = await new FirecrawlFallbackReader({ read: async () => { throw err('extraction_failed'); } }, fcOk).read('https://a.example/');
  assert.equal(out.coverage.escalation, 'native_extraction_failed');
  let called = false;
  await assert.rejects(new FirecrawlFallbackReader({ read: async () => { throw err('blocked_url'); } }, { read: async () => { called = true; } }).read('http://10.0.0.1/'), /blocked_url/);
  assert.equal(called, false);
});
test('firecrawl failure keeps native result, labelled', async () => {
  const out = await new FirecrawlFallbackReader({ read: async () => ({ text: 'short', limitations: [] }) }, fcFail).read('https://a.example/');
  assert.equal(out.text, 'short'); assert.ok(out.limitations.includes('firecrawl_fallback_unavailable:http_500'));
  await assert.rejects(new FirecrawlFallbackReader({ read: async () => { throw err('read_error'); } }, fcFail).read('https://a.example/'), /read_error/);
});
test('nonstandard ports are not sent to firecrawl', async () => {
  let called = false;
  const out = await new FirecrawlFallbackReader({ read: async () => ({ text: 'short', limitations: [] }) }, { read: async () => { called = true; } }).read('https://a.example:8443/');
  assert.equal(called, false); assert.equal(out.text, 'short');
});

test('a 404/410 page stays a page_http_error when the fallback only fetched the error page (live: fueleconomy.gov 404 read as ok)', async () => {
  const gone = st => async () => { throw Object.assign(Error('page_http_error'), { code: 'page_http_error', http_status: st }); };
  const fcPage = st => ({ read: async () => ({ status: 'ok', markdown: 'Page not found. '.repeat(60), title: 'Not found', final_url: 'https://a.example/x', http_status: st, truncated: false }) });
  for (const st of [404, null]) await assert.rejects(new FirecrawlFallbackReader({ read: gone(404) }, fcPage(st)).read('https://a.example/x'), e => e.code === 'page_http_error' && e.http_status === 404);
  await assert.rejects(new FirecrawlFallbackReader({ read: gone(410) }, fcPage(410)).read('https://a.example/x'), e => e.http_status === 410);
  // gone: camoufox is not tried after firecrawl is refused
  let cfCalled = false;
  await assert.rejects(new FirecrawlFallbackReader({ read: gone(404) }, fcPage(404), { camoufox: { read: async () => { cfCalled = true; return { status: 'ok', markdown: 'x'.repeat(900) }; } } }).read('https://a.example/x'), /page_http_error/);
  assert.equal(cfCalled, false);
  // a real 2xx from the fallback after a 404 is still accepted (some sites answer bots with 404)
  const ok = await new FirecrawlFallbackReader({ read: gone(404) }, fcPage(200)).read('https://a.example/x');
  assert.equal(ok.coverage.http_status, 200);
  // a 403 bot block can still be read by the fallback when it gets the page, but not when the fallback also sees 403
  const blockedOk = await new FirecrawlFallbackReader({ read: gone(403) }, fcOk).read('https://a.example/x');
  assert.equal(blockedOk.coverage.extractor, 'firecrawl');
  await assert.rejects(new FirecrawlFallbackReader({ read: gone(403) }, fcPage(403)).read('https://a.example/x'), e => e.http_status === 403);
});

// Text read from an image or a PDF (live, Dec 2026: Firecrawl answers an image address with a link to the image,
// and that link replaced the text SerpVet had already read, because the text was under 400 characters).
const document = (mode, text, coverage = {}) => ({ text, title: mode === 'image_ocr' ? 'Image document' : 'PDF document', content_hash: 'native',
  coverage: { mode, truncated: false, pages: [{ page: 1, method: 'ocr' }], total_pages: 1, ...coverage }, limitations: ['worker note'] });
const ladder = (native, fcMarkdown = '![](https://a.example/sign.png)') => {
  const calls = [], tier = name => ({ read: async () => { calls.push(name); return { status: 'ok', markdown: fcMarkdown, title: null, final_url: 'https://a.example/sign.png', http_status: 200, truncated: false }; } });
  return { calls, read: () => new FirecrawlFallbackReader({ read: async () => native }, tier('firecrawl'), { camoufox: tier('camoufox') }).read('https://a.example/sign.png') };
};
test('short text read from an image is kept as it is, and no other reader is asked', async () => {
  const native = document('image_ocr', '[Page 1; ocr]\nOpen 9 to 5'), l = ladder(native);
  assert.deepEqual(await l.read(), native); assert.deepEqual(l.calls, []);
});
test('short text of a PDF that was read in full is kept', async () => {
  const native = document('pdf_text_ocr', '[Page 1; pdf_text]\nDummy PDF file'), l = ladder(native, 'Dummy PDF file');
  assert.deepEqual(await l.read(), native); assert.deepEqual(l.calls, []);
});
test('a picture or PDF whose words look like a block page is still that picture or PDF', async () => {
  for (const mode of ['image_ocr', 'pdf_text_ocr']) {
    const native = document(mode, '[Page 1; ocr]\nJust a moment... Verify you are human'), l = ladder(native);
    assert.deepEqual(await l.read(), native); assert.deepEqual(l.calls, []);
  }
});
test('an image with no letters or digits read still goes on to the other readers', async () => {
  for (const text of ['', '[Page 1; ocr]\n', '[Page 1; ocr]\n| _ ~ .']) {
    const l = ladder(document('image_ocr', text), 'caption '.repeat(80)); const out = await l.read();
    assert.equal(out.coverage.extractor, 'firecrawl'); assert.equal(out.coverage.escalation, 'native_thin');
  }
});
test('a PDF only read in part, with little text, still goes on to the other readers', async () => {
  const l = ladder(document('pdf_text_ocr', '[Page 1; ocr]\nCover', { truncated: true, total_pages: 40 }), 'chapter '.repeat(200));
  assert.equal((await l.read()).coverage.extractor, 'firecrawl');
});
test('short rendered or ordinary pages still go on to the other readers', async () => {
  for (const mode of ['rendered_html', 'full_extracted_snapshot']) {
    const l = ladder(document(mode, 'Loading'), 'body '.repeat(200)); assert.equal((await l.read()).coverage.escalation, 'native_thin');
  }
});
test('letters outside English count as text read from an image', async () => {
  const native = document('image_ocr', '[Page 1; ocr]\nЖё'), l = ladder(native);
  assert.deepEqual(await l.read(), native); assert.deepEqual(l.calls, []);
});
test('an image marked as cut short (several frames) keeps the text that was read', async () => {
  const native = document('image_ocr', '[Page 1; ocr]\nOpen 9 to 5', { truncated: true }), l = ladder(native);
  assert.deepEqual(await l.read(), native); assert.deepEqual(l.calls, []);
});
const pages = n => Array.from({ length: n }, (_, i) => ({ page: i + 1, method: 'ocr' }));
test('a short PDF with words on every page is kept', async () => {
  const native = document('pdf_text_ocr', '[Page 1; pdf_text]\nCover\n\n[Page 2; ocr]\nThe end', { pages: pages(2), total_pages: 2 }), l = ladder(native);
  assert.deepEqual(await l.read(), native); assert.deepEqual(l.calls, []);
});
test('a PDF with a page that gave no words is not complete, so the other readers are asked', async () => {
  const silent = document('pdf_text_ocr', '[Page 1; pdf_text]\nScan cover', { pages: pages(3), total_pages: 3 });
  const marks = document('pdf_text_ocr', '[Page 1; ocr]\n| _\n\n[Page 2; pdf_text]\n...', { pages: pages(2), total_pages: 2 });
  const unlisted = document('pdf_text_ocr', '[Page 1; pdf_text]\nCover', { pages: null });
  for (const native of [silent, marks, unlisted]) {
    const out = await ladder(native, 'chapter '.repeat(200)).read();
    assert.equal(out.coverage.extractor, 'firecrawl'); assert.equal(out.coverage.escalation, 'native_thin');
  }
});
test('a partly read PDF is never taken for a block page because of its words', async () => {
  const part = text => document('pdf_text_ocr', text, { truncated: true, pages: pages(10), total_pages: 40 });
  const long = part('[Page 1; pdf_text]\nAccess denied: ' + 'case notes '.repeat(90)), l = ladder(long);
  assert.deepEqual(await l.read(), long); assert.deepEqual(l.calls, []);
  const thin = part('[Page 1; ocr]\nAccess denied');
  assert.equal((await ladder(thin, 'chapter '.repeat(200)).read()).coverage.escalation, 'native_thin');
  const kept = await new FirecrawlFallbackReader({ read: async () => thin }, fcFail).read('https://a.example/x.pdf');
  assert.equal(kept.text, thin.text); assert.ok(!kept.limitations.includes('blocked_by_site'));
});
test('through the real document reader: image bytes in, the text read from them out', async () => {
  const { ExtendedReader } = await import('../src/extraction.mjs');
  const controller = { fetcher: async () => ({ final_url: 'https://a.example/sign.png', status: 200, headers: { 'content-type': 'image/png' }, body: Buffer.from('png') }),
    extract: async task => { assert.equal(task.kind, 'image'); return { text: '[Page 1; ocr]\nOpen 9 to 5', title: 'Image document', mode: 'image_ocr', pages: [{ page: 1, method: 'ocr' }], total_pages: 1, truncated: false, limitations: [] }; } };
  const fc = { read: async () => ({ status: 'ok', markdown: '![](https://a.example/sign.png)', title: null, final_url: 'https://a.example/sign.png', http_status: 200, truncated: false }) };
  const out = await new FirecrawlFallbackReader(new ExtendedReader({}, controller), fc).read('https://a.example/sign.png');
  assert.match(out.text, /Open 9 to 5/); assert.equal(out.coverage.mode, 'image_ocr');
});

// A PDF read only in part, with little text: another reader's answer replaces it only when it has more words.
const partial = (text = '[Page 1; ocr]\nCity budget 2026, draft for comment', coverage = {}) => document('pdf_text_ocr', text, { truncated: true, pages: pages(10), total_pages: 40, ...coverage });
const answers = (...list) => {   // one answer per reader: Firecrawl, then Camoufox; a string is an ok answer's text
  const calls = [], tier = (name, a) => a === undefined ? null : { read: async () => { calls.push(name); return typeof a === 'string' ? { status: 'ok', markdown: a, title: null, final_url: 'https://a.example/x.pdf', http_status: 200, truncated: false } : a; } };
  return { calls, read: native => new FirecrawlFallbackReader({ read: async () => native }, tier('firecrawl', list[0]), { camoufox: tier('camoufox', list[1]) }).read('https://a.example/x.pdf') };
};
test('a partly read PDF keeps its text when the other answers are a link, empty, punctuation, or have fewer words', async () => {
  const link = '[city-budget-2026-draft-for-public-comment.pdf](https://a.example/files/city-budget-2026-draft-for-public-comment.pdf)';
  for (const worse of ['![](https://a.example/' + 'long-name-'.repeat(20) + '.pdf)', link, 'https://a.example/' + 'long-name-'.repeat(20), '', '| - '.repeat(100), 'Cover']) {
    const l = answers(worse, worse), native = partial(), out = await l.read(native);
    assert.equal(out.text, native.text, worse); assert.deepEqual(out.coverage, native.coverage); assert.equal(out.content_hash, 'native');
    assert.deepEqual(l.calls, ['firecrawl', 'camoufox']);
    assert.deepEqual(out.limitations, ['worker note', 'firecrawl_fallback_unavailable:less_text', 'camoufox_fallback_unavailable:less_text']);
  }
});
test('a partly read PDF: an answer with as many words does not replace the text, one with more does', async () => {
  const native = partial('[Page 1; ocr]\nabcde 12345');
  assert.equal((await answers('54321 edcba').read(native)).text, native.text);
  const out = await answers('abcde 12345 x').read(native);
  assert.equal(out.coverage.extractor, 'firecrawl'); assert.equal(out.coverage.escalation, 'native_thin'); assert.equal(out.text, 'abcde 12345 x');
});
test('a partly read PDF: when Firecrawl has less, Camoufox is still asked and used if it has more', async () => {
  const l = answers('![](https://a.example/x.pdf)', 'chapter '.repeat(200)), out = await l.read(partial());
  assert.deepEqual(l.calls, ['firecrawl', 'camoufox']); assert.equal(out.coverage.extractor, 'camoufox');
  assert.ok(out.limitations.includes('firecrawl_fallback_unavailable:less_text'));
});
test('a PDF with a silent page keeps its text when the other answer is only a link', async () => {
  const native = partial('[Page 1; pdf_text]\nScan cover', { truncated: false, pages: pages(3), total_pages: 3 });
  assert.equal((await answers('![](https://a.example/x.pdf)').read(native)).text, native.text);
});
test('words in a link label count, the address does not', async () => {
  const out = await answers('[Read the full city budget for the year 2026 with all chapters and tables](https://a.example/b)').read(partial());
  assert.equal(out.coverage.extractor, 'firecrawl');
});
test('ordinary thin pages, and PDFs with no words read, still take a shorter answer', async () => {
  assert.equal((await answers('ok').read(document('rendered_html', 'Loading, please wait'))).text, 'ok');
  assert.equal((await answers('ok').read(partial('[Page 1; ocr]\n| _'))).text, 'ok');
  // The word count is for PDFs only: a page that shows just a picture may still be answered with that picture's link.
  assert.equal((await answers('![](https://a.example/x.png)').read(document('rendered_html', 'Loading'))).coverage.extractor, 'firecrawl');
});
test('a partly read PDF: a fallback that ended on a private address is refused, whatever its text', async () => {
  const fc = { read: async () => ({ status: 'ok', markdown: 'x', final_url: 'http://10.0.0.1/', http_status: 200 }) };
  await assert.rejects(new FirecrawlFallbackReader({ read: async () => partial() }, fc, { urlCheck: async u => !u.includes('10.0.0.1') }).read('https://a.example/x.pdf'), e => e.code === 'blocked_url');
});
test('a partly read PDF: long addresses count on neither side', async () => {
  const out = await answers('Budget 2026 for the city').read(partial('[Page 1; ocr]\nBudget https://a.example/' + 'x'.repeat(100)));
  assert.equal(out.coverage.extractor, 'firecrawl');
});
test('a partly read PDF: a link that only names the file, in any form, does not replace the text', async () => {
  for (const link of ['[City budget 2026 draft for public comment final.pdf](https://a.example/b.pdf)',
    '[city-budget-2026-draft-for-public-comment-(1).pdf](https://a.example/city-budget-2026-draft-for-public-comment-(1).pdf)',
    '[![City budget 2026 draft for public comment and review](https://a.example/i.png)](https://a.example/b.pdf)']) {
    const out = await answers(link, link).read(partial());
    assert.equal(out.text, partial().text, link);
    assert.deepEqual(out.limitations.slice(1), ['firecrawl_fallback_unavailable:less_text', 'camoufox_fallback_unavailable:less_text']);
  }
});
test('a partly read PDF: a block page or an error keeps its own note, and Camoufox is still asked', async () => {
  const ok = { status: 'ok', title: null, final_url: 'https://a.example/x.pdf', truncated: false };
  for (const [a, note] of [[{ ...ok, markdown: 'Access denied', http_status: 200 }, 'blocked_by_site'], [{ ...ok, markdown: 'Not here', http_status: 404 }, 'http_404']]) {
    const l = answers(a, { status: 'failed', outcome: 'timeout' }), out = await l.read(partial());
    assert.deepEqual(out.limitations.slice(1), ['firecrawl_fallback_unavailable:' + note, 'camoufox_fallback_unavailable:timeout']);
    assert.deepEqual(l.calls, ['firecrawl', 'camoufox']);
  }
  const gone = await answers('![](https://a.example/x.pdf)', { ...ok, markdown: 'x', http_status: 404 }).read(partial());
  assert.ok(gone.limitations.includes('camoufox_fallback_unavailable:http_404'));
});
test('a partly read PDF: stopping during Firecrawl keeps the text and asks nobody else', async () => {
  const stop = new AbortController(); let asked = false;
  const fc = { read: async () => { stop.abort(); return { status: 'ok', markdown: '![](https://a.example/x.pdf)', final_url: 'https://a.example/x.pdf', http_status: 200 }; } };
  const out = await new FirecrawlFallbackReader({ read: async () => partial() }, fc, { camoufox: { read: async () => { asked = true; } } }).read('https://a.example/x.pdf', stop.signal);
  assert.equal(out.text, partial().text); assert.ok(out.limitations.includes('firecrawl_fallback_unavailable:less_text')); assert.equal(asked, false);
});
test('a partly read PDF: Camoufox ending on a private address is refused after Firecrawl had less', async () => {
  const tier = (markdown, final_url) => ({ read: async () => ({ status: 'ok', markdown, final_url, http_status: 200 }) });
  const reader = new FirecrawlFallbackReader({ read: async () => partial() }, tier('x', 'https://a.example/x.pdf'), { camoufox: tier('x', 'http://10.0.0.1/'), urlCheck: async u => !u.includes('10.0.0.1') });
  await assert.rejects(reader.read('https://a.example/x.pdf'), e => e.code === 'blocked_url');
});
test('counting words stays fast on long, broken markup', async () => {
  for (const unit of ['[', '![', '[a](', '[a](b', '](', '[a ', '(', 'https://', '[a](()', '[a](b(c)']) {
    const start = performance.now(); await answers(unit.repeat(Math.ceil(200000 / unit.length))).read(partial());
    assert.ok(performance.now() - start < 1000, unit);
  }
});
test('the clearance step leaves words read from an image or PDF alone when only another reader was blocked', async () => {
  const { ClearanceReader } = await import('../src/byparr-clearance.mjs');
  const calls = [], manager = { readWithClearance: async () => { calls.push('reuse'); return { status: 'ok', text: 'x', title: null, final_url: 'https://a.example/x.pdf', http_status: 200 }; }, solve: async () => { calls.push('solve'); return { status: 'failed' }; } };
  const note = ['firecrawl_fallback_unavailable:blocked_by_site'];
  const kept = { ...partial(), limitations: note }, web = { ...document('rendered_html', 'Loading'), limitations: note };
  assert.equal((await new ClearanceReader({ read: async () => kept }, manager).read('https://a.example/x.pdf')).text, kept.text); assert.deepEqual(calls, []);
  assert.equal((await new ClearanceReader({ read: async () => web }, manager).read('https://a.example/')).text, 'x'); assert.deepEqual(calls, ['reuse']);
});
