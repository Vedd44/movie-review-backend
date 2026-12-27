const test=require('node:test');const assert=require('node:assert/strict');const express=require('express');
const {createCatalogProtection}=require('./catalogProtection');
async function fixture(t,options,handler){const app=express();app.use(createCatalogProtection({aliases:{},...options}));app.get('/movies/:id',handler);app.get('/movies/:id/reelbot-take',(req,res)=>res.json({take:true}));const server=app.listen(0);t.after(()=>server.close());return path=>fetch(`http://127.0.0.1:${server.address().port}${path}`);}
test('cached reads survive throttling; separate metadata budget and refill',async t=>{
let time=0,calls=0;const request=await fixture(t,{now:()=>time,burst:1,detailPerHour:3600,metadataPerHour:3600},(req,res)=>{calls++;res.json({id:req.params.id});});
assert.equal((await request('/movies/1')).status,200);const denied=await request('/movies/2');assert.equal(denied.status,429);assert.equal(denied.headers.get('retry-after'),'1');assert.match(denied.headers.get('cache-control'),/no-store/);assert.equal((await denied.json()).retry_after_seconds,1);
assert.equal((await request('/movies/1?unused=1')).headers.get('x-reelbot-catalog-cache'),'HIT');assert.equal((await request('/movies/1?view=metadata')).status,200);assert.equal((await request('/movies/1/reelbot-take')).status,200);
time=1000;assert.equal((await request('/movies/2')).status,200);assert.equal(calls,3);
});
test('coalesces concurrent reads; caches 404 but retries upstream failures',async t=>{
let calls=0;const request=await fixture(t,{},async(req,res)=>{calls++;await new Promise(resolve=>setTimeout(resolve,20));res.status(req.params.id==='404'?404:req.params.id==='500'?503:200).json({id:req.params.id});});
const pair=await Promise.all([request('/movies/1'),request('/movies/1')]);assert.ok(pair.every(r=>r.status===200));assert.equal(calls,1);await request('/movies/404');await request('/movies/404');assert.equal(calls,2);await request('/movies/500');await request('/movies/500');assert.equal(calls,4);
});
test('cache is bounded and expires',async t=>{let time=0,calls=0;const request=await fixture(t,{now:()=>time,maxEntries:1,ttl:100},(req,res)=>{calls++;res.json({id:req.params.id});});await request('/movies/1');await request('/movies/2');await request('/movies/1');assert.equal(calls,3);time=101;await request('/movies/1');assert.equal(calls,4);});

test('detail concurrency leaves metadata headroom, including person page metadata',async t=>{
 const app=express();app.use(createCatalogProtection({maxPending:3,metadataReserved:1,aliases:{}}));
 let unblock;const block=new Promise(resolve=>{unblock=resolve;});
 app.get('/movies/:id',async(req,res)=>{if(!req.query.view)await block;res.json({id:req.params.id});});
 app.get('/people/resolve/:slug',(req,res)=>res.json({name:req.params.slug}));
 const server=app.listen(0);t.after(()=>{unblock();server.close();});
 const base=`http://127.0.0.1:${server.address().port}`;
 const one=fetch(base+'/movies/1');const two=fetch(base+'/movies/2');
 await new Promise(resolve=>setTimeout(resolve,30));
 assert.equal((await fetch(base+'/movies/3')).status,429);
 assert.equal((await fetch(base+'/movies/4?view=metadata')).status,200);
 assert.equal((await fetch(base+'/people/resolve/christopher-nolan?view=metadata')).status,200);
 unblock();assert.equal((await one).status,200);assert.equal((await two).status,200);
});

test('a full sitemap crawl fits the public metadata budget while detail remains bounded',async t=>{
 const request=await fixture(t,{now:()=>0},(req,res)=>res.json({id:Number(req.params.id),canonical_slug:`movie-${req.params.id}`}));
 for(let id=1;id<=4000;id++) assert.equal((await request(`/movies/${id}?view=metadata`)).status,200,`metadata ${id}`);
 for(let id=1;id<=60;id++) assert.equal((await request(`/movies/${id}`)).status,200);
 assert.equal((await request('/movies/61')).status,429);
 assert.equal((await request('/movies/1?view=metadata')).headers.get('x-reelbot-catalog-cache'),'HIT');
});
test('numeric person redirects warm their canonical destination without another lookup',async t=>{
 const app=express();let calls=0;app.use(createCatalogProtection({metadataBurst:1,now:()=>0}));
 app.get('/person/:id',(req,res)=>{calls++;res.locals.verifiedPersonCanonicalSlug='fixture-person';res.json({id:Number(req.params.id),canonical_slug:'fixture-person'});});
 app.get('/people/resolve/:slug',(req,res)=>{calls++;res.json({id:1452046,canonical_slug:req.params.slug});});
 const server=app.listen(0);t.after(()=>server.close());const base=`http://127.0.0.1:${server.address().port}`;
 assert.equal((await fetch(base+'/person/1452046?view=metadata')).status,200);
 const destination=await fetch(base+'/people/resolve/fixture-person?view=metadata');assert.equal(destination.status,200);assert.equal(destination.headers.get('x-reelbot-catalog-cache'),'HIT');assert.equal(calls,1);
 assert.equal((await fetch(base+'/person/2?view=metadata')).status,429);
});

