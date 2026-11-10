'use strict';
/**
 * POST /api/channels/:arn/taps refuses destinations inside the SFU's network.
 *
 * Before: the destination went straight to TapManager.createTap, which has no
 * address checks, so a stream-key holder could aim raw RTP (`rtp` target) or
 * HTTP (`webhook-pcm` / `whip` url) at loopback, private, link-local (the
 * instance metadata service) or other in-cluster addresses.
 *
 * URL destinations get the webhook-target rule (src/utils/webhookTarget.js);
 * an RTP host gets the same address rule. LVS_WEBHOOK_ALLOWED_HOSTS admits
 * named internal receivers for both.
 *
 * Run: node --test test/api/channels/tap-destination-check.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'tap-destination-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.LVS_WEBHOOK_ALLOWED_HOSTS;
// This suite sends dozens of stream-key tap creates from one address, past
// the tap.create rate limit (route-rate-limits.test.js covers the limit).
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/taps-a';
const STREAM_KEY = 'sk_taps_owner';
const enc = encodeURIComponent;

// DNS stand-in: names under .internal resolve to a private address, the rest
// to a public one.
async function lookup(host) {
  if (host.endsWith('.internal')) return [{ address: '10.0.0.9', family: 4 }];
  return [{ address: '93.184.216.34', family: 4 }];
}

let created = [];
let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (arn === ARN ? { arn: ARN } : null),
      resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
    },
    webhookTargetLookup: lookup,
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map(), getProducer: () => null },
    tapManager: {
      createTap: async (spec) => { created.push(spec.destination); return { tapId: 'tap_1', ...spec }; },
      listTaps: () => [],
      deleteTap: async () => true,
    },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { created = []; });

async function postTap(destination) {
  const res = await fetch(`${base}/api/channels/${enc(ARN)}/taps`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${STREAM_KEY}` },
    body: JSON.stringify({ destination }),
  });
  return { status: res.status, body: await res.json() };
}

describe('RTP tap targets', () => {
  for (const target of [
    '127.0.0.1:5004', '10.0.0.5:5004', '172.20.1.1:5004', '192.168.1.10:5004',
    '169.254.169.254:80', '0.0.0.0:5004', 'localhost:5004', 'sfu.internal:5004',
    '2130706433:5004', '127.1:5004',
  ]) {
    it(`refuses ${target}`, async () => {
      const res = await postTap({ type: 'rtp', target });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.deepEqual(created, []);
    });
  }

  it('refuses a target without host:port', async () => {
    assert.equal((await postTap({ type: 'rtp', target: '93.184.216.34' })).status, 400);
    assert.deepEqual(created, []);
  });

  it('accepts a public address', async () => {
    const res = await postTap({ type: 'rtp', target: '93.184.216.34:5004' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(created.length, 1);
  });
});

describe('URL tap destinations', () => {
  for (const [type, url] of [
    ['webhook-pcm', 'http://127.0.0.1:8080/pcm'],
    ['webhook-pcm', 'http://169.254.169.254/latest/meta-data/'],
    ['webhook-pcm', 'http://transcriber.internal/pcm'],
    ['whip', 'http://localhost:8889/whip'],
    ['whip', 'http://[::1]/whip'],
    ['whip', 'https://ingest.internal/whip'],
    ['whip', 'ftp://example.com/whip'],
  ]) {
    it(`refuses ${type} ${url}`, async () => {
      const res = await postTap({ type, url });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.deepEqual(created, []);
    });
  }

  it('refuses a URL destination without a url', async () => {
    assert.equal((await postTap({ type: 'whip' })).status, 400);
  });

  it('accepts public URLs', async () => {
    assert.equal((await postTap({ type: 'webhook-pcm', url: 'https://asr.example.com/pcm' })).status, 201);
    assert.equal((await postTap({ type: 'whip', url: 'https://ingest.example.com/whip' })).status, 201);
    assert.equal(created.length, 2);
  });
});

describe('operator allowlist', () => {
  it('LVS_WEBHOOK_ALLOWED_HOSTS admits a named internal receiver', async () => {
    process.env.LVS_WEBHOOK_ALLOWED_HOSTS = 'transcriber.internal';
    try {
      assert.equal((await postTap({ type: 'webhook-pcm', url: 'http://transcriber.internal/pcm' })).status, 201);
      assert.equal((await postTap({ type: 'rtp', target: 'transcriber.internal:5004' })).status, 201);
    } finally {
      delete process.env.LVS_WEBHOOK_ALLOWED_HOSTS;
    }
  });
});

describe('operator (admin token) callers', () => {
  // platform-api creates the live-captions tap with the admin token and an
  // in-cluster/loopback sink (default http://localhost:3915/pcm). The address
  // rule guards against channel owners, not the operator.
  async function postTapAs(token, destination) {
    const res = await fetch(`${base}/api/channels/${enc(ARN)}/taps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ destination }),
    });
    return { status: res.status, body: await res.json() };
  }

  it('the admin token may aim a tap at the loopback live-captions sink', async () => {
    const res = await postTapAs(ADMIN, { type: 'webhook-pcm', url: 'http://localhost:3915/pcm' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(created, [{ type: 'webhook-pcm', url: 'http://localhost:3915/pcm' }]);
  });

  it('the admin token may use private and in-cluster addresses for every destination type', async () => {
    assert.equal((await postTapAs(ADMIN, { type: 'webhook-pcm', url: 'http://transcriber.internal/pcm' })).status, 201);
    assert.equal((await postTapAs(ADMIN, { type: 'whip', url: 'http://10.0.0.5:8889/whip' })).status, 201);
    assert.equal((await postTapAs(ADMIN, { type: 'rtp', target: '127.0.0.1:5004' })).status, 201);
    assert.equal(created.length, 3);
  });

  it('the stream key is still refused the same loopback sink', async () => {
    const res = await postTapAs(STREAM_KEY, { type: 'webhook-pcm', url: 'http://localhost:3915/pcm' });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.deepEqual(created, []);
  });

  for (const [label, destination] of [
    ['a non-http url', { type: 'whip', url: 'ftp://10.0.0.5/whip' }],
    ['an unparseable url', { type: 'webhook-pcm', url: 'not a url' }],
    ['a url with credentials', { type: 'webhook-pcm', url: 'http://user:pw@localhost:3915/pcm' }],
    ['a missing url', { type: 'webhook-pcm' }],
    ['an rtp target without a port', { type: 'rtp', target: '127.0.0.1' }],
    ['an rtp target the URL parser rewrites', { type: 'rtp', target: '127.1:5004' }],
    ['an unknown type', { type: 'carrier-pigeon', url: 'http://localhost/' }],
  ]) {
    it(`the admin token still gets shape checks: refuses ${label}`, async () => {
      const res = await postTapAs(ADMIN, destination);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.deepEqual(created, []);
    });
  }
});

describe('other destination types', () => {
  it('an unknown destination type is a 400, not a 500', async () => {
    assert.equal((await postTap({ type: 'carrier-pigeon', url: 'https://example.com' })).status, 400);
    assert.deepEqual(created, []);
  });
});
