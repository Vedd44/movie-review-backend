const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {createCatalogProtection}=require('./catalogProtection');
const {createDurableBoundary}=require('./catalogDurable');
const wait=()=>new Promise(resolve=>setImmediate(resolve));
function store(){
 const rows=new Map();return {rows, async get(k){return rows.get(k);},async putIfNewer(k,v){const p=rows.get(k);if(!p || p.observedAt<v.observedAt || (p.observedAt===v.observedAt&&v.status===404))rows.set(k,v);}};
}
const film=(id)=>({id,title:'Edition '+id,canonical_slug:'edition-2000',release_date:'2000-01-02',watch_providers:{secret:'offer'},availability_status:{active:true},review_highlights:['exclude'],director_credit:{id:10,name:'Director',session:'exclude'}});
async function fixture(t,s,{now=()=>0,quota=1,options={}}={}){
 const app=express();const count={origin:0};app.use(createCatalogProtection({aliases:{},now,metadataBurst:quota,burst:quota,metadataPerHour:1,detailPerHour:1,durableStore:s,durableOptions:{deadlineMs:20,maxReadsPerSecond:100,maxWritesPerSecond:100,...options}}));
 app.get('/movies/:id',(q,r)=>{count.origin++;r.json(film(Number(q.params.id)));});
 app.get('/movies/resolve/:slug',(q,r)=>{count.origin++;r.status(404).json({error:'not found'});});
 app.get('/person/:id',(q,r)=>{count.origin++;const id=Number(q.params.id);r.json({id,name:'Actor '+id,canonical_slug:'actor--xxyyy',movie_credits:[{id:44,title:'Fixture',private:'exclude',roles:['Actor']}]});});
 const server=app.listen(0);t.after(()=>server.close());return {count,get:path=>fetch('http://127.0.0.1:'+server.address().port+path)};
}
test('two app instances share only exact public records across a restart',async t=>{
 const s=store();let reads=0;const ref=s.get;s.get=async key=>{reads++;return ref(key);};const a=await fixture(t,s,{quota:3});
 assert.equal((await a.get('/movies/15?view=metadata')).status,200);
 assert.equal((await a.get('/movies/15')).status,200);
 assert.equal((await a.get('/person/16?view=metadata')).status,200);
 await wait();
 const b=await fixture(t,s);
 assert.equal((await b.get('/movies/25?view=metadata')).status,200);
 assert.equal((await b.get('/movies/25')).status,200);
 const meta=await b.get('/movies/15?view=metadata');assert.equal(meta.status,200);
 const body=await meta.json();assert.equal(body.id,15);assert.equal(body.watch_providers,undefined);assert.equal(body.director_credit.session,undefined);
 assert.equal(meta.headers.get('x-reelbot-catalog-cache'),'DURABLE');
 const readsAtHit=reads;assert.equal((await b.get('/movies/15?view=metadata')).status,200);assert.equal(reads,readsAtHit);
 const rich=await b.get('/movies/15');assert.equal(rich.status,200);const fallback=await rich.json();assert.equal(fallback.watch_providers,null);assert.equal(fallback.review_highlights,undefined);assert.equal(fallback.catalog_stale,true);
 const actor=await b.get('/person/16?view=metadata');assert.equal(actor.status,200);const p=await actor.json();assert.equal(p.id,16);assert.equal(p.movie_credits[0].private,undefined);
 assert.equal((await b.get('/movies/resolve/edition-1998?view=metadata')).status,429);
 assert.equal((await b.get('/person/999?view=metadata')).status,429);
 assert.equal(b.count.origin,2);
});
test('injected store deadline and read cap fail open to existing limiter',async t=>{
 let started=0;const s={get:()=>{started++;return new Promise(()=>{});},putIfNewer:async()=>{}};
 const a=await fixture(t,s,{options:{maxPending:2,maxReadsPerSecond:3}});
 const replies=await Promise.all(Array.from({length:20},(_,i)=>a.get('/movies/'+(i+1)+'?view=metadata')));
 assert.equal(started,2);
 assert.equal(replies.filter(r=>r.status===200).length,1);
 assert.equal(replies.filter(r=>r.status===429).length,19);
});
test('absolute expiry, validated years and authoritative tombstone',async()=>{
 let now=1;const s=store();const b=createDurableBoundary(s,{now:()=>now,maxWritesPerSecond:20});
 const key='metadata:/movies/resolve/edition-2000';
 b.write('metadata:/movies/resolve/edition-1998',200,film(9),100);await wait();
 assert.equal(s.rows.size,0);
 b.write(key,200,film(9),100);await wait();assert.equal((await b.read(key)).body.id,9);
 now=2;b.write(key,404,null,100);await wait();assert.equal((await b.read(key)).status,404);
 now=103;assert.equal(await b.read(key),null);
});
test('verified canonical actor and two distinct dated films survive app replacement',async t=>{
 const s=store(); const recent=Date.now();
 async function appFixture(){
  const app=express();let calls=0;
  app.use(createCatalogProtection({aliases:{},now:()=>recent,metadataBurst:4,metadataPerHour:1,durableStore:s,durableOptions:{deadlineMs:100,maxWritesPerSecond:100}}));
  app.get('/movies/resolve/:slug',(q,r)=>{
   calls++;
   const slug=q.params.slug;const year=slug.match(/^(?:psycho)-(\d{4})$/)?.[1];
   if(!['1960','1998'].includes(year))return r.status(404).json({error:'Movie not found'});
   return r.json({...film(year==='1960'?539:11252),title:'Psycho',canonical_slug:slug,release_date:year+'-01-02'});
  });
  app.get('/people/resolve/:slug',(q,r)=>{calls++;r.json({id:2525,name:'Fixture Actor',canonical_slug:'jennifer-beals',movie_credits:[{id:1,title:'Fixture Film',overview:'Omit',roles:['Actor']}]});});
  const server=app.listen(0);t.after(()=>server.close());
  return {calls:()=>calls,get:(path)=>fetch('http://127.0.0.1:'+server.address().port+path+'?view=metadata')};
 }
 const first=await appFixture();
 const paths=['/movies/resolve/psycho-1960','/movies/resolve/psycho-1998','/people/resolve/jennifer-beals'];
 for(const path of paths)assert.equal((await first.get(path)).status,200);
 await wait(); const restarted=await appFixture();
 for(const [index,path] of paths.entries()){
   const p=await (await restarted.get(path)).json();
   assert.equal(p.id,[539,11252,2525][index]);
   if(index===2)assert.equal(p.movie_credits[0].overview,undefined);
 }
 assert.equal(restarted.calls(),0);
 assert.equal((await restarted.get('/movies/resolve/psycho-2098')).status,404);
 assert.equal(restarted.calls(),1);
});
test('hourly store budget remains bounded across per-second windows',async()=>{
 const rows=store();let reads=0,writes=0;let now=1;
 const s={async get(k){reads++;return rows.get(k);},async putIfNewer(k,v){writes++;return rows.putIfNewer(k,v);}};
 const b=createDurableBoundary(s,{now:()=>now,maxReadsPerHour:2,maxWritesPerHour:1,maxUnverifiedReadsPerHour:2});
 for(let i=1;i<=5;i++){
  b.write('metadata:/movies/'+i,200,film(i),100);
  await wait();await b.read('metadata:/movies/'+i);now+=1500;
 }
 assert.equal(reads,2);assert.equal(writes,1);
 now+=3600000;
 b.write('metadata:/movies/9',200,film(9),100);await wait();
 assert.equal((await b.read('metadata:/movies/9')).body.id,9);
 assert.equal(reads,3);assert.equal(writes,2);
});


