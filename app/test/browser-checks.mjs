// Browser checks (axe WCAG 2.1 AA, keyboard, XSS, mobile overflow, live re-check badges, AI Overview audit page) + screenshots, against the
// replay demo. Needs dev deps:  cd app && npm i && npx playwright install chromium && node test/browser-checks.mjs
const OUT = process.env.SHOTS_DIR || 'shots';
import { chromium } from 'playwright-core';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
const { createApp } = await import(new URL('../server.mjs', import.meta.url).href);
const { replayGateway, JOB_ID } = await import(new URL('../demo/replay-gateway.mjs', import.meta.url).href);
const axe = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

const srv = createApp({ gateway: replayGateway({ stepMs: 500 }), pollMs: 300 });
await new Promise(r => srv.listen(8792, '127.0.0.1', r));
const base = 'http://127.0.0.1:8792/';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
mkdirSync(OUT + '/frames', { recursive: true });
const results = [];
const check = (name, ok, extra = '') => { results.push([ok ? 'PASS' : 'FAIL', name, extra]); };
let finished = false;
process.on('exit', () => {   // also runs when a step throws, so the checks made until then are still listed
  for (const r of results) console.log(r.join('  '));
  const failed = results.filter(r => r[0] !== 'PASS').length;
  console.log(!finished ? `STOPPED EARLY after ${results.length} checks, ${failed} failed` : failed ? `${failed} BROWSER CHECKS FAILED` : `ALL ${results.length} BROWSER CHECKS PASS`);
  if (failed || !finished) process.exitCode = 1;
});

