import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchService, allowedSite, cleanResults } from '../src/search.mjs';
import { cleanResults as cleanGoogleResults } from '../src/google-direct.mjs';

function fixture(t, handler, options={}) {
  const dir=mkdtempSync(join(tmpdir(),'research-search-'));let calls=[];let now=1000000;
  const config={version:'test',engines:[{name:'bing',enabled:true,categories:['general'],time_range_support:false},{name:'brave',enabled:true,categories:['general'],time_range_support:true}]};
  const fetcher=async url=>{
    const u=new URL(url);if(u.pathname==='/config')return Response.json(config);
    calls.push(u);return Response.json(await handler(u,calls.length));
  };
  const settings={url:'https://example.test',stateDir:dir,intervalMs:0,now:()=>now,fetcher,...options};
  let service=new SearchService(settings);
  t.after(()=>{service.close();rmSync(dir,{recursive:true,force:true});});
  return {get service(){return service;},calls,advance:ms=>now+=ms,restart(){service.close();service=new SearchService(settings);}};
}
const useful=u=>({results:[{url:'https://docs.searxng.org/dev/search_api.html',title:'Search API',content:'Official docs',engines:[u.searchParams.get('engines')]}],unresponsive_engines:[]});
test('site restriction rejects irrelevant results and falls back to a working engine',async t=>{
  const f=fixture(t,u=>u.searchParams.get('engines')==='brave'?{results:[{url:'https://example.com/unrelated',engines:['brave']}]}:useful(u));
  const r=await f.service.search({query:'site:docs.searxng.org search API'});
  assert.equal(r.status,'partial');assert.equal(r.results.length,1);assert.equal(r.attempts[0].status,'irrelevant_results_rejected');assert.deepEqual(r.results[0].engines,['bing']);
});
test('simultaneous identical requests coalesce and later use a persistent client cache',async t=>{
  const f=fixture(t,useful);
  await Promise.all([f.service.search({query:'SearXNG docs'},'a'),f.service.search({query:'SearXNG docs'},'a')]);
  assert.equal(f.calls.length,2);f.restart();assert.equal((await f.service.search({query:'SearXNG docs'},'a')).cache_hit,true);assert.equal(f.calls.length,2);
  await f.service.search({query:'SearXNG docs'},'b');assert.equal(f.calls.length,4);
});
test('rate-limited engine cooldown survives restart and a healthy alternative remains usable',async t=>{
  const f=fixture(t,u=>u.searchParams.get('engines')==='brave'?{results:[],unresponsive_engines:[['brave','Suspended: too many requests']]}:useful(u));
  let r=await f.service.search({query:'SearXNG docs'});assert.equal(r.status,'partial');assert.equal(r.attempts[0].status,'failed');
  f.restart();r=await f.service.search({query:'SearXNG Search API'});assert.equal(r.attempts[0].status,'cooldown');assert.equal(f.calls.length,3);
  f.advance(900001);await f.service.search({query:'SearXNG installation'});assert.equal(f.calls.length,5);
});
test('unsupported date filters fail before any engine search',async t=>{
  const f=fixture(t,useful);await assert.rejects(()=>f.service.search({query:'docs',engines:['bing'],time_range:'month'}),/time_range_not_supported/);assert.equal(f.calls.length,0);
});
test('direct Google and unsupported site syntax are rejected without a request',t=>{
  const f=fixture(t,useful);assert.throws(()=>f.service.search({query:'docs',engines:['google']}),/engine_not_allowed/);assert.throws(()=>allowedSite('site:example.com/path docs'),/unsupported_site_operator/);assert.equal(f.calls.length,0);
});
test('empty search does not claim success or disable the engine',async t=>{
  const f=fixture(t,()=>({results:[]}));const r=await f.service.search({query:'obscure absent term'});assert.equal(r.status,'degraded');assert.equal(f.service.status().engines.length,0);
});
test('duplicate URLs merge engine provenance',async t=>{
  const f=fixture(t,useful);const r=await f.service.search({query:'docs'});assert.equal(r.results.length,1);assert.deepEqual(r.results[0].engines,['brave','bing']);
});
test('unexpected engine provenance cannot be attributed to the requested engine',async t=>{
  const f=fixture(t,()=>({results:[{url:'https://docs.searxng.org/',engines:['google cse']}]}));
  const r=await f.service.search({query:'SearXNG docs'});assert.equal(r.status,'degraded');assert.equal(r.results.length,0);
  assert.ok(f.calls.every(u=>!u.searchParams.has('categories')));
});

test('engine redirect stubs with single-label hosts are dropped (live: http://go/v1/... from the open engines)', () => {
  const raw = [
    { url: 'http://go/v1/Acxi123', title: 'stub', engines: ['bing'] },
    { url: 'https://intranet/page', title: 'single label', engines: ['bing'] },
    { url: 'https://towing.example.com/f150', title: 'real', engines: ['bing'] },
    { url: 'https://trailing-dot.example.org./x', title: 'fqdn', engines: ['bing'] },
  ];
  const { results, rejected } = cleanResults(raw, [], 'bing');
  assert.deepEqual(results.map(r => r.url), ['https://towing.example.com/f150', 'https://trailing-dot.example.org./x']);
  assert.equal(rejected, 2);
  // Brave gives such links for some searches (searxng/searxng#6967)
  const brave = cleanResults([{ url: 'http://go/v1/Acxi123', title: 'stub', engines: ['brave'] }, { url: 'https://kettle.example.com/', title: 'real', engines: ['brave'] }], [], 'brave');
  assert.deepEqual([brave.results.map(r => r.url), brave.rejected], [['https://kettle.example.com/'], 1]);
  assert.deepEqual(cleanGoogleResults([{ url: 'http://go/v1/x' }, { url: 'https://a.example.net/p' }], 10).map(r => r.url), ['https://a.example.net/p']);
});

test('open-engine results lose tracking parameters (live: Bing added msockid to every link)', () => {
  const { results } = cleanResults([{ url: 'https://www.cars.example.com/used/fl?msockid=1d73faca&utm_source=x&page=2', title: 't', engines: ['bing'] }], [], 'bing');
  assert.equal(results[0].url, 'https://www.cars.example.com/used/fl?page=2');
});
