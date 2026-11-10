'use strict';
/**
 * The pickoff relay (picker pod → owner pod, pickoff.proxyWithPickoffToken)
 * forwards the same end-to-end headers as every other inter-pod forwarder
 * (constants.FORWARDED_REQUEST_HEADERS). It used to drop Prefer-Layer and
 * If-None-Match, so a WHEP subscribe relayed through a saturated owner lost
 * its layer preference.
 *
 * Run: node --test test/api/channels/pickoff-header-forwarding.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

process.env.LVS_PICKOFF_SECRET = 'pickoff-header-test-secret';

const pickoff = require('../../../src/api/channels/pickoff');

let upstream;
let seen = null;

before(async () => {
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen = { method: req.method, url: req.url, headers: req.headers, body };
      res.statusCode = 201;
      res.setHeader('content-type', 'application/sdp');
      res.end('v=0\r\n');
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
});
after(() => new Promise((r) => upstream.close(r)));

function fakeRes() {
  const { PassThrough } = require('stream');
  const res = new PassThrough();
  res.statusCode = 200;
  res.headersSent = false;
  res.status = (c) => { res.statusCode = c; return res; };
  res.setHeader = () => {};
  res.type = () => res;
  res.send = () => res;
  return res;
}

describe('pickoff relay header forwarding', () => {
  it('forwards Prefer-Layer, If-None-Match and the pickoff token', async () => {
    const arn = 'arn:test:pickoff-headers';
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const req = {
      method: 'POST',
      originalUrl: `/api/channels/${encodeURIComponent(arn)}/whep`,
      requestId: '0af7651916cd43dd8448eb211c80319c',
      traceparent,
      headers: {
        'content-type': 'application/sdp',
        authorization: 'Bearer viewer',
        'prefer-layer': 'spatial=0',
        'if-none-match': '*',
        'x-sfu-pickoff-hops': '1',
        connection: 'keep-alive',
      },
      body: 'v=0\r\n',
    };
    const deps = {
      channelRouter: {
        async getOwnerNodeId() { return 'owner'; },
        getOwnerHttpAddress() { return { host: '127.0.0.1', port: upstream.address().port }; },
      },
    };
    const ok = await pickoff.proxyWithPickoffToken({ scope: 'whep', arn, req, res: fakeRes(), deps });
    assert.equal(ok, true);
    assert.equal(seen.headers['prefer-layer'], 'spatial=0');
    assert.equal(seen.headers['if-none-match'], '*');
    assert.equal(seen.headers.authorization, 'Bearer viewer');
    assert.equal(seen.headers['content-type'], 'application/sdp');
    assert.equal(seen.headers.traceparent, traceparent);
    assert.ok(seen.headers['x-sfu-pickoff-token'], 'pickoff token minted');
    assert.equal(seen.body, 'v=0\r\n');
  });
});