async function axeRun(page, label) {
  await page.addScriptTag({ content: axe });
  const r = await page.evaluate(async () => (await window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa'] })).violations.map(v => v.id + ':' + v.nodes.length));
  check('axe WCAG 2.1 AA ' + label, r.length === 0, r.join(','));
}

for (const scheme of ['light', 'dark']) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, colorScheme: scheme, deviceScaleFactor: 2, bypassCSP: true, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(base);
  await axeRun(page, scheme + ' (search, empty)');
  // search page: compare mode shows Google ranks next to the other engines, links first, no AI text
  await page.fill('#q', 'PEP 779 free-threaded Python');
  await page.click('#search-btn');
  await page.locator('#results .result').first().waitFor({ timeout: 5000 });
  check('search renders 8 results ' + scheme, (await page.locator('#results .result').count()) === 8);
  const sb = await page.locator('#results .result').first().locator('.badge').allTextContents();
  check('search shows Google rank beside other engines ' + scheme, sb.includes('Google #1') && sb.some(b => b.startsWith('Bing #')) && sb.includes('Google and others agree'), sb.join(' / '));
  check('search meta reports what was left out ' + scheme, /left out: AI Overview, 2 ads/.test(await page.locator('#search-meta').textContent()));
  check('search URL is shareable ' + scheme, /^#search\?q=PEP\+779/.test(await page.evaluate(() => location.hash)));
  await axeRun(page, scheme + ' (search results)');
  if (scheme === 'light') await page.screenshot({ path: `${OUT}/search-${scheme}.png`, fullPage: true });
  // More filters: only one site
  await page.click('#more-filters summary'); await page.fill('#site', 'python.org'); await page.click('#search-btn');
  await page.waitForFunction(() => document.querySelectorAll('#results .result').length && [...document.querySelectorAll('#results .result .where')].every(e => /python\.org/.test(e.textContent)), null, { timeout: 5000 });
  check('site filter keeps only that site ' + scheme, (await page.locator('#results .result').count()) === 2);
  check('filters are in the shareable URL ' + scheme, (await page.evaluate(() => location.hash)).includes('site=python.org'));
  await page.fill('#site', ''); await page.click('#search-btn'); await page.waitForTimeout(300);
  await page.click('#next-btn'); await page.waitForTimeout(300);
  check('next page updates the page number ' + scheme, (await page.locator('#page-no').textContent()) === 'Page 2');
  await page.click('#research-this');
  check('cited-answer button carries the query over ' + scheme, (await page.inputValue('#objective')) === 'PEP 779 free-threaded Python');
  await page.goto(base + '#research');
  await axeRun(page, scheme + ' (research, empty)');
  let f = 0; const frame = async () => { if (scheme === 'light') await page.screenshot({ path: `${OUT}/frames/f${String(f++).padStart(3, '0')}.png` }); };
  await frame();
  await page.fill('#objective', 'What did PEP 779 change about free-threaded (no-GIL) Python in Python 3.14, and is the GIL-free build still optional?');
  await frame();
  await page.click('#plan-btn');
  await page.locator('#plan-list li').first().waitFor({ timeout: 5000 });
  check('plan preview lists queries ' + scheme, (await page.locator('#plan-list li').count()) === 3);
  await frame();
  await page.click('#start-btn');
  for (let i = 0; i < 14; i++) { await page.waitForTimeout(400); await frame(); }
  await page.waitForSelector('#report:not([hidden]) .finding', { timeout: 20000 });
  await page.waitForTimeout(300); await frame();
  check('report renders 4 findings ' + scheme, (await page.locator('.finding').count()) === 4);
  check('no console errors ' + scheme, errors.length === 0, errors.join(' | '));
  // Re-check the first citation of finding 2 (PEP 779 itself, S1): real verify_citation result.
  const btn = page.locator('.finding').nth(1).locator('button', { hasText: 'Re-check live' }).first();
  await btn.scrollIntoViewIfNeeded(); await frame();
  await btn.click();
  await page.locator('.finding').nth(1).locator('.badge', { hasText: 'Live page unchanged' }).first().waitFor({ timeout: 5000 });
  for (let i = 0; i < 4; i++) { await page.waitForTimeout(250); await frame(); }
  const badges = await page.locator('.finding').nth(1).locator('.cite').first().locator('.badge').allTextContents();
  check('live re-check badges ' + scheme, badges.includes('Live page unchanged') && badges.some(b => b.startsWith('✓ Snapshot intact')), badges.join(' / '));
  await axeRun(page, scheme + ' (report)');
  await page.screenshot({ path: `${OUT}/report-${scheme}.png`, fullPage: true });
  await page.locator('.finding').nth(1).screenshot({ path: `${OUT}/citation-${scheme}.png` });
  // AI Overview audit page (synthetic replay): past audits, a new audit, claims table with text verdicts
  await page.goto(base + '#audit');
  await page.locator('#audit-q').waitFor({ timeout: 5000 });
  check('audit tab is current ' + scheme, (await page.getAttribute('#tab-audit', 'aria-current')) === 'page');
  await axeRun(page, scheme + ' (audit, empty)');
  await page.fill('#audit-q', 'best gooseneck kettle');
  await page.click('#audit-past-btn');
  await page.locator('#audit-history-list li').first().waitFor({ timeout: 5000 });
  const pastN = await page.locator('#audit-history-list li').count();   // the replay keeps audits run in the light pass
  const latestPct = /(\d+%) citation fidelity/.exec(await page.locator('#audit-history-list li').first().textContent())?.[1];
  check('audit: past audits open with the latest shown ' + scheme, pastN >= 1 && (await page.locator('#audit-summary').textContent()).includes(latestPct + ' citation fidelity'), `${pastN} ${latestPct}`);
  await page.click('#audit-run-btn');
  await page.waitForFunction(n => document.querySelectorAll('#audit-history-list li').length === n + 1, pastN, { timeout: 5000 });
  const verdicts = await page.locator('#audit-claims-body .badge').allTextContents();
  check('audit: claims table shows verdicts as text ' + scheme, verdicts.length === 4 && verdicts.includes('Contradicted') && verdicts.includes('Supported elsewhere only'), verdicts.join(' / '));
  check('audit: past audits newest first ' + scheme, /\(latest\)/.test(await page.locator('#audit-history-list li').first().textContent()) && /50% citation fidelity/.test(await page.locator('#audit-history-list li').first().textContent()));
  check('audit: method line shown ' + scheme, /^Method: split:sentences/.test(await page.locator('#audit-method').textContent()));
  check('audit: query is in a shareable URL ' + scheme, (await page.evaluate(() => location.hash)) === '#audit?q=best+gooseneck+kettle');
  await axeRun(page, scheme + ' (audit result)');
  if (scheme === 'light') await page.screenshot({ path: `${OUT}/audit-${scheme}.png`, fullPage: true });
  await page.goto(base + '#audit'); await page.reload(); await page.keyboard.press('Tab'); await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
  check('audit: keyboard reaches the audit tab ' + scheme, (await page.evaluate(() => document.activeElement?.id)) === 'tab-audit');
  await page.keyboard.press('Tab');
  check('audit: then the device grid link ' + scheme, (await page.evaluate(() => document.activeElement?.getAttribute('href'))) === 'grid');
  await page.keyboard.press('Tab');
  check('audit: then the query box ' + scheme, (await page.evaluate(() => document.activeElement?.id)) === 'audit-q');
  check('no console errors after audit ' + scheme, errors.length === 0, errors.join(' | '));
  // keyboard: Tab reaches the four mode tabs, then the search box
  await page.goto(base); await page.keyboard.press('Tab');
  const first = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
  check('keyboard focus starts at the mode tabs ' + scheme, first === 'tab-search', first);
  for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
  const second = await page.evaluate(() => document.activeElement?.id);
  check('then the search box ' + scheme, second === 'q', second);
  await ctx.close();
}

// mobile + XSS: a hostile objective is rendered as text
const m = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
const mp = await m.newPage();
await mp.goto(base + '#job=' + JOB_ID);
await mp.waitForSelector('#report:not([hidden]) .finding', { timeout: 20000 });
const overflow = await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
check('no horizontal overflow at 390px', !overflow);
await mp.screenshot({ path: OUT + '/report-mobile.png', fullPage: false });
await mp.evaluate(() => { try { localStorage.setItem('es-history', JSON.stringify([{ id: 'rj_' + 'b'.repeat(24), q: '<img src=x onerror=alert(1)>', at: 1 }])); } catch {} });
await mp.goto(base + '#search?q=PEP+779&mode=compare&page=1&lang=en&safe=1');
await mp.locator('#results .result').first().waitFor({ timeout: 5000 });
check('search: no horizontal overflow at 390px', !(await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)));
await mp.goto(base + '#research'); await mp.click('.history-wrap summary');
const injected = await mp.evaluate(() => document.querySelectorAll('#history img').length);
check('history renders hostile text as text (no element injection)', injected === 0);
const evil = '<img src=x onerror=alert(1)><svg onload=alert(2)>';
await mp.goto(base + '#audit'); await mp.fill('#audit-q', evil); await mp.click('#audit-run-btn');
await mp.locator('#audit-claims-body tr').first().waitFor({ timeout: 5000 });
const aio = await mp.evaluate(() => ({ els: document.querySelectorAll('#audit-view img, #audit-view svg, #audit-view script').length, js: document.querySelectorAll('#audit-view a[href^="javascript:"]').length,
  text: document.querySelector('#audit-claims-body td')?.textContent || '' }));
check('audit renders hostile claims, quotes and URLs as text', aio.els === 0 && aio.js === 0 && aio.text.startsWith('<img'), JSON.stringify(aio));
check('audit: no horizontal overflow at 390px', !(await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)));
await m.close();