test('verified catalog aliases resolve through IDs, preserve views, and coalesce with numeric reads',async t=>{
 const app=express();let calls=0;app.use(createCatalogProtection({metadataBurst:1,now:()=>0}));
 app.get('/movies/:id',(req,res)=>{calls++;res.json({id:Number(req.params.id),canonical_slug:'dial-code-santa-claus-1990',view:req.query.view});});
 app.get('/movies/resolve/:slug',(req,res)=>res.status(404).json({error:'Search cannot resolve this title'}));
 const server=app.listen(0);t.after(()=>server.close());const base=`http://127.0.0.1:${server.address().port}`;
 const first=await fetch(base+'/movies/resolve/dial-code-santa-claus-1990?view=metadata');assert.equal(first.status,200);assert.deepEqual(await first.json(),{id:46959,canonical_slug:'dial-code-santa-claus-1990',view:'metadata'});
 assert.equal((await fetch(base+'/movies/46959?view=metadata')).status,200);assert.equal(calls,1);
 assert.equal((await fetch(base+'/movies/resolve/dial-code-santa-claus-2025?view=metadata')).status,200);assert.equal(calls,1);
});

test('year aliases never merge distinct remakes with the same title',async t=>{
 const app=express();app.use(createCatalogProtection({aliases:{'/movies/resolve/remake-1980':'/movies/10','/movies/resolve/remake-2000':'/movies/20'}}));
 app.get('/movies/:id',(req,res)=>res.json({id:Number(req.params.id)}));
 app.get('/movies/resolve/:slug',(req,res)=>res.status(404).json({error:'Unresolved title'}));
 const server=app.listen(0);t.after(()=>server.close());const base=`http://127.0.0.1:${server.address().port}`;
 assert.equal((await fetch(base+'/movies/resolve/remake-2025?view=metadata')).status,404);
 assert.equal((await (await fetch(base+'/movies/resolve/remake-1980?view=metadata')).json()).id,10);
});

test('an unlisted explicit year reaches the resolver despite a curated original',async t=>{
 const app=express();const resolved=[];
 app.use(createCatalogProtection());
 app.get('/movies/:id',(req,res)=>res.json({id:Number(req.params.id),canonical_slug:'psycho-1960'}));
 app.get('/movies/resolve/:slug',(req,res)=>{
  resolved.push([req.params.slug,req.query.view || 'detail']);
  if(req.params.slug==='psycho-1998')return res.json({id:11252,canonical_slug:'psycho-1998'});
  if(req.params.slug==='psycho-2098')return res.status(503).json({error:'Fixture unavailable'});
  return res.status(404).json({error:'Movie not found'});
 });
 const server=app.listen(0);t.after(()=>server.close());
 const url=path=>fetch('http://127.0.0.1:'+server.address().port+'/movies/resolve/'+path);
 for(const suffix of ['?view=metadata','']){
  assert.equal((await (await url('psycho-1960'+suffix)).json()).id,539);
  assert.equal((await (await url('psycho-1998'+suffix)).json()).id,11252);
 }
 assert.deepEqual(resolved,[['psycho-1998','metadata'],['psycho-1998','detail']]);
 assert.equal((await url('psycho-2097?view=metadata')).status,404);
 const unavailable=await url('psycho-2098?view=metadata');
 assert.equal(unavailable.status,503);assert.equal(unavailable.headers.get('cache-control'),'no-store');
 assert.equal((await (await url('psycho?view=metadata')).json()).id,539);
});

test('retry hint preserves a long admission delay without relaxing the limit', async t => {
 const request=await fixture(t,{now:()=>0,burst:1,detailPerHour:60},(req,res)=>res.json({id:Number(req.params.id)}));
 assert.equal((await request('/movies/1')).status,200);
 const denied=await request('/movies/2');
 assert.equal(denied.status,429);assert.equal(denied.headers.get('retry-after'),'60');
 assert.deepEqual(await denied.json(),{error:'Please try again shortly',retry_after_seconds:60,catalog_limit:'tokens'});
 assert.equal((await request('/movies/2')).status,429);
 assert.equal((await request('/movies/1')).status,200);
});
test('serves bounded stale metadata only when admission rejects', async t => {
    let time = 0, calls = 0;
    const request = await fixture(t, {now:()=>time, ttl:100, metadataBurst:1, metadataPerHour:1}, (req,res)=>{calls++;res.json({id:req.params.id});});
    assert.equal((await request('/movies/1?view=metadata')).status, 200);
    time = 101;
    const stale = await request('/movies/1?view=metadata');
    assert.equal(stale.status, 200);
    assert.deepEqual(await stale.json(), {id:'1'});
    assert.equal(stale.headers.get('x-reelbot-catalog-cache'), 'STALE');
    assert.equal(stale.headers.get('cache-control'), 'public, max-age=0, s-maxage=60');
    assert.equal(calls, 1);
    assert.equal((await request('/movies/2?view=metadata')).status, 429);
    time = 6 * 3600000 + 101;
    assert.equal((await request('/movies/2?view=metadata')).status, 200);
    assert.equal((await request('/movies/1?view=metadata')).status, 429);
    assert.equal(calls, 2);
});
test('expired detail and 404 entries do not fall back to stale', async t => {
    let time = 0;
    const detail = await fixture(t, {now:()=>time, ttl:100, burst:1, detailPerHour:1}, (req,res)=>res.json({id:req.params.id}));
    const missing = await fixture(t, {now:()=>time, metadataBurst:1, metadataPerHour:1}, (req,res)=>res.status(404).json({error:'Not found'}));
    assert.equal((await detail('/movies/1')).status, 200);
    assert.equal((await missing('/movies/404?view=metadata')).status, 404);
    time = 300001;
    const deniedDetail = await detail('/movies/1');
    const deniedMissing = await missing('/movies/404?view=metadata');
    assert.equal(deniedDetail.status, 429);
    assert.equal(deniedMissing.status, 429);
    assert.equal(deniedDetail.headers.get('cache-control'), 'no-store');
    assert.equal(deniedMissing.headers.get('cache-control'), 'no-store');
    });
