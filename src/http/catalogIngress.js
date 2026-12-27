// Operational counters only: results are fixed labels, and never gate access.
// These are request hints, not verified client identities.
const RENDER_HINTS = new Set([
  'document-browser-first','document-browser-retry',
  'document-crawler-first','document-crawler-retry',
  'document-other-first','document-other-retry',
]);
const CRAWLER = /(?:bot\b|crawl|spider|slurp|facebookexternalhit|HeadlessChrome|preview)/i;
function catalogIngress(headers = {}) {
  const marker = headers['x-reelbot-catalog-ingress'];
  if (RENDER_HINTS.has(marker)) return marker;
  const origin = headers.origin;
  const referer = headers.referer;
  if (origin === 'https://reelbot.movie' || origin === 'https://www.reelbot.movie' ||
      (typeof referer === 'string' && /^https:\/\/(?:www\.)?reelbot\.movie\//.test(referer) &&
       ['same-origin','same-site','cross-site'].includes(headers['sec-fetch-site']))) return 'site-browser-hint';
  const agent = typeof headers['user-agent'] === 'string' ? headers['user-agent'].slice(0,512) : '';
  if (CRAWLER.test(agent)) return 'direct-crawler-hint';
  if (/^(?:node|undici|axios(?:\/[^ ]*)?|curl(?:\/[^ ]*)?|python-requests(?:\/[^ ]*)?)$/i.test(agent)) return 'unmarked-http-client';
  if (headers['sec-fetch-site'] || /Mozilla\//.test(agent)) return 'unmarked-browser-hint';
  return 'unclassified';
}
module.exports = {catalogIngress};
