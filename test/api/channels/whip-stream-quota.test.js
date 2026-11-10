'use strict';
/**
 * WHIP stream quota: one publish increments the publisher's account once,
 * and teardown decrements that same account exactly once — whether the
 * transport goes away through WHIP DELETE, through its own close (DTLS
 * drop, admin disconnect), or both.
 *
 * Before: the POST kept its quota flags on the object createProducerTransport
 * returns, while WHIP DELETE read them from the transport-map entry (a
 * different object). DELETE closed the transport (whose close observer
 * decremented the real account) and then decremented again, against
 * 'default'.
 *
 * Run: node --test test/api/channels/whip-stream-quota.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { makeWhipRig, OFFER } = require('./whipRig');

const ADMIN = 'whip-quota-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
// The production WHIP limiter allows 10 cold publishes a minute per caller.
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/whip-quota';
const STREAM_KEY = 'sk_whip_quota_owner';
const enc = encodeURIComponent;

let calls = [];
// Each publish is charged and released as its publisher's slot, owned by
// its session (the transport id).
const assertSlot = (opts) => {
  assert.equal(opts && opts.slot, `${ARN}|host`);
  assert.match(String(opts && opts.owner), /^transport-\d+$/);
};
const quotaEnforcer = {
  async checkConcurrentStreams() { return { allowed: true }; },
  async incrementStreams(account, opts) { calls.push(['inc', account]); assertSlot(opts); },
  async decrementStreams(account, opts) { calls.push(['dec', account]); assertSlot(opts); },
};

const rig = makeWhipRig(ARN);
let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      // accountId routes the publish to a non-default quota account.
      get: async (arn) => (arn === ARN ? { arn: ARN, accountId: 'tenant-a' } : null),
      resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
    },
    roomManager: rig.roomManager,
    transportManager: rig.transportManager,
    quotaEnforcer,
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { calls = []; rig.reset(); });

async function publish() {
  const res = await fetch(`${base}/api/channels/${enc(ARN)}/whip?participantId=host`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${STREAM_KEY}` },
    body: OFFER,
  });
  assert.equal(res.status, 201, await res.text());
  return res.headers.get('location').split('/').pop();
}

async function del(transportId) {
  const res = await fetch(`${base}/api/channels/${enc(ARN)}/whip/${transportId}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${STREAM_KEY}` },
  });
  return res.status;
}

describe('WHIP stream quota accounting', () => {
  it('WHIP DELETE decrements the incremented account exactly once', async () => {
    const id = await publish();
    assert.deepEqual(calls, [['inc', 'tenant-a']]);
    assert.equal(await del(id), 200);
    assert.deepEqual(calls, [['inc', 'tenant-a'], ['dec', 'tenant-a']]);
  });

  it('a transport that closes on its own decrements once, and a later DELETE is a no-op', async () => {
    const id = await publish();
    rig.transportManager.transports.get(id).transport.close();
    await new Promise((r) => setImmediate(r)); // the release waits for the charge to settle
    assert.deepEqual(calls, [['inc', 'tenant-a'], ['dec', 'tenant-a']]);
    assert.equal(await del(id), 204);
    assert.deepEqual(calls, [['inc', 'tenant-a'], ['dec', 'tenant-a']]);
  });

  it('a DELETE racing a close observer that fires later still decrements once', async () => {
    rig.deferClose = true;
    const id = await publish();
    assert.equal(await del(id), 200);
    rig.flushDeferredCloses();
    assert.deepEqual(calls, [['inc', 'tenant-a'], ['dec', 'tenant-a']]);
  });

  it('a failed increment is never decremented', async () => {
    const orig = quotaEnforcer.incrementStreams;
    quotaEnforcer.incrementStreams = async () => { throw new Error('redis down'); };
    try {
      const id = await publish();
      assert.equal(await del(id), 200);
      assert.deepEqual(calls, []);
    } finally {
      quotaEnforcer.incrementStreams = orig;
    }
  });
});