test('coalesced failed lookup can use bounded stale metadata', async t => {
    let time = 0, calls = 0, fail = false, started, unblock;
    const entered = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { unblock = resolve; });
    const request = await fixture(t, {now:()=>time, ttl:100, metadataBurst:2}, async (req,res)=>{
        calls++;
        if (fail) { started(); await gate; return res.status(503).json({error:'upstream'}); }
        res.json({id:req.params.id});
    });
    assert.equal((await request('/movies/1?view=metadata')).status, 200);
    time = 101; fail = true;
    const first = request('/movies/1?view=metadata');
    await entered;
    const second = request('/movies/1?view=metadata');
    await new Promise(resolve => setTimeout(resolve, 30));
    unblock();
    const initial=await first; assert.equal(initial.status,200); assert.equal(initial.headers.get('x-reelbot-catalog-cache'),'STALE');
    const fallback = await second;
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.get('x-reelbot-catalog-cache'), 'STALE');
    assert.deepEqual(await fallback.json(), {id:'1'});
    assert.equal(calls, 2);
});

test('limited requests retain the same response and emit bounded non-identifying diagnostics',async t=>{
 let clock=0;
 const events=[];
 const logger=report=>events.push(report);
 const request=await fixture(t,{now:()=>clock,burst:1,detailPerHour:1,reportLimited:logger},(req,res)=>res.json({id:Number(req.params.id),canonical_slug:'verified-film-2000'}));
 assert.equal((await request('/movies/1')).status,200);
 const hit=await request('/movies/1');
 assert.equal(hit.headers.get('x-reelbot-catalog-cache'),'HIT');
 assert.equal((await request('/movies/2')).status,429);
 assert.equal((await request('/movies/2')).status,429);
 assert.equal((await request('/movies/2?view=metadata')).status,200);
 clock=60_000;
 const denied=await request('/movies/3');
 assert.equal(denied.status,429);
 assert.deepEqual(await denied.json(),{error:'Please try again shortly',retry_after_seconds:3540,catalog_limit:'tokens'});
 assert.deepEqual(events,[
  {kind:'detail',reason:'tokens',count:1,pending:0,detailPending:0,routeMix:{movie_id:1}},
  {kind:'detail',reason:'tokens',count:2,pending:0,detailPending:0,routeMix:{movie_id:2}},
 ]);
});

test('reports a detail concurrency rejection without consuming reserved metadata capacity',async t=>{
 const app=express(),reports=[];
 let release,entered;
 const waiting=new Promise(resolve=>{release=resolve;});
 const started=new Promise(resolve=>{entered=resolve;});
 app.use(createCatalogProtection({maxPending:2,metadataReserved:1,aliases:{},now:()=>0,reportLimited:report=>reports.push(report)}));
 app.get('/movies/:id',async(req,res)=>{if(!req.query.view){entered();await waiting;}res.json({id:Number(req.params.id)});});
 const server=app.listen(0);t.after(()=>{release();server.close();});
 const base=`http://127.0.0.1:${server.address().port}`;
 const first=fetch(base+'/movies/1');await started;
 assert.equal((await fetch(base+'/movies/2')).status,429);
 assert.equal((await fetch(base+'/movies/2?view=metadata')).status,200);
 assert.deepEqual(reports,[{kind:'detail',reason:'concurrency',count:1,pending:1,detailPending:1,routeMix:{movie_id:1}}]);
 release();assert.equal((await first).status,200);
});

test('a numeric detail read cannot override an ambiguous title and year slug',async t=>{
 const app=express();let resolutions=0;let lookups=0;
 app.use(createCatalogProtection({aliases:{'/movies/resolve/approved-film-2000':'/movies/3'}}));
 app.get('/movies/:id',(req,res)=>{lookups++;res.json({id:Number(req.params.id),canonical_slug:req.params.id==='3'?'approved-film-2000':'same-film-2000'});});
 app.get('/movies/resolve/:slug',(req,res)=>{resolutions++;res.json({id:2,canonical_slug:req.params.slug});});
 const server=app.listen(0);t.after(()=>server.close());
 const base=`http://127.0.0.1:${server.address().port}`;
 assert.equal((await (await fetch(base+'/movies/1')).json()).id,1);
 assert.equal((await (await fetch(base+'/movies/resolve/same-film-2000')).json()).id,2);
 const fromSlug=await fetch(base+'/movies/2');
 assert.equal(fromSlug.headers.get('x-reelbot-catalog-cache'),'HIT');
 assert.equal((await fromSlug.json()).id,2);
 assert.equal((await (await fetch(base+'/movies/3')).json()).id,3);
 const staticAlias=await fetch(base+'/movies/resolve/approved-film-2000');
 assert.equal(staticAlias.headers.get('x-reelbot-catalog-cache'),'HIT');
 assert.equal((await staticAlias.json()).id,3);
 assert.equal(resolutions,1);assert.equal(lookups,2);
});