// Public site mode (APP_MODE=public): one search box; axe on every page, light and dark; results with engine and
// device tags; hostile text rendered as text; no horizontal overflow at 390px.
const { RateLimiter, ResponseCache } = await import(new URL('../site.mjs', import.meta.url).href);
const { UserLimits } = await import(new URL('../server.mjs', import.meta.url).href);
const siteCalls = [];
const siteGateway = { async call(tool, args) {
  if (tool !== 'search') return { status: 'unknown_tool', error: true };
  siteCalls.push(args);
  if (args.query === 'misread example') return { status: 'no_results', query: args.query, page: 1, results: [], left_out: {}, engines: { searxng: { state: 'failed', reason: 'off_topic_dropped:10' }, yacy: { state: 'zero_results' } } };
  return { status: 'ok', query: args.query, page: args.page, fetched_at: '2026-12-02T03:00:00.000Z', engines: { searxng: { state: 'results' }, yacy: { state: 'results' } }, left_out: {},
    results: Array.from({ length: 10 }, (_, i) => ({ url: `https://kettles.example/guide-${i}`, title: i === 0 ? '<img src=x onerror=alert(1)> Gooseneck kettle guide' : `Kettle guide ${i + 1}: a long title that has to wrap on a narrow phone screen without overflowing`, snippet: 'How to pour slowly and precisely for pour-over coffee, with a thermometer and a timer.', ranks: i % 2 ? { brave: i + 1 } : { brave: i + 1, yacy: i + 2 }, independent_sources: i % 2 ? 1 : 2, fused_rank: i + 1, capture: { device: 'desktop' } })) };
} };
const siteSrv = createApp({ gateway: siteGateway, limits: new UserLimits({ publicMode: true, searches: 1000, jobs: 0 }), site: { rate: new RateLimiter({ perMinute: 1000 }), cache: new ResponseCache({ ttlMs: 0 }) } });
await new Promise(r => siteSrv.listen(8793, '127.0.0.1', r));
const siteBase = 'http://127.0.0.1:8793/';
for (const scheme of ['light', 'dark']) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, colorScheme: scheme, deviceScaleFactor: 2, bypassCSP: true });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(siteBase); await axeRun(page, scheme + ' (public home)');
  check('site home: "What is SerpVet" links About and the repo ' + scheme, await page.locator('.what').isVisible() && (await page.locator('.what a[href="about"]').count()) === 1 && (await page.locator('.what a[href="https://github.com/j-zulick/serpvet"]').count()) === 1);
  await page.screenshot({ path: OUT + `/site-home-${scheme}.png` });
  check('site: focus reaches the search box first ' + scheme, await (async () => { await page.keyboard.press('Tab'); await page.keyboard.press('Tab'); await page.keyboard.press('Tab'); return (await page.evaluate(() => document.activeElement?.id)) === 'q'; })());
  await page.fill('#q', 'gooseneck kettle'); await page.keyboard.press('Enter');
  await page.locator('#results .result').first().waitFor({ timeout: 5000 });
  await axeRun(page, scheme + ' (public results)');
  const tags = await page.evaluate(() => ({ engines: document.querySelectorAll('#results .tag.engine').length, devices: document.querySelectorAll('#results .tag.device').length, injected: document.querySelectorAll('#results img, #results script').length, title: document.querySelector('#results .title')?.textContent || '' }));
  check('site: results carry engine and device tags ' + scheme, tags.engines >= 10 && tags.devices === 10, JSON.stringify(tags));
  check('site: hostile titles render as text ' + scheme, tags.injected === 0 && tags.title.startsWith('<img'), JSON.stringify(tags));
  const idx = await page.evaluate(() => [...document.querySelectorAll('#results .tag.indexes')].map(e => e.textContent));
  check('site: each result says how many independent indexes found it ' + scheme, idx.length === 10 && idx[0] === '2 independent indexes' && idx[1] === '1 index', idx.join(' / '));
  // search options: shown on a results page, kept in the address, sent to the gateway, carried by the paging link
  check('site: search options shown on a results page ' + scheme, await page.locator('#options').isVisible());
  await page.selectOption('#time', 'week'); await page.waitForFunction(() => location.search.includes('time=week'));
  await page.locator('#results .result').first().waitFor({ timeout: 5000 });
  check('site: an option is kept in the address and sent to the gateway ' + scheme, siteCalls.at(-1).time_range === 'week' && (await page.getAttribute('#next', 'href')).includes('time=week'), JSON.stringify(siteCalls.at(-1)));
  await axeRun(page, scheme + ' (public results with options)');
  // more from this site, then back to all sites, with the keyboard
  await page.locator('#results .more').first().focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.search.includes('site=kettles.example'));
  await page.locator('#results .result').first().waitFor({ timeout: 5000 });
  check('site: "More from this site" narrows to that site and keeps the options ' + scheme, siteCalls.at(-1).site === 'kettles.example' && siteCalls.at(-1).time_range === 'week' && await page.locator('#sitenote').isVisible() && (await page.locator('#results .more').count()) === 0, JSON.stringify(siteCalls.at(-1)));
  await axeRun(page, scheme + ' (public results, one site)');
  await page.click('#allsites'); await page.waitForFunction(() => !location.search.includes('site='));
  check('site: "Search all sites" goes back ' + scheme, siteCalls.at(-1).site === undefined && !(await page.locator('#sitenote').isVisible()));
  await page.locator('#results .result').first().waitFor({ timeout: 5000 });
  // an engine that answered a different question: the page says so, and doesn't say the engine was silent
  const odd = await ctx.newPage(); await odd.goto(siteBase + '?q=misread+example');
  await odd.waitForFunction(() => /No matching results/.test(document.querySelector('main').innerText), null, { timeout: 5000 });
  const oddText = await odd.locator('main').innerText();
  check('site: a misread query is explained ' + scheme, /Try again in a few minutes/.test(oddText) && /answered a different question/.test(oddText) && !/did not answer/.test(oddText), oddText.slice(-300));
  await axeRun(odd, scheme + ' (public, misread query)'); await odd.screenshot({ path: OUT + `/site-misread-${scheme}.png` }); await odd.close();
  // saved copy: a plain link to the Internet Archive's copy of each result
  const saved = await page.locator('#results .saved').first().getAttribute('href');
  check('site: each result links its saved copy ' + scheme, saved === 'https://web.archive.org/web/https://kettles.example/guide-0' && (await page.locator('#results .saved').count()) === 10, saved);
  // downloads of the page on screen: no new search, CSV with formula-safe cells, JSON with the query and results
  const before = siteCalls.length;
  const [csvDl] = await Promise.all([page.waitForEvent('download'), page.click('button[data-download="csv"]')]);
  const csvText = readFileSync(await csvDl.path(), 'utf8');
  const lines = csvText.trim().split(/\r\n/);
  check('site: CSV download of the page ' + scheme, /^serpvet-gooseneck-kettle-p1\.csv$/.test(csvDl.suggestedFilename()) && lines[0] === 'rank,title,url,host,engines,independent_indexes,device,snippet' && lines.length === 11 && lines[1].includes('brave:1 yacy:2'), csvDl.suggestedFilename() + ' ' + lines.length);
  const [jsonDl] = await Promise.all([page.waitForEvent('download'), page.click('button[data-download="json"]')]);
  const j = JSON.parse(readFileSync(await jsonDl.path(), 'utf8'));
  check('site: JSON download of the page, no new search ' + scheme, j.query === 'gooseneck kettle' && j.results.length === 10 && j.results[0].ranks.brave === 1 && siteCalls.length === before, JSON.stringify({ q: j.query, n: j.results?.length, calls: siteCalls.length - before }));
  // engines side by side: one column per engine, each in its own rank order, shared results marked
  await page.click('#view-engines'); await page.waitForFunction(() => location.search.includes('view=engines'));
  const cols = await page.evaluate(() => [...document.querySelectorAll('#byengine .engine-col')].map(c => ({ name: c.querySelector('h2').textContent, ranks: [...c.querySelectorAll('.rank')].map(r => r.textContent), shared: c.querySelectorAll('li.shared').length })));
  check('site: engines side by side ' + scheme, cols.length === 2 && cols[0].name === 'Brave' && cols[0].ranks.length === 10 && cols[0].ranks[0] === '#1' && cols[1].name === 'YaCy (own index)' && cols[1].ranks.length === 5 && cols[1].shared === 5 && !(await page.locator('#results').isVisible()), JSON.stringify(cols.map(c => [c.name, c.ranks.length, c.shared])));
  await axeRun(page, scheme + ' (public results, engines side by side)');
  // how this was found: every engine and rank, the index count, the capture conditions and the copy's age
  await page.click('#view-list');
  await page.locator('#results .how summary').first().click();
  const how = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#results .how')[0].querySelectorAll('dt')].map(dt => [dt.textContent, dt.nextElementSibling.textContent])));
  check('site: "How this was found" explains the result ' + scheme, how['Found by'] === 'Brave (rank 1), YaCy (own index) (rank 2)' && /^2 \(engines that share/.test(how['Independent indexes']) && how['Captured as'].startsWith('Desktop, signed out') && how['Fetched'] === '2026-12-02 03:00:00 UTC' && how['This copy'] === 'fresh', JSON.stringify(how));
  await axeRun(page, scheme + ' (public results, how this was found open)');
  // shareable link: the current address, options included, copied to the clipboard
  await page.evaluate(() => { window.__copied = null; navigator.clipboard.writeText = t => { window.__copied = t; return Promise.resolve(); }; });
  await page.click('#copylink');
  await page.waitForFunction(() => document.getElementById('copied').textContent !== '');
  const copied = await page.evaluate(() => [document.getElementById('copied').textContent, window.__copied, location.href]);
  check('site: "Copy link" copies the search address ' + scheme, copied[0] === 'Link copied' && copied[1] === copied[2] && copied[1].includes('time=week'), JSON.stringify(copied));
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('denied')); });
  await page.click('#copylink');
  await page.waitForFunction(() => !document.getElementById('linkbox').hidden);
  const box = await page.evaluate(() => [document.getElementById('linkbox').value, location.href, document.activeElement?.id]);
  check('site: without clipboard access the link is shown to copy ' + scheme, box[0] === box[1] && box[2] === 'linkbox', JSON.stringify(box));
  check('site: back to the list ' + scheme, await page.locator('#results').isVisible() && !(await page.locator('#byengine').isVisible()) && !(await page.evaluate(() => location.search.includes('view='))));
  await page.screenshot({ path: OUT + `/site-results-${scheme}.png` });
  for (const p of ['about', 'privacy', 'terms']) { await page.goto(siteBase + p); await axeRun(page, `${scheme} (public ${p})`); }
  check('site: no console errors ' + scheme, errors.length === 0, errors.join(' | '));
  await ctx.close();
}
const sm = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
const smp = await sm.newPage();
await smp.goto(siteBase + '?q=gooseneck+kettle'); await smp.locator('#results .result').first().waitFor({ timeout: 5000 });
check('site: no horizontal overflow at 390px', !(await smp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)));
await smp.screenshot({ path: OUT + '/site-results-mobile.png' });
await smp.goto(siteBase); check('site home: no horizontal overflow at 390px', !(await smp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)));
await sm.close(); siteSrv.close();

await browser.close(); srv.close();
finished = true;
