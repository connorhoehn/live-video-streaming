'use strict';
/**
 * Two channels whose stream-key publishers both chose `participantId=host`
 * share one RoomManager on the pod. Tearing down the publisher in one
 * channel (WHIP DELETE, participant reap, or the transport closing on its
 * own) must leave the other channel's `host` on its roster.
 *
 * Run: node --test test/api/channels/whip-shared-participant-id.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { makeWhipRig, OFFER } = require('./whipRig');

process.env.ADMIN_TOKEN = 'whip-shared-pid-admin';
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const apiRouter = require('../../../src/handlers/api/index');

const ARN_A = 'arn:aws:ivs:us-east-1:000000000000:channel/shared-pid-a';
const ARN_B = 'arn:aws:ivs:us-east-1:000000000000:channel/shared-pid-b';
const KEYS = { sk_shared_pid_a: ARN_A, sk_shared_pid_b: ARN_B };
const KEY_FOR = { [ARN_A]: 'sk_shared_pid_a', [ARN_B]: 'sk_shared_pid_b' };
const enc = encodeURIComponent;

const rig = makeWhipRig();
let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (arn === ARN_A || arn === ARN_B ? { arn } : null),
      resolveByKey: async (key) => (KEYS[key] ? { arn: KEYS[key] } : null),
    },
    roomManager: rig.roomManager,
    transportManager: rig.transportManager,
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => rig.reset());

async function publish(arn) {
  const res = await fetch(`${base}/api/channels/${enc(arn)}/whip?participantId=host`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${KEY_FOR[arn]}` },
    body: OFFER,
  });
  assert.equal(res.status, 201, await res.text());
  return res.headers.get('location').split('/').pop();
}

function hostIn(arn) {
  const room = rig.roomManager.getRoom(arn);
  return Boolean(room && room.participants.has('host'));
}

describe('a participant id reused across channels', () => {
  it('WHIP DELETE in one channel keeps the other channel\'s publisher', async () => {
    await publish(ARN_A);
    const idB = await publish(ARN_B);
    assert.ok(hostIn(ARN_A) && hostIn(ARN_B));

    const res = await fetch(`${base}/api/channels/${enc(ARN_B)}/whip/${idB}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${KEY_FOR[ARN_B]}` },
    });
    assert.equal(res.status, 200);
    assert.equal(hostIn(ARN_B), false);
    assert.equal(hostIn(ARN_A), true, 'channel A publisher must survive');
  });

  it('participant reap in one channel keeps the other channel\'s publisher', async () => {
    await publish(ARN_A);
    await publish(ARN_B);
    const res = await fetch(`${base}/api/channels/${enc(ARN_A)}/participants/host`, {
      method: 'DELETE', headers: { authorization: `Bearer ${KEY_FOR[ARN_A]}` },
    });
    assert.ok(res.status < 300, `reap status ${res.status}`);
    assert.equal(hostIn(ARN_A), false);
    assert.equal(hostIn(ARN_B), true, 'channel B publisher must survive');
  });

  it('a publisher transport closing on its own leaves only its own channel', async () => {
    const idA = await publish(ARN_A);
    await publish(ARN_B);
    // mediasoup closes a transport's producers with it; each producer's
    // close observer removes it and, on the last one, leaves the room.
    const entry = rig.transportManager.transports.get(idA);
    for (const p of entry.transport.appData.producers.values()) p.close();
    await new Promise((r) => setImmediate(r));
    assert.equal(hostIn(ARN_A), false);
    assert.equal(hostIn(ARN_B), true, 'channel B publisher must survive');
  });
});