test('identical person views share pending, fresh and bounded stale records across token buckets',async t=>{
 let clock=0, calls=0, release, entered;
 const ready=new Promise(resolve=>{entered=resolve;});
 const gate=new Promise(resolve=>{release=resolve;});
 const app=express();
 app.use(createCatalogProtection({now:()=>clock,ttl:100,burst:1,metadataBurst:1,detailPerHour:1,metadataPerHour:1, aliases:{}}));
 app.get('/person/:id',async(req,res)=>{calls++;if(calls===1){entered();await gate;}res.json({id:Number(req.params.id),canonical_slug:'person-fixture',movie_credits:[{id:3}]});});
 const server=app.listen(0);t.after(()=>{release();server.close();});
 const base=`http://127.0.0.1:${server.address().port}`;
 const detail=fetch(base+'/person/1');await ready;
 const metadata=fetch(base+'/person/1?view=metadata');
 release();
 const [a,b]=await Promise.all([detail,metadata]);
 assert.deepEqual(await a.json(),await b.json());assert.equal(calls,1);
 // The coalesced request didn't spend a metadata token.
 assert.equal((await fetch(base+'/person/2?view=metadata')).status,200);assert.equal(calls,2);
 clock=101;
 const stale=await fetch(base+'/person/1?view=metadata');
 assert.equal(stale.headers.get('x-reelbot-catalog-cache'),'STALE');
 assert.deepEqual(await stale.json(),{id:1,canonical_slug:'person-fixture',movie_credits:[{id:3}]});
 const cold=await fetch(base+'/person/3');
 assert.equal(cold.status,429);
 assert.equal(calls,2);
 clock=6*3600000+101;
 assert.equal((await fetch(base+'/person/1')).headers.get('x-reelbot-catalog-cache'),'MISS');
 assert.equal(calls,3);
});

test('warm exact movie detail survives throttling within existing stale window, without stale watch offers',async t=>{
 let clock=0,calls=0;
 const request=await fixture(t,{now:()=>clock,ttl:100,burst:1,detailPerHour:1},(req,res)=>{
  calls++;
  const id=Number(req.params.id);
  res.json({id,canonical_slug:'verified-film-2000',title:'Verified Film',trailer:{key:'test'},watch_providers:{region:'US',subscription:[{name:'Fixture'}]},availability_status:{physical:true}});
 });
 const healthy=await request('/movies/1');assert.equal((await healthy.json()).watch_providers.region,'US');
 clock=101;
 const fallback=await request('/movies/1');
 assert.equal(fallback.status,200);
 assert.equal(fallback.headers.get('x-reelbot-catalog-cache'),'STALE');
 assert.equal(fallback.headers.get('cache-control'),'public, max-age=0, s-maxage=60');
 assert.deepEqual(await fallback.json(),{id:1,canonical_slug:'verified-film-2000',title:'Verified Film',trailer:{key:'test'},watch_providers:null,availability_status:null,catalog_stale:true});
 assert.equal((await request('/movies/2')).status,429);
 assert.equal(calls,1);
 clock=6*3600000+101;
 const fresh=await request('/movies/1');
 assert.equal(fresh.headers.get('x-reelbot-catalog-cache'),'MISS');
 assert.equal((await fresh.json()).watch_providers.region,'US');
 assert.equal(calls,2);
});

test('a movie view never consumes another view’s cached body and an ambiguous stale slug is unavailable',async t=>{
 let clock=0, calls=0;
 const app=express();
 app.use(createCatalogProtection({now:()=>clock,ttl:100,burst:1,detailPerHour:1,aliases:{}}));
 app.get('/movies/resolve/:slug',(req,res)=>{calls++;res.json({id:1,canonical_slug:'a-canonical-film-2000',source:req.query.view||'detail'});});
 const server=app.listen(0);t.after(()=>server.close());
 const base=`http://127.0.0.1:${server.address().port}`;
 const route=base+'/movies/resolve/alternate-title';
 const detail=await fetch(route);
 assert.equal((await detail.json()).source,'detail');
 const metadata=await fetch(route+'?view=metadata');
 assert.equal((await metadata.json()).source,'metadata');
 assert.equal(calls,2);
 clock=101;
 const rejected=await fetch(route);
 assert.equal(rejected.status,429);assert.equal(calls,2);
});

test('only a verified alias may share stale detail with the numeric movie path',async t=>{
 let clock=0;
 const request=await fixture(t,{now:()=>clock,ttl:100,burst:1,detailPerHour:1,aliases:{'/movies/resolve/approved-2000':'/movies/3'}},(req,res)=>res.json({id:3,canonical_slug:'approved-2000'}));
 assert.equal((await request('/movies/3')).status,200);
 clock=101;
 assert.equal((await request('/movies/resolve/approved-2025')).status,429);
 const verified=await request('/movies/resolve/approved-2000');
 assert.equal(verified.headers.get('x-reelbot-catalog-cache'),'STALE');
 assert.equal((await verified.json()).id,3);
});

