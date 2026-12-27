const test = require('node:test');
const assert = require('node:assert/strict');
const {catalogIngress} = require('./catalogIngress');
test('catalog ingress emits only finite operational labels', () => {
  for (const source of ['browser','crawler','other']) for (const phase of ['first','retry']) {
    const marker = 'document-'+source+'-'+phase;
    assert.equal(catalogIngress({'x-reelbot-catalog-ingress':marker}), marker);
  }
  assert.equal(catalogIngress({origin:'https://reelbot.movie','sec-fetch-site':'cross-site'}),'site-browser-hint');
  assert.equal(catalogIngress({referer:'https://reelbot.movie/private-example?private-key=sensitive','sec-fetch-site':'cross-site'}),'site-browser-hint');
  assert.equal(catalogIngress({origin:'https://reelbot.movie.example','user-agent':'axios/1.2.3'}),'unmarked-http-client');
  assert.equal(catalogIngress({'user-agent':'a crawler ExampleBot/1.0'}),'direct-crawler-hint');
  assert.equal(catalogIngress({'user-agent':'Mozilla/5.0'}),'unmarked-browser-hint');
  assert.equal(catalogIngress({'x-reelbot-catalog-ingress':'arbitrary-user-input'}),'unclassified');
  assert.equal(catalogIngress({referer:'https://reelbot.movie.example/','sec-fetch-site':'cross-site'}),'unmarked-browser-hint');
});
