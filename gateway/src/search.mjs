import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { z } from 'zod';
import { HtmlProvider } from './html-provider.mjs';
import {IndependentProvider} from './independent-provider.mjs';
import {routeQuery, queryKind, fuseResults, topicMatch, needsExpansion, ROUTING_VERSION} from './query-routing.mjs';
import { cleanUrl } from './google-results.mjs';

const RETRY_GAP_MS = 5000, RETRY_GAP_MAX_MS = 300000;
// Did the engine refuse this server (CAPTCHA, rate limit, access denied)? SearXNG also reports its own short pause after a
// timeout or an unreadable page as "Suspended: timeout": that is not a refusal. An unknown suspension counts as one.
const BRIEF = /time.?out|parsing|network|connection|protocol|crash|unexpected/i;
export const engineRefused = reason => /CAPTCHA|429|too.many|access.denied/i.test(reason) || (/suspend/i.test(reason) && !BRIEF.test(reason));
export const searchSchema = z.object({
  query: z.string().trim().min(2).max(2000),
  engines: z.array(z.string().min(1).max(60)).min(1).max(4).optional(),
  language: z.string().regex(/^[a-zA-Z-]{2,15}$/).default('en'),
  categories: z.enum(['general', 'news', 'science', 'it']).default('general'),
  time_range: z.enum(['day', 'month', 'year']).optional(),
  safesearch: z.enum(['0', '1', '2']).default('1'),
  pageno: z.number().int().min(1).max(10).default(1),
  num_results: z.number().int().min(1).max(20).default(8),
  allow_html_fallback: z.boolean().default(false),
  allow_independent_fallback:z.boolean().default(false),
}).strict();