test('cold exact catalog routes still work when novel URLs exhaust shared tokens', async t => {
  const app=express();
  const attempts=[];
  app.use(createCatalogProtection({
    now:()=>0, burst:10, metadataBurst:10,
    aliases:{'/movies/resolve/other-2000':'/movies/42'},
    exactAliases:{'/movies/resolve/rope-1948':'/movies/1580','/people/resolve/thomas-kail':'/person/1485823'},
  }));
  app.get('/movies/:id',(req,res)=>{
    const id=Number(req.params.id);
    attempts.push([id,req.query.view||'detail']);
    res.json({id,canonical_slug:id===1580?'rope-1948':id===42?'other-2000':`film-${id}`});
  });
  app.get('/person/:id',(req,res)=>{
    attempts.push([Number(req.params.id),req.query.view||'detail']);
    res.json({id:Number(req.params.id),canonical_slug:'thomas-kail',movie_credits:[{id:42}]});
  });
  app.get('/movies/resolve/:slug',(req,res)=>res.status(404).json({error:'Unknown film'}));
  const server=app.listen(0);t.after(()=>server.close());const base=`http://127.0.0.1:${server.address().port}`;
  const request=path=>fetch(base+path);
  for(let id=1;id<=8;id++) assert.equal((await request('/movies/'+id)).status,200);
  for(let id=31;id<=39;id++) assert.equal((await request('/movies/'+id+'?view=metadata')).status,200);
  assert.equal((await request('/movies/19')).status,429);
  const wrongYear=await request('/movies/resolve/rope-2025');
  assert.equal(wrongYear.status,429); // No reserve and no rewrite to Rope (1948).
  assert.equal((await request('/movies/01580')).status,429);
  assert.equal((await request('/movies/resolve/other-2025')).status,429); // Old redirect rule does not qualify.
  const meta=await request('/movies/resolve/rope-1948?view=metadata');
  assert.equal(meta.status,200);assert.equal((await meta.json()).id,1580);
  const film=await request('/movies/1580');
  assert.equal(film.status,200);assert.equal((await film.json()).canonical_slug,'rope-1948');
  const sameFilm=await request('/movies/resolve/rope-1948');
  assert.equal(sameFilm.headers.get('x-reelbot-catalog-cache'),'HIT');
  const person=await request('/people/resolve/thomas-kail');
  assert.equal(person.status,200);assert.equal((await person.json()).id,1485823);
  assert.equal((await request('/person/1485823?view=metadata')).headers.get('x-reelbot-catalog-cache'),'HIT');
  assert.equal((await request('/movies/resolve/other-2000')).status,429);
  assert.equal(attempts.filter(([,view])=>view==='detail').length,10);
  assert.equal(attempts.filter(([,view])=>view==='metadata').length,10);
});

test('the reserve refills only its share and cannot bypass the concurrency cap', async t => {
  let now=0, release;
  const started=new Promise(resolve=>{
    release={entered:resolve};
  });
  const blocked=new Promise(resolve=>{release.finish=resolve;});
  const app=express();
  app.use(createCatalogProtection({
    now:()=>now,burst:5,detailPerHour:3600,maxPending:2,metadataReserved:1,
    aliases:{'/movies/resolve/known-2000':'/movies/80','/movies/resolve/also-known-2001':'/movies/81'},
  }));
  app.get('/movies/:id',async(req,res)=>{
    const id=Number(req.params.id);
    if(id===1) {release.entered();await blocked;}
    res.json({id,canonical_slug:`film-${id}`});
  });
  const server=app.listen(0);t.after(()=>{release.finish();server.close();});const base=`http://127.0.0.1:${server.address().port}`;
  const send=id=>fetch(base+'/movies/'+id);
  const pending=send(1);await started;
  assert.equal((await send(80)).status,429);
  release.finish();assert.equal((await pending).status,200);
  for(const id of [2,3,4,80]) assert.equal((await send(id)).status,200);
  assert.equal((await send(81)).status,429);
  now=1000;assert.equal((await send(81)).status,429); // Only 0.8 shared + 0.2 reserved.
  now=1250;assert.equal((await send(5)).status,200); // Shared adds one token.
  now=5000;for(const id of [6,7,8,81]) assert.equal((await send(id)).status,200);
  assert.equal((await send(9)).status,429);
});

test('fresh independently verified movie routes use a carved-out detail lane without increasing the budget', async t => {
  const app = express();
  const aliases = Object.fromEntries(Array.from({length:10},(_,i)=>[`/movies/resolve/approved-${i}-2026`,`/movies/${80+i}`]));
  app.use(createCatalogProtection({ now:()=>0, aliases }));
  const attempts = [];
  app.get('/movies/:id',(req,res)=>{
    const id=Number(req.params.id);
    attempts.push([req.path, req.query.view]);
    res.json({id,canonical_slug:`film-${id}-2026`,...(req.query.view ? {} : {trailer:{key:'fixture'}})});
  });
  app.get('/movies/resolve/:slug',(req,res)=>{
    const s=req.params.slug;
    attempts.push([req.path, req.query.view]);
    const id=Number(s.match(/^film-(\d+)-2026$/)?.[1]);
    if(!id || id===65 && !req.query.view) return res.status(404).json({error:'Movie not found'});
    res.json({id,canonical_slug:s,...(req.query.view ? {} : {trailer:{key:'fixture'}})});
  });
  const server=app.listen(0); t.after(()=>server.close());
  const get=path=>fetch(`http://127.0.0.1:${server.address().port}${path}`);
  assert.equal((await get('/movies/resolve/film-65-2026?view=metadata')).status,200);
  assert.equal((await get('/movies/resolve/film-65-2026')).status,404);
  for(const id of [61,62,63,66]) assert.equal((await get(`/movies/resolve/film-${id}-2026?view=metadata`)).status,200);
  for(const id of [64,67]) assert.equal((await get(`/movies/${id}?view=metadata`)).status,200);
  assert.equal((await get('/movies/66')).status,200);
  for(let id=100;id<146;id++) assert.equal((await get(`/movies/${id}`)).status,200);
  for(const path of ['/movies/68','/movies/resolve/film-61-2025','/movies/resolve/film-67-2026']) {
    assert.equal((await get(path)).status,429);
  }
  assert.equal((await get('/movies/resolve/film-65-2026')).status,404);
  const reused=await get('/movies/resolve/film-66-2026');
  assert.equal(reused.headers.get('x-reelbot-catalog-cache'),'HIT');
  assert.equal((await reused.json()).trailer.key,'fixture');
  const slug=await get('/movies/resolve/film-61-2026');
  assert.equal(slug.status,200); assert.equal((await slug.json()).id,61);
  const numeric=await get('/movies/62');
  assert.equal(numeric.status,200); assert.equal((await numeric.json()).id,62);
  assert.equal((await get('/movies/64')).status,429);
  assert.equal((await get('/movies/63')).status,429);
  for(let id=80;id<89;id++) assert.equal((await get(`/movies/${id}`)).status,200);
  assert.equal((await get('/movies/89')).status,429);
  assert.equal(attempts.filter(([,view])=>!view).length,59); // The final reserved slot is for verified people.
});