test('unknown guesses cannot spend the verified durable read reserve',async()=>{
 let now=0;let reads=0;const s={async get(){reads++;return null;},async putIfNewer(){}};
 const b=createDurableBoundary(s,{now:()=>now,maxReadsPerHour:4,maxUnverifiedReadsPerHour:1});
 for(let i=1;i<=3;i++){await b.read('person:/person/'+i);now+=1100;}
 assert.equal(reads,1);
 await b.read('person:/person/99',{priority:true});
 assert.equal(reads,2);
});
test('local durable memo cannot extend expiry and refresh sees a newer exact tombstone',async t=>{
 const s=store();let now=1000;
 s.rows.set('person:/person/16',{status:200,observedAt:1,expires:40000,body:{id:16,name:'Exact',canonical_slug:'fixture--1x2',movie_credits:[]}});
 const a=await fixture(t,s,{now:()=>now});
 assert.equal((await a.get('/person/16?view=metadata')).status,200);
 s.rows.set('person:/person/16',{status:404,observedAt:2000,expires:32000,body:{error:'Not found'}});
 now=31001;
 assert.equal((await a.get('/person/16?view=metadata')).status,404);
 assert.equal((await a.get('/movies/4?view=metadata')).status,200,'exhaust one origin token');
 now=32001;
 assert.equal((await a.get('/person/16?view=metadata')).status,429,'expired durable miss has no grace');
});
