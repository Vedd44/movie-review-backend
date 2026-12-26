const assert=require('node:assert/strict');const express=require('express');const axios=require('axios');
let server,app;const listen=express.application.listen;express.application.listen=function(){app=this;server=listen.call(this,0);return server;};
const calls=[];const movie={id:123,title:'Test Movie',release_date:'2000-01-01',overview:'A real overview.',runtime:95,backdrop_path:'/test.jpg',genres:[{id:18,name:'Drama'}],credits:{cast:[{id:456,name:'Test Actor'}],crew:[{id:789,name:'Test Director',job:'Director'}]},release_dates:{results:[]}};
const psycho1998={...movie,id:11252,title:'Psycho',release_date:'1998-12-04'};
const psycho1960={...movie,id:539,title:'Psycho',release_date:'1960-06-16'};
const personFixture=id=>({id,name:`Person ${id}`,biography:"Verified biography.", known_for_department:"Directing"});
const creditFixture=id=>({id,cast:[],crew:[{...movie,job:"Director"}]});
axios.get=async(url,options={})=>{
const parsed=new URL(url);
calls.push({url,params:Object.fromEntries(parsed.searchParams)});
const personRoute=parsed.pathname.match(/^\/3\/person\/(900[1-7]|9010)(\/movie_credits)?$/);
if(personRoute){
 const id=Number(personRoute[1]), credits=creditFixture(id);
 if(id===9007 || (id===9006 && personRoute[2]))throw Object.assign(new Error('Fixture missing upstream'),{response:{status:404}});
 if(personRoute[2])return {data:id===9004?{...credits,id:9999}:credits};
 const payload=personFixture(id);
 if(id===9005)return {data:{...payload,id:9999,movie_credits:credits}};
 if(id===9002||id===9004||id===9006)return {data:payload};
 if(id===9003)return {data:{...payload,movie_credits:{id,cast:[],crew:[]}}};
 return {data:{...payload,movie_credits:credits}};
}
if(parsed.pathname==='/3/movie/11252')return {data:psycho1998};
if(parsed.pathname==='/3/movie/539')return {data:psycho1960};
if(parsed.pathname==='/3/search/movie'&&parsed.searchParams.get('query')==='psycho'){
 const year=parsed.searchParams.get('primary_release_year');
 return {data:{results:year==='1998'?[psycho1998]:year?[]:[psycho1960,psycho1998]}};
}
if(url.includes('/search/movie'))return {data:{results:[movie]}};if(url.includes('/search/person'))return {data:{results:parsed.searchParams.get('query')?.toLowerCase()==='person 9010'?[personFixture(9010)]:[]}};if(url.includes('/movie/124/watch/providers'))return {data:{id:124,results:{US:{link:'https://www.themoviedb.org/movie/124/watch',flatrate:[{provider_id:8,provider_name:'Netflix'}]}}}};if(url.includes('/movie/124'))return {data:{...movie,id:124}};
if(url.includes('/movie/123/watch/providers'))throw new Error('Unexpected duplicate provider read');
if(url.includes('/movie/123'))return {data:parsed.searchParams.get('append_to_response')?.includes('watch/providers')?{...movie,'watch/providers':{id:123,results:{US:{link:'https://www.themoviedb.org/movie/123/watch',flatrate:[{provider_id:8,provider_name:'Netflix'}]}}}}:movie};throw new Error('Unexpected upstream request');};
const catalogModule=require('../src/http/catalogProtection');
const createCatalogProtection=catalogModule.createCatalogProtection;
const suggestionProof=[];
catalogModule.createCatalogProtection=(options)=>{
 const middleware=createCatalogProtection(options);
 for(const key of ['observePerson','observeMovie']){
  const observe=middleware[key];
  middleware[key]=(...args)=>{suggestionProof.push({type:key,id:args[0].id});return observe(...args);};
 }
 return middleware;
};
require('../index');
app.get('/_test-stream',(req,res)=>{res.set('Content-Type','text/event-stream');res.write('data: progress\n\n');setTimeout(()=>res.end('data: done\n\n'),100);});
(async()=>{try{const base=`http://127.0.0.1:${server.address().port}`;
for(const path of ['/movies/123?view=metadata','/movies/resolve/test-movie-2000?view=metadata']){const response=await fetch(base+path);assert.equal(response.status,200);const body=await response.json();assert.equal(body.canonical_slug,'test-movie-2000');assert.equal(body.description,'A real overview.');assert.equal(body.top_cast_credits[0].canonical_path,'/person/456');assert.ok(!('watch_providers' in body));assert.ok(!('similar' in body));}
assert.equal(calls.filter(c=>c.url.includes('/movie/123')).length,1);assert.equal(calls.find(c=>c.url.includes('/movie/123')).params.append_to_response,'credits,release_dates');assert.ok(!calls.some(c=>c.url.includes('/search/person')||c.url.includes('streaming')));
const cached=await fetch(base+'/movies/123?view=metadata');assert.equal(cached.headers.get('x-reelbot-catalog-cache'),'HIT');const full=await fetch(base+'/movies/resolve/test-movie-2000');assert.equal(full.status,200);const details=await full.json();assert.ok('watch_providers' in details);assert.equal(details.top_cast_credits[0].canonical_path,'/person/456');assert.match(details.top_cast_credits[0].canonical_slug,/^test-actor--[a-z0-9]{5}$/);assert.equal(details.director_credit.canonical_path,'/person/789');
assert.ok(!calls.some(c=>c.url.includes('/search/person')));
const fullAlias=await fetch(base+'/movies/123');assert.equal(fullAlias.headers.get('x-reelbot-catalog-cache'),'HIT');assert.deepEqual(await fullAlias.json(),details);
const callsBeforeBatch=calls.length; const providers=await fetch(base+'/movies/watch-providers?ids=123');assert.equal(providers.status,200);
const badge=(await providers.json()).results[0];
assert.equal(badge.backdrop_path,'/test.jpg');
assert.equal(badge.watch_providers.subscription[0].name,'Netflix');
assert.equal(calls.length-callsBeforeBatch,1);
const callsBeforeFallback=calls.length;
const badgeFallback=await fetch(base+'/movies/watch-providers?ids=124');
assert.equal((await badgeFallback.json()).results[0].watch_providers.subscription[0].name,'Netflix');
assert.equal(calls.length-callsBeforeFallback,2);
const partialBadges=await fetch(base+'/movies/watch-providers?ids=123,125');
assert.equal(partialBadges.headers.get('cache-control'),'no-store');
assert.deepEqual((await partialBadges.json()).results.map(x=>x.id),[123]);

const beforePsycho=calls.length;
for(const [slug,id,date] of [['psycho-1998',11252,'1998-12-04'],['psycho-1960',539,'1960-06-16']]){
 const response=await fetch(base+'/movies/resolve/'+slug+'?view=metadata');
 assert.equal(response.status,200);
 const data=await response.json();assert.equal(data.id,id);
 assert.equal(data.canonical_slug,slug);assert.equal(data.release_date,date);
}
assert.equal((await fetch(base+'/movies/resolve/psycho-2097?view=metadata')).status,404);
assert.ok(calls.slice(beforePsycho).some(c=>c.params.primary_release_year==='1998'));

assert.ok(calls.some(c=>c.params?.append_to_response?.includes('reviews')));
assert.equal(full.headers.get('content-encoding'),'gzip');
const beforePerson=calls.length;
const personResponse=await fetch(base+'/person/9001?view=metadata');
assert.equal(personResponse.status,200);
const person=await personResponse.json();
assert.equal(person.id,9001);
assert.deepEqual(person.movie_credits[0].roles,['Director']);
assert.equal((await fetch(base+'/person/9001')).headers.get('x-reelbot-catalog-cache'),'HIT');
assert.equal(calls.length-beforePerson,2);
assert.equal(calls[beforePerson].params.append_to_response,'movie_credits');
assert.ok(!calls.slice(beforePerson).some(c=>c.url.includes('/9001/movie_credits')));
const fallback=await fetch(base+'/person/9002');
assert.equal(fallback.status,200);
assert.equal((await fallback.json()).movie_credits[0].id,movie.id);
assert.ok(calls.some(c=>c.url.includes('/9002/movie_credits')));
const empty=await fetch(base+'/person/9003');
assert.equal(empty.status,200);
assert.deepEqual((await empty.json()).movie_credits,[]);
assert.ok(!calls.some(c=>c.url.includes('/9003/movie_credits')));
for(const id of [9004,9005,9006]) {
 const unavailable=await fetch(base+`/person/${id}`);
 assert.equal(unavailable.status,503);assert.equal(unavailable.headers.get('cache-control'),'no-store');
}
assert.equal((await fetch(base+'/person/9007')).status,404);
const beforeSlug=calls.length;
const slugPerson=await fetch(base+'/people/resolve/person-9010');
assert.equal(slugPerson.status,200);
assert.equal((await slugPerson.json()).canonical_slug,'person-9010');
assert.equal(calls.length-beforeSlug,2,'matching slug search should not look up the same name twice');


const suggestions=await fetch(base+'/search/suggest?query=Person+9010');
assert.equal(suggestions.status,200);
const suggested=(await suggestions.json()).results;
assert.ok(suggested.some(result=>result.id===9010&&result.media_type==='person'));
assert.deepEqual(suggestionProof,[{type:'observePerson',id:9010},{type:'observeMovie',id:123}]);

const stream=await fetch(base+'/_test-stream',{headers:{'Accept-Encoding':'gzip'}});assert.equal(stream.headers.get('content-encoding'),null);const reader=stream.body.getReader();const first=await reader.read();assert.match(Buffer.from(first.value).toString(),/progress/);assert.doesNotMatch(Buffer.from(first.value).toString(),/done/);await reader.cancel();
console.log('Catalog integration passed: slim API, full detail, gzip, cache, immediate SSE.');}finally{server.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