test('expired metadata proof cannot qualify a movie detail request for the verified lane', async t=>{
  let clock=0;
  const send=await fixture(t,{ now:()=>clock, ttl:50, burst:20, detailPerHour:1,
    aliases:{'/movies/resolve/known-2026':'/movies/80'} },(req,res)=>{
    const id=Number(req.params.id);
    res.json({id,canonical_slug:`film-${id}-2026`});
  });
  assert.equal((await send('/movies/61?view=metadata')).status,200);
  for(let id=100;id<116;id++) assert.equal((await send(`/movies/${id}`)).status,200);
  clock=51;
  assert.equal((await send('/movies/61')).status,429);
  assert.equal((await send('/movies/80')).status,200);
});

test("detail proofs from warm exact movie credits: preserve person and film reserves and exact slug authority",async t=>{
 const app=express();let detailCalls=0; const aliases=Object.fromEntries(Array.from({length:12},(_,i)=>["/movies/resolve/approved-"+i+"-2026","/movies/"+(900+i)]));
 app.use(createCatalogProtection({now:()=>0,aliases}));
 function movie(r,s,id,canonical_slug){if(!r.query.view) detailCalls++;
  s.json({id,canonical_slug,director_credit:{id:555,canonical_path:"/person/555"},top_cast_credits:[{id:556,canonical_path:"/person/556"},{id:557,canonical_path:"/person/888"}]});
 }
 app.get("/movies/:id",(r,s)=>movie(r,s,+r.params.id,"film-"+r.params.id+"-2026"));
 app.get("/movies/resolve/:slug",(r,s)=>movie(r,s,+r.params.slug.split("-")[1],r.params.slug));
 app.get("/person/:id",(r,s)=>{if(!r.query.view)detailCalls++;s.locals.verifiedPersonCanonicalSlug="same-name";s.json({id:+r.params.id,name:"Same Name",canonical_slug:"same-name",movie_credits:[{id:42}]});});
 app.get("/people/resolve/:slug",(r,s)=>s.json({id:999,canonical_slug:r.params.slug}));
 const server=app.listen(0);t.after(()=>server.close());const get=p=>fetch("http://127.0.0.1:"+server.address().port+p);
 for(let i=61;i<=63;i++)assert.equal((await get("/movies/resolve/film-"+i+"-2026?view=metadata")).status,200);
 for(let i=1;i<=48;i++)assert.equal((await get("/movies/"+i)).status,200);
 for(const suffix of ["/people/resolve/same-name","/person/557","/person/888","/person/666"])assert.equal((await get(suffix)).status,429,suffix);
 for(let i=61;i<=62;i++)assert.equal((await get("/movies/"+i)).status,200);
 assert.equal((await get("/movies/63")).status,429);
 const credited=await get("/person/555");assert.equal(credited.status,200);assert.equal((await credited.json()).id,555);
 const canonical=await get("/people/resolve/same-name");assert.equal(canonical.headers.get("x-reelbot-catalog-cache"),"HIT");assert.equal((await canonical.json()).id,555);
 assert.equal((await get("/person/556")).status,429);
 for(let i=900;i<909;i++)assert.equal((await get("/movies/"+i)).status,200);
 assert.equal((await get("/movies/909")).status,429);assert.equal(detailCalls,60);
});
test("credited person metadata rescue cannot expand budget or use unrouted names; expiry preserves no-store",async t=>{
 let now=0,fail=false;const app=express();const aliases=Object.fromEntries(Array.from({length:10},(_,i)=>["/movies/resolve/known-"+i,"/movies/"+(91+i)]));
 app.use(createCatalogProtection({now:()=>now,metadataBurst:100,metadataPerHour:1,ttl:50,aliases}));
 app.get("/movies/:id",(r,s)=>s.json({id:+r.params.id,canonical_slug:"fixture-"+r.params.id+"-2026",director_credit:{id:700,canonical_path:"/person/700"} , top_cast_credits:[{id:701,canonical_path:"/person/701"}]}));
 app.get("/person/:id",(r,s)=>s.set("Cache-Control","public, s-maxage=21600").status(fail?503:200).json(fail?{error:"fixture"}:{id:+r.params.id,canonical_slug:"fixture-person",movie_credits:[]}));
 const srv=app.listen(0);t.after(()=>srv.close()); const get=p=>fetch("http://127.0.0.1:"+srv.address().port+p);
 for(let i=1;i<=90;i++)assert.equal((await get("/movies/"+i+"?view=metadata")).status,200);
 assert.equal((await get("/people/resolve/fixture-person?view=metadata")).status,429);
 fail=true;
 const failed=await get("/person/700?view=metadata");assert.equal(failed.status,503);assert.equal(failed.headers.get("cache-control"),"no-store");
 assert.equal((await get("/person/701?view=metadata")).status,429);
 now=51; assert.equal((await get("/person/700?view=metadata")).status,429);
 // Of the 10 reserved tokens: 8 editorial, 1 verified person, 1 verified movie.
 for(let i=91;i<=98;i++)assert.equal((await get("/movies/"+i+"?view=metadata")).status,200);
 assert.equal((await get("/movies/99?view=metadata")).status,429);
 assert.equal((await get("/movies/100?view=metadata")).status,429);
});
test("exact first upstream failure preserves stale rich core without providers; 404 overrides, unsourced slugs do not survive",async t=>{
 let now=0,mode=200;const app=express();app.use(createCatalogProtection({now:()=>now,ttl:50,aliases:{}}));
 const person=(r,s,id)=>s.set("Cache-Control","public, s-maxage=21600").status(mode).json(mode===200?{id,canonical_slug:"verified-name",movie_credits:[{id:8}]}:{error:"fixture"});
 app.get("/person/:id",(r,s)=>person(r,s,+r.params.id));
 app.get("/people/resolve/:slug",(r,s)=>person(r,s,5));
 app.get("/movies/:id",(r,s)=>s.set("Cache-Control","public, s-maxage=21600").status(mode).json(mode===200?{id:+r.params.id,canonical_slug:"movie-five-2026",watch_providers:{region:"US"},availability_status:{ok:true},trailer:{key:"fixture"}}:{error:"fixture"}));
 const srv=app.listen(0);t.after(()=>srv.close());const get=p=>fetch("http://127.0.0.1:"+srv.address().port+p);
 await get("/person/5");await get("/people/resolve/other-name");await get("/movies/5");
 now=51;mode=503;
 const p=await get("/person/5");assert.equal(p.headers.get("x-reelbot-catalog-cache"),"STALE");assert.equal((await p.json()).movie_credits[0].id,8);
 const alias=await get("/people/resolve/other-name");assert.equal(alias.status,503);assert.equal(alias.headers.get("cache-control"),"no-store");
 const film=await get("/movies/5");assert.equal(film.headers.get("x-reelbot-catalog-cache"),"STALE");const body=await film.json();
 assert.equal(body.watch_providers,null);assert.equal(body.availability_status,null);assert.equal(body.trailer.key,"fixture");
 mode=404;assert.equal((await get("/person/5")).status,404);assert.equal((await get("/person/5")).status,404);
 assert.equal((await get("/movies/5")).status,404);assert.equal((await get("/movies/5")).status,404);
});

