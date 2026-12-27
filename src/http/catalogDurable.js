// Backend-only injected adapter. A store must use a bounded namespace, expire
// rows at expires, and write atomically only if observedAt is newer (404 wins
// ties). No production store is selected by default.
const HOUR = 3600000;
const MAX_BYTES = 24 * 1024;
const MOVIE = ['id','title','canonical_slug','release_date','release_year','runtime','description','genre_names','rating','certification','director','poster_path','backdrop_path','original_title','tagline','status','vote_count','popularity','original_language','spoken_languages','production_countries','top_cast','trailer'];
const PERSON = ['id','name','canonical_slug','known_for_department','biography','profile_path'];
const STAR = ['id','name','character','profile_path','canonical_slug','canonical_path'];
const CREDIT = ['id','title','release_date','poster_path','vote_average','vote_count','popularity','roles','cast_order'];
const basic = (value) => value == null || ['string','number','boolean'].includes(typeof value);
const pick = (obj, keys) => Object.fromEntries(keys.flatMap(key => {
  const v = obj?.[key];
  return v !== undefined && (basic(v) || (Array.isArray(v) && v.every(basic))) ? [[key,v]] : [];
}));
const canReadKey = key => key.length <= 220 && /^(?:(?:metadata|detail):\/movies\/(?:[1-9]\d*|resolve\/[a-z0-9-]+-\d{4})|person:\/(?:person\/[1-9]\d*|people\/resolve\/[a-z0-9-]+))$/.test(key);
function prepare(key, status, body, observedAt, ttl) {
  if (!canReadKey(key) || ![200,404].includes(status)) return null;
  if (status === 404) return {status, observedAt, expires:observedAt+Math.min(5*60000,ttl), body:{error:'Not found'}};
  const person = key.startsWith('person:');
  if (!Number.isSafeInteger(body?.id) || body.id < 1 || !/^[a-z0-9-]+$/.test(body.canonical_slug ?? '')) return null;
  if (person ? typeof body.name !== 'string' || !body.name.trim() || !Array.isArray(body.movie_credits) : typeof body.title !== 'string' || !body.title.trim()) return null;
  const idKey = person ? 'person:/person/'+body.id : key.split(':')[0]+':/movies/'+body.id;
  const slugKey = person ? 'person:/people/resolve/'+body.canonical_slug : key.split(':')[0]+':/movies/resolve/'+body.canonical_slug;
  const year = body.release_date?.slice?.(0,4) || String(body.release_year ?? '');
  if (key !== idKey && (key !== slugKey || (!person && (!/^\d{4}$/.test(year) || !key.endsWith('-'+year))))) return null;
  const clean = pick(body,person ? PERSON : MOVIE);
  if (person) clean.movie_credits = body.movie_credits.map(c => pick(c,CREDIT));
  else {
    clean.director_credit = body.director_credit ? pick(body.director_credit,STAR) : null;
    clean.top_cast_credits = (Array.isArray(body.top_cast_credits) ? body.top_cast_credits : []).map(c=>pick(c,STAR));
    if (key.startsWith('detail:')) {
      if (Array.isArray(body.genres)) clean.genres=body.genres.map(x=>pick(x,['id','name']));
      clean.watch_providers=null;
      clean.availability_status=null;
      clean.catalog_stale=true;
    }
  }
  if(Buffer.byteLength(JSON.stringify(clean))>MAX_BYTES) return null;
  return {status, observedAt, expires:observedAt+Math.min(ttl,6*HOUR),body:clean};
}
function createDurableBoundary(store,{now=Date.now,deadlineMs=75,maxPending=8,maxReadsPerSecond=4,maxWritesPerSecond=2,maxReadsPerHour=48,maxWritesPerHour=12,maxUnverifiedReadsPerHour=Math.max(1,Math.floor(maxReadsPerHour/4))}={}) {
  if (!store?.get || !store?.putIfNewer) return null;
  const reads=new Map(), misses=new Map();
  let activeReads=0, activeWrites=0, readCount=0, writeCount=0, windowAt=now();
  let hourlyReads=0, hourlyUnverifiedReads=0, hourlyWrites=0, hourAt=windowAt;
  function permit(write,priority=false) {
    const time=now();
    if(time-windowAt>=1000){windowAt=time;readCount=writeCount=0;}
    if(time-hourAt>=HOUR){hourAt=time;hourlyReads=hourlyUnverifiedReads=hourlyWrites=0;}
    if(write){
      if(activeWrites>=maxPending || writeCount>=maxWritesPerSecond || hourlyWrites>=maxWritesPerHour) return false;
      writeCount++;hourlyWrites++;return true;
    }
    if(activeReads>=maxPending || readCount>=maxReadsPerSecond || hourlyReads>=maxReadsPerHour ||
       (!priority && hourlyUnverifiedReads>=maxUnverifiedReadsPerHour)) return false;
    if(!priority) hourlyUnverifiedReads++;
    readCount++;hourlyReads++;return true;
  }
  function run(call,done) {
    const ctl=new AbortController();
    let timer;
    const task=Promise.resolve().then(()=>call(ctl.signal)).catch(()=>null).finally(()=>{clearTimeout(timer);done();});
    const deadline=new Promise(resolve=>{timer=setTimeout(()=>{ctl.abort();resolve(null);},deadlineMs);});
    return Promise.race([task,deadline]);
  }
  function read(key,{priority=false}={}) {
    if(!canReadKey(key)) return null;
    if(reads.has(key)) return reads.get(key);
    if(misses.get(key)>now() || !permit(false,priority)) return null;
    activeReads++;
    const pending=run(signal=>store.get(key,{signal}),()=>{activeReads--;}).then(value=>{
      const safe = value && Number.isFinite(value.observedAt) && value.observedAt<=now() && Number.isFinite(value.expires) && value.expires>now()
        ? prepare(key,value.status,value.body,value.observedAt,value.expires-value.observedAt) : null;
      if(safe && safe.expires>now()) return safe;
      misses.delete(key);misses.set(key,now()+5000);
      if(misses.size>256) misses.delete(misses.keys().next().value);
      return null;
    }).catch(()=>null).finally(()=>reads.delete(key));
    reads.set(key,pending);
    return pending;
  }
  function write(key,status,body,ttl) {
    try{
      const value=prepare(key,status,body,now(),ttl);
      if(!value || !permit(true)) return;
      misses.delete(key);
      activeWrites++;
      void run(signal=>store.putIfNewer(key,value,{signal}),()=>{activeWrites--;});
    }catch(_){ /* cache writes must never affect the live route */ }
  }
  return {read,write};
}
module.exports={createDurableBoundary};
