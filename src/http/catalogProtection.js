const catalogAliases = require('../catalogAliases.json');
// Bounds novel catalog reads across all callers, including distributed crawlers.
// Cached pages and simultaneous reads of the same page do not spend this budget.
// Public metadata has its own capacity for a full ~4,000-page sitemap crawl;
// interactive detail reads retain the smaller budget and concurrency protection.
function createCatalogProtection({ now = Date.now, maxEntries = 12000, ttl = 6 * 3600000,
  metadataPerHour = 6000, detailPerHour = 1200, burst = 60, metadataBurst = 6000, maxPending = 20, metadataReserved = 4, aliases = catalogAliases, reportLimited = null } = {}) {
  const movieTitleAliases = new Map();
  for (const [path, target] of Object.entries(aliases)) {
    if (!path.startsWith('/movies/resolve/')) continue;
    const titlePath = path.replace(/-\d{4}$/, '');
    if (!movieTitleAliases.has(titlePath)) movieTitleAliases.set(titlePath, target);
    else if (movieTitleAliases.get(titlePath) !== target) movieTitleAliases.set(titlePath, null);
  }
  const cache = new Map();
  const pending = new Map();
  const buckets = new Map();
  const admissionReports = new Map();
  function noteAdmissionLimit(kind, reason, pendingCount, detailPending, time) {
    if (!reportLimited) return;
    const key = `${kind}:${reason}`;
    const report = admissionReports.get(key) || { lastAt: -Infinity, count: 0 };
    report.count += 1;
    admissionReports.set(key, report);
    if (time - report.lastAt < 60_000) return;
    const count = report.count;
    report.count = 0;
    report.lastAt = time;
    try {
      reportLimited({ kind, reason, count, pending: pendingCount, detailPending });
    } catch (_) {
      // Diagnostics should never change admission behavior.
    }
  }
  function reserve(kind) {
    const time = now();
    const rate = (kind === 'metadata' ? metadataPerHour : detailPerHour) / 3600000;
    const capacity = kind === 'metadata' ? metadataBurst : burst;
    const bucket = buckets.get(kind) || { tokens: capacity, updated: time };
    bucket.tokens = Math.min(capacity, bucket.tokens + Math.max(0, time - bucket.updated) * rate);
    bucket.updated = time;
    buckets.set(kind, bucket);
    const detailPending = [...pending.keys()].filter(key => key.startsWith('detail:')).length;
    const tokensExhausted = bucket.tokens < 1;
    const concurrencyExhausted = pending.size >= maxPending || (kind === 'detail' && detailPending >= maxPending - metadataReserved);
    if (tokensExhausted || concurrencyExhausted) {
      noteAdmissionLimit(kind, tokensExhausted ? (concurrencyExhausted ? 'both' : 'tokens') : 'concurrency', pending.size, detailPending, time);
      return Math.max(1, Math.ceil((1 - bucket.tokens) / rate / 1000));
    }
    bucket.tokens -= 1;
    return 0;
  }
  function send(res, value, stale = false) {
    res.set('Cache-Control', stale ? 'public, max-age=0, s-maxage=60' : value.status === 200
      ? 'public, max-age=0, s-maxage=21600, stale-while-revalidate=3600'
      : 'public, max-age=0, s-maxage=300');
    res.set('X-ReelBot-Catalog-Cache', stale ? 'STALE' : 'HIT');
    return res.status(value.status).json(value.body);
  }
  return async function catalogProtection(req, res, next) {
    if (!['GET', 'HEAD'].includes(req.method)) return next();
    if (!/^\/(?:movies\/(?:resolve\/[^/]+|\d+)|people\/resolve\/[^/]+|person\/\d+)$/.test(req.path)) return next();
    // Our editorial catalogue already has verified immutable IDs. Route those
    // slugs directly, including punctuation and alternate English titles that
    // upstream title search does not reliably find. Keep query parameters.
    const requestedPath = req.path;
    const knownPath = aliases[requestedPath] || movieTitleAliases.get(requestedPath.replace(/-\d{4}$/, ''));
    if (knownPath) req.url = knownPath + req.url.slice(requestedPath.length);
    const kind = req.query.view === 'metadata' ? 'metadata' : 'detail';
    const key = `${kind}:${req.path}`;
    const value = cache.get(key);
    if (value && value.expires > now()) return send(res, value);
    // Keep successful public metadata in the existing bounded cache for a six-hour overload grace period.
    const stale = kind === 'metadata' && value?.status === 200 && value.expires + 6 * 3600000 > now() ? value : null;
    if (!stale) cache.delete(key);
    if (pending.has(key)) {
      const result = await pending.get(key);
      if (result) return send(res, result);
      if (stale && stale.expires + 6 * 3600000 > now()) return send(res, stale, true);
      // Do not start another lookup when the first upstream attempt failed.
      return res.status(503).set('Cache-Control', 'no-store').set('Retry-After', '60').json({error:'Movie details temporarily unavailable'});
    }
    const retry = reserve(kind);
    if (retry && stale) return send(res, stale, true);
    if (retry) return res.status(429).set('Cache-Control', 'no-store').set('Retry-After', String(retry)).json({error:'Please try again shortly', retry_after_seconds:retry});
    let settle;
    const operation = new Promise(resolve => { settle = resolve; });
    pending.set(key, operation);
    const originalJson = res.json;
    res.json = function(body) {
      let result = null;
      if ([200,404].includes(res.statusCode)) {
        result = { status: res.statusCode, body, expires: now() + (res.statusCode === 404 ? 300000 : ttl) };
        cache.set(key, result);
        // Reuse a successful movie payload across exact canonical and ID URLs,
        // but never reuse one view's data or budget for another view.
        const movieRequest = req.path.startsWith('/movies/');
        if ((movieRequest || kind === 'metadata') && res.statusCode === 200 && Number.isSafeInteger(body?.id) &&
            body.id > 0 && /^[a-z0-9][a-z0-9-]*$/.test(body?.canonical_slug || '')) {
          const idPath = movieRequest ? `/movies/${body.id}` : `/person/${body.id}`;
          const slugPath = movieRequest ? `/movies/resolve/${body.canonical_slug}` : `/people/resolve/${body.canonical_slug}`;
          cache.set(`${kind}:${idPath}`, result);
          // A title/year slug may refer to more than one film. A numeric
          // detail response must never take over that slug from the resolver.
          if (kind === 'metadata' || requestedPath === slugPath || aliases[slugPath] === idPath) {
            cache.set(`${kind}:${slugPath}`, result);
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
    res.once('close', () => { if (pending.get(key) === operation) { pending.delete(key); settle(null); } });
    next();
  };
}
module.exports = {createCatalogProtection};