test("alias seeds cannot overwrite active missing or other identities", async t => {
 const app=express();app.use(createCatalogProtection({aliases:{}}));
 app.get("/people/resolve/:slug",(req,res)=>req.params.slug==="missing-person"
   ? res.status(404).json({error:"Person not found"}) : res.json({id:500,canonical_slug:"known-name"}));
 app.get("/person/:id",(req,res)=>{
   const id=Number(req.params.id), slug=id===501?"known-name":"missing-person";
   res.locals.verifiedPersonCanonicalSlug=slug;
   res.json({id,canonical_slug:slug});
 });
 app.get("/movies/:id",(req,res)=>res.json({id:Number(req.params.id),canonical_slug:"same-film-2026"}));
 app.get("/movies/resolve/:slug",(req,res)=>res.json({id:600,canonical_slug:"same-film-2026"}));
 const server=app.listen(0);t.after(()=>server.close());const url=p=>fetch("http://127.0.0.1:"+server.address().port+p);
 assert.equal((await (await url("/people/resolve/known-name")).json()).id,500);
 assert.equal((await url("/people/resolve/missing-person")).status,404);
 assert.equal((await url("/person/501")).status,200);
 assert.equal((await url("/person/502")).status,200);
 assert.equal((await (await url("/people/resolve/known-name")).json()).id,500);
 assert.equal((await url("/people/resolve/missing-person")).status,404);
 assert.equal((await (await url("/movies/601?view=metadata")).json()).id,601);
 assert.equal((await (await url("/movies/resolve/same-film-2026?view=metadata")).json()).id,600);
});


