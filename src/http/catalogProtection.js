const {catalogIngress} = require('./catalogIngress');
const {createDurableBoundary} = require('./catalogDurable');
const catalogAliases = require('../catalogAliases.json');
// IDs verified against the public canonical ReelBot records. Keep these
// exact-only; a same-title request with a different year is not this record.
const exactRecoveryAliases = {
  '/movies/resolve/rope-1948': '/movies/1580',
  '/movies/resolve/obsession-2026': '/movies/1339713',
  // Preserve this existing, tested legacy permalink. Other explicit years
  // must reach the year-aware resolver unless independently verified.
  '/movies/resolve/dial-code-santa-claus-2025': '/movies/46959',
  '/people/resolve/thomas-kail': '/person/1485823',
  // The verified Obsession director credit links to this exact numeric route.
  '/person/2381985': '/person/2381985',
};
// Bounds novel catalog reads across all callers, including distributed crawlers.
// Cached pages and simultaneous reads of the same page do not spend this budget.
// Public metadata has its own capacity for a full ~4,000-page sitemap crawl;
// interactive detail reads retain the smaller budget and concurrency protection.
function createCatalogProtection({ now = Date.now, maxEntries = 12000, ttl = 6 * 3600000,
  metadataPerHour = 6000, detailPerHour = 1200, burst = 60, metadataBurst = 6000, maxPending = 20, metadataReserved = 4, aliases = catalogAliases, exactAliases = aliases === catalogAliases ? exactRecoveryAliases : {}, reportLimited = null, reportOutcomes = null, durableStore = null, durableOptions = {} } = {}) {
  const durable = createDurableBoundary(durableStore, {...durableOptions, now});
  const movieTitleAliases = new Map();
  for (const [path, target] of Object.entries(aliases)) {
    if (!path.startsWith('/movies/resolve/')) continue;
    const titlePath = path.replace(/-\d{4}$/, '');
    if (!movieTitleAliases.has(titlePath)) movieTitleAliases.set(titlePath, target);
    else if (movieTitleAliases.get(titlePath) !== target) movieTitleAliases.set(titlePath, null);
  }
  const directAliases = new Map([...Object.entries(aliases), ...Object.entries(exactAliases)]);
  const knownIds = new Set(directAliases.values());
  const cache = new Map();
  const personCreditProof = new Map();
  const movieDiscoveryProof = new Map();
  const discoveryProofTtl = 15 * 60 * 1000;
  const maxProofEntries = 2048;
  function rememberProof(map, path, expiry) {
    if ((map.get(path) ?? 0) >= expiry) return;
    map.delete(path);
    map.set(path, expiry);
    if (map.size > maxProofEntries) map.delete(map.keys().next().value);
  }
  // Accept only IDs and paths supplied by existing backend TMDB results.
  // This is priority evidence, never authorization to rewrite a slug.
  function observeMovie(movie, slug) {
    if (!Number.isSafeInteger(movie?.id) || movie.id < 1 || movie.adult === true) return;
    const expiry = now() + discoveryProofTtl;
    rememberProof(movieDiscoveryProof, `/movies/${movie.id}`, expiry);
    if (/^[a-z0-9]+(?:-[a-z0-9]+)*-\d{4}$/.test(slug || '')) {
      rememberProof(movieDiscoveryProof, `/movies/resolve/${slug}`, expiry);
    }
  }
  function observePerson(person) {
    if (!Number.isSafeInteger(person?.id) || person.id < 1 || person.adult === true) return;
    rememberProof(personCreditProof, `/person/${person.id}`, now() + discoveryProofTtl);
  }
  function hasProof(map, path, time) {
    if (map.get(path) > time) return true;
    map.delete(path);
    return false;
  }
  const isExact = (path, exactPath, movie, body) => {
    if (!Number.isSafeInteger(body?.id) || body.id < 1) return false;
    const idPath = movie ? `/movies/${body.id}` : `/person/${body.id}`;
    const slugPath = movie ? `/movies/resolve/${body.canonical_slug}` : `/people/resolve/${body.canonical_slug}`;
    return path === idPath || exactPath === idPath ||
      (/^[a-z0-9][a-z0-9-]*$/.test(body.canonical_slug || '') && path === slugPath);
  };
  function rememberPersonCredits(value, requestedPath, exactPath) {
    if (value?.status !== 200 || value.expires <= now() ||
        !isExact(requestedPath, exactPath, true, value.body)) return;
    const cast = Array.isArray(value.body.top_cast_credits) ? value.body.top_cast_credits.slice(0, 5) : [];
    for (const credit of [value.body.director_credit, ...cast]) {
      if (!Number.isSafeInteger(credit?.id) || credit.id < 1 || credit.canonical_path !== `/person/${credit.id}`) continue;
      rememberProof(personCreditProof, credit.canonical_path, value.expires);
    }
  }
  const pending = new Map();
  const buckets = new Map();
  const admissionReports = new Map();
  const outcomes = {};
  const ingress = {};
  let outcomeStart = now();
  function noteOutcome(kind, shape, status, cacheStatus, discoveryProof, channel, time) {
    if (!reportOutcomes) return;
    const key = `${kind}:${shape}`;
    const counters = outcomes[key] ||= {success:0, limited:0, missing:0, unavailable:0, other:0, freshCache:0, staleCache:0, verifiedNavigation:0};
    const outcome = status === 200 ? 'success' : status === 429 ? 'limited' : status === 404 ? 'missing' : status >= 500 ? 'unavailable' : 'other';
    counters[outcome]++;
    const channels = ingress[key] ||= {};
    const source = channels[channel] ||= {total:0, limited:0};
    source.total++;
    if (status === 429) source.limited++;
    if (cacheStatus === 'HIT') counters.freshCache++;
    if (cacheStatus === 'DURABLE') counters.durableCache = (counters.durableCache || 0) + 1;
    if (cacheStatus === 'STALE') counters.staleCache++;
    if (discoveryProof && status === 200) counters.verifiedNavigation++;
    if (time - outcomeStart < 60_000) return;
    const elapsedMs = time - outcomeStart;
    outcomeStart = time;
    const counts = Object.fromEntries(Object.entries(outcomes));
    for (const name of Object.keys(outcomes)) delete outcomes[name];
    const ingressCounts = Object.fromEntries(Object.entries(ingress));
    for (const name of Object.keys(ingress)) delete ingress[name];
    try { reportOutcomes({elapsedMs, counts, ingress: ingressCounts}); } catch (_) { /* Diagnostic only. */ }
  }
  function noteAdmissionLimit(kind, reason, pendingCount, detailPending, shape, time) {
    if (!reportLimited) return;
    const key = `${kind}:${reason}`;
    const report = admissionReports.get(key) || { lastAt: -Infinity, count: 0, routeMix: {} };
    report.count += 1;
    report.routeMix[shape] = (report.routeMix[shape] || 0) + 1;
    admissionReports.set(key, report);
    if (time - report.lastAt < 60_000) return;
    const { count, routeMix } = report;
    report.count = 0;
    report.routeMix = {};
    report.lastAt = time;
    try {
      reportLimited({ kind, reason, count, pending: pendingCount, detailPending, routeMix });
    } catch (_) {
      // Diagnostics should never change admission behavior.
    }
  }
  function refill(key, time, capacity, rate) {
    const bucket = buckets.get(key) || { tokens: capacity, updated: time };
    bucket.tokens = Math.min(capacity, bucket.tokens + Math.max(0, time - bucket.updated) * rate);
    bucket.updated = time;
    buckets.set(key, bucket);
    return bucket;
  }
  function reserve(kind, shape, known, verified, time = now()) {
    const rate = (kind === 'metadata' ? metadataPerHour : detailPerHour) / 3600000;
    const capacity = kind === 'metadata' ? metadataBurst : burst;
    // Reallocate part of the existing budget. Novel URLs cannot use this lane,
    // and both lanes still share the original concurrency caps.
    const reservedCapacity = knownIds.size ? Math.floor(capacity * (kind === 'metadata' ? 0.10 : 0.20)) : 0;
    // Keep most of the existing detail reserve for editorial IDs. A small
    // carved-out lane can assist freshly verified, non-editorial movie URLs
    // without letting their volume exhaust the editorial lane.
    const verificationCapacity = kind === 'detail' ? Math.floor(reservedCapacity / 4) : 0;
    const personCapacity = kind === 'metadata' ? Math.floor(reservedCapacity / 10) : Math.floor(verificationCapacity / 2);
    const movieCapacity = kind === 'detail' ? verificationCapacity - personCapacity : Math.floor(reservedCapacity / 10);
    const lane = known ? 'known' : verified;
    const laneCapacity = known ? reservedCapacity - movieCapacity - personCapacity
      : lane === 'verified-person' ? personCapacity : lane === 'verified-movie' ? movieCapacity : 0;
    const laneRate = laneCapacity ? rate * laneCapacity / capacity : 0;
    const sharedRate = rate - (rate * reservedCapacity / capacity || 0);
    const shared = refill(kind, time, capacity - reservedCapacity, sharedRate);
    const reserved = laneCapacity ? refill(`${kind}:${lane}`, time, laneCapacity, laneRate) : null;
    const available = kind === 'metadata'
      ? (reserved?.tokens >= 1 ? reserved : shared)
      : (shared.tokens >= 1 ? shared : reserved ?? shared);
    const detailPending = [...pending.values()].filter(entry => entry.kind === 'detail').length;
    const tokensExhausted = available.tokens < 1;
    const concurrencyExhausted = pending.size >= maxPending || (kind === 'detail' && detailPending >= maxPending - metadataReserved);
    if (tokensExhausted || concurrencyExhausted) {
      noteAdmissionLimit(kind, tokensExhausted ? (concurrencyExhausted ? 'both' : 'tokens') : 'concurrency', pending.size, detailPending, shape, time);
      const sharedWait = (1 - shared.tokens) / sharedRate;
      const reservedWait = reserved ? (1 - reserved.tokens) / laneRate : Infinity;
      return { seconds: Math.max(1, Math.ceil(Math.min(sharedWait, reservedWait) / 1000)), tokensExhausted };
    }
    available.tokens -= 1;
    return null;
  }
  function projectPublicMovieFacts(body) {
    const fields = ['id','title','canonical_slug','release_date','release_year','runtime','description',
      'genre_names','rating','certification','director','director_credit','top_cast','top_cast_credits','poster_path','backdrop_path'];
    const preview = Object.fromEntries(fields.filter(k=>Object.hasOwn(body,k)).map(k=>[k,body[k]]));
    const toNumericCredit = ({canonical_slug, ...person}) => ({ ...person, canonical_path: `/person/${person.id}` });
    if (preview.director_credit?.id) preview.director_credit = toNumericCredit(preview.director_credit);
    if (Array.isArray(preview.top_cast_credits)) preview.top_cast_credits = preview.top_cast_credits.filter(p=>p?.id).map(toNumericCredit);
    return preview;
  }
  function sendDurable(res,value,stale=false) {
    return res.status(value.status).set('Cache-Control','no-store')
      .set('X-ReelBot-Catalog-Cache',stale?'STALE':'DURABLE').json(value.body);
  }
  function send(res, value, stale = false, omitMovieOffers = false) {
    if(value.durable) return sendDurable(res,value,stale);
    res.set('Cache-Control', stale ? 'public, max-age=0, s-maxage=60' : value.status === 200
      ? 'public, max-age=0, s-maxage=21600, stale-while-revalidate=3600'
      : 'public, max-age=0, s-maxage=300');
    res.set('X-ReelBot-Catalog-Cache', stale ? 'STALE' : 'HIT');
    // A stale film record can keep credits and trailers available, but
    // provider offers must come from the separate current availability path.
    const body = stale && omitMovieOffers
      ? { ...value.body, watch_providers: null, availability_status: null, catalog_stale: true }
      : value.body;
    return res.status(value.status).json(body);
  }
  async function catalogProtection(req, res, next) {
    if (!['GET', 'HEAD'].includes(req.method)) return next();
    if (!/^\/(?:movies\/(?:resolve\/[^/]+|\d+)|people\/resolve\/[^/]+|person\/\d+)$/.test(req.path)) return next();
    // Our editorial catalogue already has verified immutable IDs. Route those
    // slugs directly, including punctuation and alternate English titles that
    // upstream title search does not reliably find. Keep query parameters.
    const requestedPath = req.path;
    const exactPath = directAliases.get(requestedPath);
    const known = Boolean(exactPath) || knownIds.has(requestedPath);
    // Uniqueness in the editorial subset does not rule out an unlisted remake.
    const knownPath = exactPath || (!/-\d{4}$/.test(requestedPath) && movieTitleAliases.get(requestedPath));
    if (knownPath) req.url = knownPath + req.url.slice(requestedPath.length);
    const kind = req.query.view === 'metadata' ? 'metadata' : 'detail';
    const movieRequest = req.path.startsWith('/movies/');
    const shape = `${movieRequest ? 'movie' : 'person'}_${requestedPath.includes('/resolve/') ? 'slug' : 'id'}`;
    const discoveryProof = !known && hasProof(movieRequest ? movieDiscoveryProof : personCreditProof, requestedPath, now());
    if (reportOutcomes) {
      const channel = catalogIngress(req.headers);
      res.once('finish', () => {
        noteOutcome(kind, shape, res.statusCode, res.getHeader('X-ReelBot-Catalog-Cache'), discoveryProof, channel, now());
      });
    }
    // The two person routes/views return the same public profile. A novel
    // request still consumes its original view budget; only reuse is shared.
    const cacheKind = movieRequest ? kind : 'person';
    const key = `${cacheKind}:${req.path}`;
    let value = cache.get(key);
    if (value?.durable && value.expires <= now()) {
      cache.delete(key);value=null;
    }
    if (value && value.expires > now()) {
      // Keep frequently read public records ahead of one-off discoveries.
      // Reorder only; the same entry keeps its absolute expiry and grace.
      if (value.status === 200) {
        cache.delete(key);
        cache.set(key, value);
      }
      if (movieRequest) rememberPersonCredits(value, requestedPath, exactPath);
      return send(res, value);
    }
    if (movieRequest && kind === 'metadata') {
      const rich = cache.get(`detail:${req.path}`);
      // Reuse the exact already-fresh record, never guessed aliases, 404s,
      // stale offers or a second live provider request.
      if (rich?.status === 200 && rich.expires > now() && isExact(requestedPath, exactPath, true, rich.body)) {
        rememberPersonCredits(rich, requestedPath, exactPath);
        return send(res,{...rich,body:projectPublicMovieFacts(rich.body)});
      }
    }
    const movieOffers = movieRequest && kind === 'detail';
    const metadata = !known && movieOffers ? cache.get(`metadata:${requestedPath}`) : null;
    // The same successful, still-fresh catalog record must explicitly have
    // validated this route. Numeric metadata does not authorize a guessed slug.
    const verified = metadata?.status === 200 && metadata.expires > now()
      && metadata.verifiedDetailPaths?.includes(requestedPath);
    if (!value && verified && requestedPath === `/movies/resolve/${metadata.body.canonical_slug}`) {
      const rich = cache.get(`detail:/movies/${metadata.body.id}`);
      if (rich?.status === 200 && rich.expires > now() && rich.body.id === metadata.body.id
        && rich.body.canonical_slug === metadata.body.canonical_slug) return send(res, rich);
    }
    const verifiedPerson = !movieRequest && discoveryProof;
    const discoveredMovie = movieRequest && discoveryProof;
    const exactCachedRecord = isExact(requestedPath, exactPath, movieRequest, value?.body);
    // Only previously successful, bounded records survive overload. An
    // unconfirmed slug, 404, or overnight-expired detail cannot become content.
    const withinGrace = value?.status === 200 && value.expires + 6 * 3600000 > now();
    const stale = withinGrace && ((movieRequest && !movieOffers) || exactCachedRecord) ? value : null;
    if (!withinGrace) cache.delete(key);
    if (pending.has(key)) {
      const result = await pending.get(key).operation;
      if (result) return send(res, result);
      if (stale && stale.expires + 6 * 3600000 > now()) return send(res, stale, true, movieOffers);
      // Do not start another lookup when the first upstream attempt failed.
      return res.status(503).set('Cache-Control', 'no-store').set('Retry-After', '60').json({error:movieRequest ? 'Movie details temporarily unavailable' : 'Filmography temporarily unavailable'});
    }
    // Durable records are eligible only for exact keys. A full movie record
    // is a fallback, not a substitute for a fresh lookup of current offers.
    const storeRead = !value && (!knownPath || exactPath) && durable?.read(key,{priority:known || discoveryProof});
    const persisted = storeRead ? await storeRead : null;
    if (res.destroyed) return;
    const local=storeRead ? cache.get(key) : null;
    if (local?.expires > now() && (!persisted || local.observedAt>persisted.observedAt ||
        (local.observedAt===persisted.observedAt && (local.status===404 || persisted.status===200)))) {
      return send(res,local);
    }
    if (persisted && (persisted.status === 404 || !movieOffers)) {
      // Brief exact-key memo only. It never extends the store's absolute
      // expiry, seeds aliases, or qualifies for the ordinary RAM grace.
      cache.set(key,{...persisted,durable:true,expires:Math.min(persisted.expires,now()+30000)});
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
      return sendDurable(res,persisted);
    }
    // Awaiting a store may let another request claim origin work; do not
    // bypass the existing request coalescer.
    if (storeRead && pending.has(key)) {
      const result=await pending.get(key).operation;
      if (result) return send(res,result);
      if (persisted) return sendDurable(res,persisted,true);
      return res.status(503).set('Cache-Control','no-store').set('Retry-After','60').json({error:'Catalog temporarily unavailable'});
    }
    const fallback = stale || persisted;
    const retry = reserve(kind, shape, known, verifiedPerson ? 'verified-person' : (verified || discoveredMovie) ? 'verified-movie' : null);
    if (retry && fallback) return fallback === persisted ? sendDurable(res,persisted,true) : send(res,fallback,true,movieOffers);
    if (retry) {
      // A short refill delay is not evidence that automatic retries will help
      // while callers are competing for a depleted shared budget.
      if (retry.tokensExhausted) res.set('X-ReelBot-Catalog-Admissibility', 'token-limited');
      return res.status(429).set('Cache-Control', 'no-store').set('Retry-After', String(retry.seconds)).json({error:'Please try again shortly', retry_after_seconds:retry.seconds, ...(retry.tokensExhausted ? {catalog_limit:'tokens'} : {})});
    }
    let settle;
    const operation = new Promise(resolve => { settle = resolve; });
    pending.set(key, { kind, operation });
    const originalJson = res.json;
    res.json = function(body) {
      if (res.statusCode >= 500) {
        pending.delete(key); settle(null);
        res.json = originalJson;
        if (fallback && (fallback === stale ? fallback.expires + 6 * 3600000 : fallback.expires) > now()) return fallback === persisted ? sendDurable(res,persisted,true) : send(res,fallback,true,movieOffers);
        return res.set('Cache-Control', 'no-store').set('X-ReelBot-Catalog-Cache', 'MISS').json(body);
      }
      let result = null;
      if ([200,404].includes(res.statusCode)) {
        result = { status: res.statusCode, body, observedAt:now(), expires: now() + (res.statusCode === 404 ? 300000 : ttl) };
        cache.set(key, result);
        if (!knownPath || exactPath) durable?.write(key,res.statusCode,body,ttl);
        if (movieRequest) rememberPersonCredits(result, requestedPath, exactPath);
        // Reuse a successful movie payload across exact canonical and ID URLs,
        // but never reuse one view's data or budget for another view.
        if (res.statusCode === 200 && Number.isSafeInteger(body?.id) &&
            body.id > 0 && /^[a-z0-9][a-z0-9-]*$/.test(body?.canonical_slug || '')) {
          const idPath = movieRequest ? `/movies/${body.id}` : `/person/${body.id}`;
          const slugPath = movieRequest ? `/movies/resolve/${body.canonical_slug}` : `/people/resolve/${body.canonical_slug}`;
          if (movieRequest && kind === 'metadata' && (requestedPath === idPath || (requestedPath === slugPath && !knownPath))) {
            result.verifiedDetailPaths = requestedPath === slugPath ? [idPath, slugPath] : [idPath];
          }
          const seedExact = (path) => {
            const aliasKey = `${cacheKind}:${path}`;
            const prior = cache.get(aliasKey);
            if (aliasKey !== key && prior?.expires > now() &&
                (prior.status === 404 || (prior.status === 200 && prior.body?.id !== body.id))) return;
            cache.set(aliasKey, result);
          };
          seedExact(idPath);
          const numericKey = cacheKind+':'+idPath;
          if (key !== numericKey && !knownPath && requestedPath === slugPath) {
            durable?.write(numericKey,200,body,ttl);
          }
          const verifiedPersonCanonical = !movieRequest && requestedPath === idPath &&
            res.locals?.verifiedPersonCanonicalSlug === body.canonical_slug;
          // A movie title/year slug can collide. For a numeric person detail,
          // only the resolver's explicit canonical proof or exact ID suffix is safe.
          if (requestedPath === slugPath || directAliases.get(slugPath) === idPath || verifiedPersonCanonical) {
            seedExact(slugPath);
          }
        }
        while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
        res.set('Cache-Control', res.statusCode === 200
          ? 'public, max-age=0, s-maxage=21600, stale-while-revalidate=3600'
          : 'public, max-age=0, s-maxage=300');
      }
      pending.delete(key); settle(result);
      res.set('X-ReelBot-Catalog-Cache', 'MISS');
      return originalJson.call(this, body);
    };
    res.once('close', () => { if (pending.get(key)?.operation === operation) { pending.delete(key); settle(null); } });
    next();
  }
  return Object.assign(catalogProtection, {observeMovie, observePerson});
}
module.exports = {createCatalogProtection};

