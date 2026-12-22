// SerpVet public search page. No framework, no cookies, no storage; everything rendered with textContent.
(() => {
  const $ = id => document.getElementById(id);
  const form = $('search'), input = $('q'), options = $('options'), siteNote = $('sitenote'), tools = $('tools'), byEngine = $('byengine'), list = $('results'), status = $('status'), pager = $('pager'), engines = $('engines');
  const LABELS = { searxng: 'Open engines', yacy: 'YaCy (own index)' };
  const DEVICE = { desktop: 'Desktop', mobile: 'Mobile', tablet: 'Tablet' };
  let ctrl = null, last = null;   // the page of results on screen, for the downloads and the engines view

  const params = () => new URLSearchParams(location.search);
  const say = (msg, kind = '') => { status.textContent = msg; status.className = 'status' + (kind ? ' ' + kind : ''); };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
  const engineName = e => LABELS[e] || e.replace(/(^|[ _-])([a-z])/g, (_, s, c) => (s ? ' ' : '') + c.toUpperCase());

  // Search options (time, language, safe search) live in the address, so a link or a reload keeps them.
  const OPTS = { time: ['', 'day', 'week', 'month', 'year'], lang: ['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'ja'], safe: ['1', '2', '0'] };
  const DEFAULT = { time: '', lang: 'en', safe: '1' };
  const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  const siteOf = p => { const d = (p.get('site') || '').trim().toLowerCase().replace(/^www\./, ''); return DOMAIN.test(d) ? d : ''; };
  const opts = p => ({ ...Object.fromEntries(Object.keys(OPTS).map(k => [k, OPTS[k].includes(p.get(k) || '') ? (p.get(k) || '') : DEFAULT[k]])), site: siteOf(p), view: viewOf(p) });
  function query(q, o, n = 1) {
    const p = new URLSearchParams({ q });
    for (const k of Object.keys(OPTS)) if (o[k] !== DEFAULT[k]) p.set(k, o[k]);
    if (o.site) p.set('site', o.site);
    if (o.view === 'engines') p.set('view', 'engines');
    if (n > 1) p.set('page', String(n));
    return p;
  }
  const viewOf = p => p.get('view') === 'engines' ? 'engines' : 'list';
  const indexes = n => n === 1 ? '1 index' : `${n} independent indexes`;
  function pageLink(a, q, n) { a.href = '?' + query(q, opts(params()), n).toString(); }

  function render(data, q, page) {
    list.replaceChildren();
    for (const r of data.results) {
      const li = el('li', 'result');
      const a = el('a', 'title', r.title); a.href = r.url; a.rel = 'noopener noreferrer nofollow';
      li.append(el('div', 'host', host(r.url)), a);
      if (r.snippet) li.append(el('p', 'snippet', r.snippet));
      const tags = el('p', 'tags');
      for (const e of r.engines) { const t = el('span', 'tag engine', `${engineName(e)} #${r.ranks[e]}`); t.title = `Rank ${r.ranks[e]} on ${engineName(e)}`; tags.append(t); }
      if (r.independent) { const t = el('span', 'tag indexes', indexes(r.independent)); t.title = 'Separate search indexes that found this page. Engines that share an index (Bing and Yahoo, for example) count once.'; tags.append(t); }
      tags.append(el('span', 'tag device', DEVICE[r.device] || r.device));
      const h = host(r.url), o = opts(params());
      if (!o.site && h && DOMAIN.test(h)) { const m = el('a', 'more', 'More from this site'); m.href = '?' + query(q, { ...o, site: h }).toString(); m.setAttribute('aria-label', `More results from ${h}`); tags.append(m); }
      const saved = el('a', 'saved', 'Saved copy'); saved.href = 'https://web.archive.org/web/' + r.url; saved.rel = 'noopener noreferrer nofollow';
      saved.setAttribute('aria-label', `Saved copy of this page at the Internet Archive`); tags.append(saved);
      li.append(tags, how(r, data));
      list.append(li);
    }
    last = {
      query: q, page, options: opts(params()), fetched_at: data.fetched_at || null, results: data.results,
      status: data.status ?? null,
      engine_statuses: data.engines ?? null,
      cached: typeof data.cached === 'boolean' ? data.cached : null,
    };
    tools.hidden = !data.results.length;
    showView(q);
    const found = data.results.length, only = opts(params()).site;
    const where = only ? ` on ${only}` : '';
    say(found ? (data.cached ? `Results for “${q}”${where} (saved a few minutes ago)` : `Results for “${q}”${where}`) : data.off_topic_dropped ? `No matching results for “${q}”${where}. What the engines found didn’t match your search. Try again in a few minutes, or change a word.` : `No results for “${q}”${where}.`);
    siteNote.hidden = !only;
    if (only) { const all = $('allsites'); all.href = '?' + query(q, { ...opts(params()), site: '' }).toString(); }
    const states = Object.entries(data.engines || {});
    engines.hidden = !states.length;
    engines.textContent = states.length ? 'Engines: ' + states.map(([n, s]) => `${engineName(n)} ${s === 'failed' && data.off_topic_dropped?.[n] ? 'answered a different question' : ({ results: 'answered', zero_results: 'found nothing', failed: 'did not answer', not_asked: 'not available' })[s] || s}`).join(' · ') : '';
    pager.hidden = !found && page === 1;
    $('prev').hidden = page <= 1; pageLink($('prev'), q, page - 1);
    $('next').hidden = found < 10 || page >= 10; pageLink($('next'), q, page + 1);
    $('pageno').textContent = `Page ${page}`;
  }

  // "How this was found": every engine and its rank, the independent-index count, the capture conditions and the
  // copy's age, from the data the page already has.
  function how(r, data) {
    const d = el('details', 'how'); d.append(el('summary', null, 'How this was found'));
    const dl = el('dl');
    const row = (k, v) => dl.append(el('dt', null, k), el('dd', null, v));
    row('Found by', r.engines.map(e => `${engineName(e)} (rank ${r.ranks[e]})`).join(', ') || 'unknown');
    if (r.independent) row('Independent indexes', `${r.independent} (engines that share an index, such as Bing and Yahoo, count once)`);
    row('Position here', `#${r.rank}, merged from every engine's rank`);
    row('Captured as', `${DEVICE[r.device] || r.device}, signed out, no location`);
    if (data.fetched_at) { const t = new Date(data.fetched_at); if (!Number.isNaN(t.getTime())) row('Fetched', t.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')); }
    row('This copy', data.cached ? 'saved from an identical search a few minutes ago' : 'fresh');
    d.append(dl);
    return d;
  }
  // Engines side by side: each engine's own list (by its rank), results more than one engine found marked.
  function drawEngines() {
    byEngine.replaceChildren();
    if (!last) return;
    const names = [...new Set(last.results.flatMap(r => r.engines))];
    for (const n of names) {
      const col = el('section', 'engine-col'); col.append(el('h2', null, engineName(n)));
      const ol = el('ol');
      for (const r of last.results.filter(x => x.ranks[n]).sort((a, b) => a.ranks[n] - b.ranks[n])) {
        const li = el('li', r.engines.length > 1 ? 'shared' : null);
        li.append(el('span', 'rank', `#${r.ranks[n]}`));
        const a = el('a', null, r.title); a.href = r.url; a.rel = 'noopener noreferrer nofollow'; li.append(a, el('span', 'host', host(r.url)));
        const others = r.engines.filter(e => e !== n).map(engineName);
        if (others.length) li.append(el('span', 'also', 'Also: ' + others.join(', ')));
        ol.append(li);
      }
      col.append(ol); byEngine.append(col);
    }
  }
  function showView(q) {
    const v = viewOf(params());
    $('view-list').setAttribute('aria-pressed', String(v === 'list')); $('view-engines').setAttribute('aria-pressed', String(v === 'engines'));
    list.hidden = v === 'engines'; byEngine.hidden = v !== 'engines';
    if (v === 'engines') drawEngines();
  }
  // Downloads of the page on screen: made in the browser, no new search.
  const CSV_COLUMNS = ['rank', 'title', 'url', 'host', 'engines', 'independent_indexes', 'device', 'snippet'];
  const cell = v => { let t = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  function csv(page) {
    const rows = page.results.map(r => [r.rank, r.title, r.url, host(r.url), r.engines.map(e => `${e}:${r.ranks[e]}`).join(' '), r.independent ?? '', r.device, r.snippet || '']);
    return [CSV_COLUMNS, ...rows].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
  }
  function download(kind) {
    if (!last) return;
    const body = kind === 'csv' ? csv(last) : JSON.stringify({
      source: 'SerpVet public search',
      ...last,
      capture: {
        scope: 'open_web',
        rank_kind: 'fused_display',
        location: null,
        upstream_session: null,
        organic_depth: null,
      },
    }, null, 2) + '\n';
    const name = `serpvet-${last.query.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 60).toLowerCase() || 'search'}-p${last.page}.${kind}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([body], { type: kind === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' }));
    a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function run() {
    const p = params(), q = (p.get('q') || '').trim(), page = Math.min(10, Math.max(1, Number.parseInt(p.get('page') || '1', 10) || 1));
    document.body.classList.toggle('home', !q);
    document.title = q ? `${q} · SerpVet search` : 'SerpVet search';
    const o = opts(p);
    input.value = q; list.replaceChildren(); pager.hidden = true; engines.hidden = true;
    for (const k of Object.keys(OPTS)) $(k).value = o[k];
    options.hidden = !q; siteNote.hidden = true; tools.hidden = true; byEngine.hidden = true; byEngine.replaceChildren(); last = null;
    if (!q) { say(''); return; }
    if (q.length < 2) { say('Type at least two characters.', 'warn'); return; }
    ctrl?.abort(); ctrl = new AbortController();
    say('Searching…');
    let res, data;
    try {
      const api = query(q, o, page); if (!api.has('page')) api.set('page', '1');
      res = await fetch('api/search?' + api, { headers: { 'x-requested-with': 'serpvet' }, signal: ctrl.signal });
      data = await res.json();
    } catch (e) { if (e.name !== 'AbortError') say('Search is unavailable right now. Try again in a moment.', 'bad'); return; }
    if (res.status === 429) { say(data.status === 'rate_limited' ? `Too many searches in a minute. Try again in ${data.retry_after_s || 60} seconds.` : 'Daily search limit reached for your connection. It resets at midnight UTC.', 'warn'); return; }
    if (!res.ok || data.error) { say(res.status === 400 ? 'That search is too short or too long.' : 'Search is unavailable right now. Try again in a moment.', 'bad'); return; }
    render(data, q, page);
  }

  form.addEventListener('submit', e => {
    e.preventDefault();
    const q = input.value.trim(); if (!q) return;
    history.pushState(null, '', '?' + query(q, opts(params())).toString());
    run();
  });
  options.addEventListener('change', () => {
    const q = (params().get('q') || '').trim(); if (!q) return;
    history.pushState(null, '', '?' + query(q, { time: $('time').value, lang: $('lang').value, safe: $('safe').value, site: siteOf(params()), view: viewOf(params()) }).toString());
    run();
  });
  async function copyLink() {
    const url = location.href, note = $('copied');
    try { await navigator.clipboard.writeText(url); note.textContent = 'Link copied'; }
    catch { const i = $('linkbox'); i.value = url; i.hidden = false; i.focus(); i.select(); note.textContent = 'Copy the link from the box'; }
    setTimeout(() => { note.textContent = ''; }, 4000);
  }
  tools.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || !last) return;
    if (b.id === 'copylink') return copyLink();
    if (b.dataset.download) return download(b.dataset.download);
    if (b.dataset.view) { history.replaceState(null, '', '?' + query(last.query, { ...opts(params()), view: b.dataset.view }, last.page).toString()); showView(last.query); }
  });
  const follow = e => { const a = e.target.closest('a.more, #allsites'); if (!a || e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); history.pushState(null, '', a.getAttribute('href')); run(); window.scrollTo(0, 0); };
  list.addEventListener('click', follow); siteNote.addEventListener('click', follow);
  pager.addEventListener('click', e => { const a = e.target.closest('a'); if (!a) return; e.preventDefault(); history.pushState(null, '', a.getAttribute('href')); run(); window.scrollTo(0, 0); });
  window.addEventListener('popstate', run);
  run();
})();