test("existing public discovery can protect a verified movie and person without merging aliases or raising total budget", async t => {
 const app=express();let now=0;
 const middleware=createCatalogProtection({
  now:()=>now,burst:10,metadataBurst:100,metadataPerHour:1,detailPerHour:1,
  aliases:{'/movies/resolve/known-2000':'/movies/800'},
 });
 app.use(middleware);
 app.get('/movies/:id',(req,res)=>res.json({id:Number(req.params.id),canonical_slug:'fixture-2000'}));
 app.get('/movies/resolve/:slug',(req,res)=>{
  if(req.params.slug==='seen-film-1998')return res.json({id:652,canonical_slug:'seen-film-1998'});
  return res.status(404).json({error:'not found'});
 });
 app.get('/person/:id',(req,res)=>res.json({id:Number(req.params.id),canonical_slug:'fixture-person'}));
 const server=app.listen(0);t.after(()=>server.close());const base='http://127.0.0.1:'+server.address().port;
 const get=path=>fetch(base+path);
 for(let id=1;id<=90;id++)assert.equal((await get('/movies/'+id+'?view=metadata')).status,200);
 assert.equal((await get('/movies/651?view=metadata')).status,429);
 assert.equal((await get('/movies/resolve/seen-film-1998?view=metadata')).status,429);
 assert.equal((await get('/person/650?view=metadata')).status,429);
 middleware.observeMovie({id:652},'seen-film-1998');
 middleware.observePerson({id:650});
 assert.equal((await get('/movies/resolve/seen-film-1960?view=metadata')).status,429);
 const movie=await get('/movies/resolve/seen-film-1998?view=metadata');
 assert.equal(movie.status,200);assert.equal((await movie.json()).id,652);
 const person=await get('/person/650?view=metadata');
 assert.equal(person.status,200);assert.equal((await person.json()).id,650);
 middleware.observeMovie({id:653},'another-film-1998');middleware.observePerson({id:654});
 assert.equal((await get('/movies/653?view=metadata')).status,429,'uncapped evidence cannot exceed the reserved movie allocation');
 assert.equal((await get('/person/654?view=metadata')).status,429,'actor reserve remains bounded');
 assert.equal((await get('/movies/800?view=metadata')).status,200,'editorial reserve is intact');
 now=15*60*1000+1;
 assert.equal((await get('/movies/653?view=metadata')).status,429,'discovery proof is short-lived');
});

test("completed outcome logs distinguish successes, cache reuse and denials without recording request data", async t=>{
 let time=0;const reports=[];
 const request=await fixture(t,{now:()=>time,burst:1,detailPerHour:1,reportOutcomes:entry=>reports.push(entry)},(req,res)=>res.json({id:Number(req.params.id)}));
 await request('/movies/1');
 await request('/movies/1');
 assert.equal((await request('/movies/2')).status,429);
 assert.deepEqual(reports,[]);
 time=60000;
 await request('/movies/1?unused=not-logged');
 assert.deepEqual(reports,[{elapsedMs:60000,counts:{'detail:movie_id':{success:3,limited:1,missing:0,unavailable:0,other:0,freshCache:2,staleCache:0,verifiedNavigation:0}},ingress:{'detail:movie_id':{'unmarked-http-client':{total:4,limited:1}}}}]);
});

test("mixed catalog churn does not evict a repeatedly read actor or extend its TTL", async t=>{
 let now=0, reads=0;
 const app=express();
 app.use(createCatalogProtection({now:()=>now,metadataBurst:4,metadataPerHour:1,ttl:60,maxEntries:3,aliases:{}}));
 app.get('/person/:id',(req,res)=>{reads++;res.json({id:Number(req.params.id),canonical_slug:'fixture-actor',movie_credits:[]});});
 app.get('/movies/:id',(req,res)=>{reads++;res.json({id:Number(req.params.id),canonical_slug:'edition-2020'});});
 const server=app.listen(0);t.after(()=>server.close());
 const get=path=>fetch('http://127.0.0.1:'+server.address().port+path+'?view=metadata');
 assert.equal((await get('/person/50')).headers.get('x-reelbot-catalog-cache'),'MISS');
 for(let id=10;id<13;id++){
  assert.equal((await get('/movies/'+id)).status,200);
  assert.equal((await get('/person/50')).headers.get('x-reelbot-catalog-cache'),'HIT');
 }
 assert.equal(reads,4,'read promotion costs no additional origin fetch');
 now=61;
 assert.equal((await get('/person/50')).headers.get('x-reelbot-catalog-cache'),'STALE');
 now=61+6*3600*1000;
 const afterGrace=await get('/person/50');
 assert.notEqual(afterGrace.headers.get('x-reelbot-catalog-cache'),'HIT','read promotion must not extend freshness');
});

test('known token exhaustion marks terminal 429 without altering cache or retry delay', async t => {
  const get=await fixture(t,{now:()=>0,burst:1,detailPerHour:3600},(req,res)=>res.json({id:Number(req.params.id)}));
  assert.equal((await get('/movies/1')).headers.get('x-reelbot-catalog-admissibility'),null);
  const blocked=await get('/movies/2');
  assert.equal(blocked.status,429);
  assert.equal(blocked.headers.get('retry-after'),'1');
  assert.equal(blocked.headers.get('cache-control'),'no-store');
  assert.equal(blocked.headers.get('x-reelbot-catalog-admissibility'),'token-limited');
  assert.equal((await get('/movies/1')).status,200);
});

test('fresh exact movie detail serves only safe metadata before admission', async t => {
  let reads=0;
  const get=await fixture(t,{now:()=>0,burst:5,metadataBurst:1,metadataPerHour:1},(req,res)=>{
    reads++;
    res.json({id:Number(req.params.id),title:'Film '+req.params.id,canonical_slug:'film-'+req.params.id,
      description:'Synopsis',director_credit:{id:19,name:'Director',canonical_slug:'director'},
      watch_providers:{US:{flat:true}},reviews:['private-to-rich-view']});
  });
  assert.equal((await get('/movies/1?view=metadata')).status,200);
  assert.equal((await get('/movies/2')).status,200);
  const reused=await get('/movies/2?view=metadata');
  assert.equal(reused.status,200);
  const b=await reused.json();
  assert.equal(b.id,2);assert.equal(b.description,'Synopsis');
  assert.equal(b.director_credit.canonical_path,'/person/19');
  assert.equal(b.director_credit.canonical_slug,undefined);
  assert.equal(b.watch_providers,undefined);assert.equal(b.reviews,undefined);
  assert.equal(reads,2);
  assert.equal((await get('/movies/3?view=metadata')).status,429);
});