export function allowedSite(query) {
  return [...query.matchAll(/(?:^|\s)site:([^\s]+)/gi)].map(m => {
    const raw = m[1].toLowerCase().replace(/\/$/, '');
    if (!/^[a-z0-9.-]+$/.test(raw) || raw.includes('..') || !raw.includes('.')) throw Error('unsupported_site_operator');
    return raw;
  });
}
export function cleanResults(results, sites, engine) {
  const seen = new Set(), out = [];
  let rejected = 0;
  for (const [sourceIndex, r] of results.entries()) {
    const provenance = Array.isArray(r.engines) ? r.engines : typeof r.engine === 'string' ? [r.engine] : [];
    if (!provenance.includes(engine) || provenance.some(e=>e!==engine)) { rejected++; continue; }
    let u;
    try { u = new URL(r.url); } catch { rejected++; continue; }
    // A public page has a dotted host. Single-label hosts (http://go/v1/…) are engine redirect stubs that can't be read.
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || !/\.[a-z0-9-]+$/i.test(u.hostname.replace(/\.$/, '')) || (sites.length && !sites.some(s => u.hostname === s || u.hostname.endsWith('.' + s)))) { rejected++; continue; }
    u.hash = '';
    const href = cleanUrl(u.href) || u.href;   // tracking parameters (utm_*, Bing's msockid, ...) removed
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ title: String(r.title || '').slice(0, 500), url: href, content: String(r.content || '').slice(0, 1400), engines: [engine], published_date: r.publishedDate || null, source_rank: sourceIndex+1 });
  }
  return { results: out, rejected };
}
const sha = v => createHash('sha256').update(v).digest('hex');
export class SearchService {
  constructor({ url, stateDir, engines = ['brave', 'bing'], intervalMs = 3000, ttlMs = 300000, now = Date.now, fetcher = fetch, htmlPolicy = null, htmlTransport, independentEnabled=false, independentFetcher, routingEnabled=false }) {
    this.url = new URL(url); this.engines = engines; this.intervalMs = intervalMs; this.ttlMs = ttlMs; this.now = now; this.fetcher = fetcher;
    if (!['https:', 'http:'].includes(this.url.protocol) || this.url.username || this.url.password || this.url.search || this.url.hash) throw Error('invalid_search_url');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(stateDir + '/search.sqlite');
    this.db.exec('PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS cache(k TEXT PRIMARY KEY, expires INTEGER, value TEXT); CREATE TABLE IF NOT EXISTS engines(name TEXT PRIMARY KEY, failures INTEGER, until INTEGER); CREATE TABLE IF NOT EXISTS metadata(k TEXT PRIMARY KEY, value INTEGER);');
    this.routingEnabled = routingEnabled;
    this.db.exec('CREATE TABLE IF NOT EXISTS routing_observations(engine TEXT, kind TEXT, samples INTEGER, successes INTEGER, topical_total REAL, PRIMARY KEY(engine,kind));');
    this.pending = new Map(); this.queue = Promise.resolve(); this.queued = 0; this.config = null;
    this.independent=independentEnabled ? new IndependentProvider({db:this.db,now,fetcher:independentFetcher,intervalMs}) : null;
    this.html = htmlPolicy ? new HtmlProvider({ db: this.db, policy: htmlPolicy, now, transport: htmlTransport, intervalMs }) : null;
  }
  async json(path, params) {
    const u = new URL(path, this.url); if (params) u.search = new URLSearchParams(params).toString();
    const response = await this.fetcher(u, { signal: AbortSignal.timeout(18000), redirect: 'error', headers: { Accept: 'application/json' } });
    if (!response.ok) throw Error('upstream_http_' + response.status);
    let bytes = 0, chunks = [];
    for await (const chunk of response.body) { bytes += chunk.length; if (bytes > 2_000_000) throw Error('upstream_response_too_large'); chunks.push(chunk); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  async capabilities() {
    if (!this.config || this.config.expires < this.now()) {
      const c = await this.json('/config');
      if (!Array.isArray(c.engines) || typeof c.version !== 'string') throw Error('invalid_capabilities');
      this.config = { expires: this.now() + 300000, value: c };
    }
    return this.config.value;
  }
  status() {
    return { routing: {enabled:this.routingEnabled,version:ROUTING_VERSION,allowed_engines:[...new Set([...this.engines,'duckduckgo'])],max_automatic_engine_requests:3,model_calls:0}, independent_fallback:this.independent?.status() || {enabled:false}, html_fallback: this.html ? this.html.status() : { enabled: false }, engines: this.db.prepare('SELECT name,failures,until FROM engines').all().map(x=>({ ...x, cooldown_until: x.until ? new Date(x.until).toISOString() : null })), pending_requests: this.queued, scope: 'gateway traffic only; existing monitoring is independent' };
  }
  // Pauses come in two kinds: refused (CAPTCHA, rate limit, access denied), which must be waited out, and one bad answer
  // (a page SearXNG couldn't read, a timeout), which the next request often doesn't repeat.
  meta(k) { return this.db.prepare('SELECT value FROM metadata WHERE k=?').get(k)?.value || 0; }
  setMeta(k, v) { this.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run(k, v); }
  // A caller with nothing else to show may ask a paused engine again, never a refused one: 5 seconds after the last retry,
  // and twice as long after each retry that fails (at most 5 minutes), so an engine that is really down is soon left alone.
  mayRetry(name) {
    const gap = Math.min(RETRY_GAP_MAX_MS, RETRY_GAP_MS * 2 ** Math.max(0, this.meta('retry_fails:' + name) - 1));
    if (!this.meta('brief:' + name) || this.meta('retried:' + name) > this.now() - gap) return false;
    this.setMeta('retried:' + name, this.now());
    return true;
  }
  failure(name, reason, { retried = null } = {}) {
    const refused = engineRefused(reason);
    this.setMeta('brief:' + name, refused ? 0 : 1);
    if (retried && !refused) {   // a failed retry leaves the pause as it was
      this.setMeta('retry_fails:' + name, Math.min(10, this.meta('retry_fails:' + name) + 1));
      return new Date(retried.until).toISOString();
    }
    const old = this.db.prepare('SELECT failures FROM engines WHERE name=?').get(name)?.failures || 0;
    const failures = Math.min(old + 1, 10);
    const base = refused ? 900000 : 60000;
    const until = this.now() + Math.min(21600000, base * 2 ** (failures - 1));
    this.db.prepare('INSERT OR REPLACE INTO engines VALUES (?,?,?)').run(name, failures, until);
    return new Date(until).toISOString();
  }
  // extra: one more engine asked because the first answer was off topic. It may be one paused after a bad answer (see
  // mayRetry; refusals still wait), and its empty answer is saved too, so repeating the search doesn't ask it again.
  search(input, clientID = 'local', signal, { extra = false } = {}) {
    const args = searchSchema.parse(input);
    const sites = allowedSite(args.query);
    const engines = [...new Set(args.engines || this.engines)];
    if (engines.some(e => (!this.engines.includes(e) && e !== 'duckduckgo') || e === 'google')) throw Error('engine_not_allowed');
    const key = sha(JSON.stringify([this.routingEnabled ? ROUTING_VERSION : 'verified-engine-html-v1', clientID, args, engines, this.html?.policy || null,!!this.independent,...(extra?['extra']:[])]));
    this.db.prepare('DELETE FROM cache WHERE expires<=?').run(this.now());
    const cached = this.db.prepare('SELECT value FROM cache WHERE k=? AND expires>?').get(key, this.now());
    if (cached) return Promise.resolve({ ...JSON.parse(cached.value), cache_hit: true });
    if (this.pending.has(key)) return this.pending.get(key);
    if (this.queued >= 8) return Promise.resolve({ status: 'busy', results: [], retry_after_seconds: 30 });
    this.queued++;
    const task = this.queue.then(() => this.run(args, engines, sites, key, signal, extra));
    this.queue = task.catch(() => {});
    this.pending.set(key, task);
    task.finally(() => { this.pending.delete(key); this.queued--; }).catch(()=>{});
    return task;
  }
  async run(args, engines, sites, key, signal, extra = false) {
    let config;
    try{config=await this.capabilities();}
    catch(error){
      if(!this.independent || !args.allow_independent_fallback || args.engines)throw error;
      const fallback=await this.independent.search(args,sites,signal);
      const out={status:fallback.results.length?'partial':'degraded',primary_status:'unavailable',query:args.query,results:fallback.results,attempts:[{provider:'primary_searxng',status:'failed',reason:'capabilities_unavailable'}],independent_fallback:fallback,checked_at:new Date(this.now()).toISOString(),cache_hit:false,limitations:['Primary service could not supply capabilities; only the separately validated independent provider was considered.']};
      if(out.results.length){this.db.prepare('INSERT OR REPLACE INTO cache VALUES (?,?,?)').run(key,this.now()+this.ttlMs,JSON.stringify(out));this.db.exec('DELETE FROM cache WHERE k IN (SELECT k FROM cache ORDER BY expires DESC LIMIT -1 OFFSET 1000)');}
      return out;
    }
    const metadata = new Map(config.engines.map(e => [e.name, e]));
    let routing=null;
    if(this.routingEnabled && !args.engines){
      routing=routeQuery({...args,now:this.now()},engines,config,this.db.prepare('SELECT name,until FROM engines').all(),this.db.prepare('SELECT * FROM routing_observations').all());
      engines=[...routing.initial,...routing.reserve];
      if(!engines.length && !routing.omitted.some(e=>e.reason==='cooldown')){
        if(routing.omitted.some(e=>e.reason==='time_range_not_supported'))throw Error('time_range_not_supported');
        if(routing.omitted.some(e=>e.reason==='category_not_supported'))throw Error('category_not_supported');
        throw Error('engine_unavailable');
      }
    }else{
      for (const name of engines) {
        const e = metadata.get(name);
        if (!e?.enabled) throw Error('engine_unavailable');
        if (!e.categories?.includes(args.categories)) throw Error('category_not_supported');
        if (args.time_range && e.time_range_support !== true) throw Error('time_range_not_supported');
      }
      if(this.routingEnabled)routing={version:ROUTING_VERSION,mode:'explicit',kind:queryKind(args),initial:engines,reserve:[],omitted:[],reason:'Exact requested engines; no expansion outside the request.'};
    }
    const results = new Map(), attempts = [], rankedEntries=[];
    for (const [engineIndex,name] of engines.entries()) {
      if(routing?.mode==='automatic' && engineIndex>=routing.initial.length && !needsExpansion(rankedEntries,args,attempts))break;
      const state = this.db.prepare('SELECT * FROM engines WHERE name=?').get(name);
      const retried = state?.until > this.now() && extra && this.mayRetry(name) ? state : null;
      if (state?.until > this.now() && !retried) { attempts.push({ engine: name, status: 'cooldown', retry_at: new Date(state.until).toISOString() }); continue; }
      const last = this.db.prepare("SELECT value FROM metadata WHERE k='last_search'").get()?.value || 0;
      const delay = Math.max(0, last + this.intervalMs - this.now());
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      this.db.prepare("INSERT OR REPLACE INTO metadata VALUES ('last_search',?)").run(this.now());
      try {
        // Sending categories alongside an explicit engine can broaden selection on this deployment.
        // Validate the engine's category above, then select only the engine on the wire.
        const p = { q: args.query, format: 'json', engines: name, language: args.language, safesearch: args.safesearch, pageno: String(args.pageno) };
        if (args.time_range) p.time_range = args.time_range;
        const data = await this.json('/search', p);
        if (!Array.isArray(data.results)) throw Error('invalid_search_response');
        const errors = (data.unresponsive_engines || []).filter(e => e[0] === name);
        if (errors.length) throw Error(String(errors[0][1]).slice(0, 160));
        const cleaned = cleanResults(data.results, sites, name);
        if(this.routingEnabled)this.observe(name,queryKind(args),true,cleaned.results.length?Math.max(...cleaned.results.map(r=>topicMatch(args.query,r))):0);
        if (!cleaned.results.length) {
          attempts.push({ engine: name, status: cleaned.rejected ? 'irrelevant_results_rejected' : 'no_results', rejected: cleaned.rejected });
          // No-result queries do not prove an engine outage and do not trip its breaker.
          continue;
        }
        this.db.prepare('INSERT OR REPLACE INTO engines VALUES (?,0,0)').run(name);
        if (retried) this.setMeta('retry_fails:' + name, 0);
        attempts.push({ engine: name, status: 'ok', accepted: cleaned.results.length, rejected: cleaned.rejected });
        rankedEntries.push({engine:name,results:cleaned.results});
        for (const r of cleaned.results) {
          const prior = results.get(r.url);
          if (prior) prior.engines.push(name); else results.set(r.url, r);
        }
      } catch (e) {
        if(this.routingEnabled)this.observe(name,queryKind(args),false,0);
        const reason = /^(upstream_http_\d+|upstream_response_too_large|invalid_search_response)$/.test(e.message) ? e.message : /captcha/i.test(e.message) ? 'upstream_captcha' : /too.many|suspend|429/i.test(e.message) ? 'upstream_rate_limited' : /access.denied/i.test(e.message) ? 'upstream_access_denied' : 'upstream_unavailable';
        attempts.push({ engine: name, status: 'failed', reason, retry_at: this.failure(name, e.message, { retried }) });
      }
    }
    const out = { status: results.size ? (attempts.every(a => a.status === 'ok') ? 'ok' : 'partial') : 'degraded', query: args.query, results: this.routingEnabled ? fuseResults(rankedEntries,args.query,{limit:args.num_results,siteRestricted:sites.length>0}) : [...results.values()].slice(0, args.num_results), attempts, checked_at: new Date(this.now()).toISOString(), cache_hit: false, limitations: ['Public upstream engine availability varies.', 'Site restrictions are validated against returned URL hosts; general semantic relevance still requires source review.', 'Cached search results are not fresh page fetches.'] };
    if(routing){out.routing={...routing,queried:attempts.filter(a=>a.status!=='cooldown').map(a=>a.engine)};out.limitations.push('Ranking uses source positions and lexical matching, not factual verification. Related engines may share an underlying index.');}
    if (!results.size && this.html && args.allow_html_fallback && !args.engines && args.categories === 'general' && args.pageno === 1) {
      const fallback = await this.html.search(args, sites, signal);
      out.primary_status = out.status;
      out.html_fallback = fallback;
      if (fallback.results.length) { out.status = 'partial'; out.results = fallback.results; }
      out.limitations.push('Optional HTML fallback has unknown engine attribution; inspect html_fallback.');
    }
    if(!out.results.length && this.independent && args.allow_independent_fallback && !args.engines && args.categories==='general' && args.pageno===1){
      const independent=await this.independent.search(args,sites,signal);out.primary_status=out.primary_status||out.status;out.independent_fallback=independent;
      if(independent.results.length){out.results=independent.results;out.status='partial';}
      out.limitations.push('Explicit independent fallback used or considered; see independent_fallback and provider provenance.');
    }
    // Cache useful discovery only; do not hide outages behind a success cache entry.
    const nothing = attempts.length > 0 && attempts.every(a => ['no_results', 'irrelevant_results_rejected'].includes(a.status));
    if (out.results.length || (extra && nothing)) {
      this.db.prepare('INSERT OR REPLACE INTO cache VALUES (?,?,?)').run(key, this.now() + this.ttlMs, JSON.stringify(out));
      this.db.exec('DELETE FROM cache WHERE k IN (SELECT k FROM cache ORDER BY expires DESC LIMIT -1 OFFSET 1000)');
    }
    return out;
  }
  observe(engine,kind,success,topical){
    this.db.prepare(`INSERT INTO routing_observations VALUES (?,?,1,?,?) ON CONFLICT(engine,kind) DO UPDATE SET samples=samples+1, successes=successes+excluded.successes, topical_total=topical_total+excluded.topical_total`).run(engine,kind,success?1:0,topical);
  }
  close() { this.db.close(); }
}
