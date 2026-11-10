'use strict';
/**
 * An encoder that reconnects while its old WHIP session is still live is
 * not refused by the concurrent-stream quota.
 *
 * The stream quota middleware runs before the WHIP handler supersedes the
 * publisher's previous session, so an account sitting exactly at its limit
 * used to get 429 on reconnect until the old session timed out (up to
 * ~45 s). The check now leaves out the live sessions on this pod that the
 * request will supersede (same channel, same publisher identity). Any other
 * publish at the limit is still refused.
 *
 * Real QuotaEnforcer over an in-memory Redis double; limit 1.
 *
 * Run: node --test test/api/channels/whip-stream-quota-reconnect.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { makeWhipRig, OFFER } = require('./whipRig');
const QuotaEnforcer = require('../../../src/services/quotaEnforcer');
const { fakeQuotaRedis } = require('../../helpers/fake-quota-redis');

process.env.ADMIN_TOKEN = 'whip-quota-reconnect-admin';
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const apiRouter = require('../../../src/handlers/api/index');
const { STREAM_KEY_PUBLISHER_ID } = require('../../../src/api/channels/index');

const BROADCAST = 'arn:aws:ivs:us-east-1:000000000000:channel/quota-reconnect-broadcast';
const HANGOUT = 'arn:aws:ivs:us-east-1:000000000000:channel/quota-reconnect-hangout';
const CHANNELS = {
  [BROADCAST]: { arn: BROADCAST, recordingConfiguration: { enabled: true, recordingProfile: 'broadcast', resolved: { profile: 'broadcast' } } },
  [HANGOUT]: { arn: HANGOUT, recordingConfiguration: { enabled: true, recordingProfile: 'hangout', resolved: { profile: 'hangout' } } },
};
const KEY_FOR = { [BROADCAST]: 'sk_quota_reconnect_b', [HANGOUT]: 'sk_quota_reconnect_h' };
const ARN_FOR_KEY = Object.fromEntries(Object.entries(KEY_FOR).map(([arn, k]) => [k, arn]));
const enc = encodeURIComponent;

const rig = makeWhipRig();
let redis;
let quotaEnforcer;
let server;
let base;

before(async () => {
  redis = fakeQuotaRedis();
  quotaEnforcer = new QuotaEnforcer({ redisMesh: redis });
  quotaEnforcer.setAccountQuota('default', { MAX_CONCURRENT_STREAMS: 1 });
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => CHANNELS[arn] || null,
      resolveByKey: async (key) => (ARN_FOR_KEY[key] ? CHANNELS[ARN_FOR_KEY[key]] : null),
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
beforeEach(async () => {
  for (const [id] of [...rig.transportManager.transports]) {
    await rig.transportManager.closeTransport(id).catch(() => {});
  }
  rig.reset();
  await redis.client.del('quota:streams:default');
});

async function publish(arn, query = '') {
  const res = await fetch(`${base}/api/channels/${enc(arn)}/whip${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${KEY_FOR[arn]}` },
    body: OFFER,
  });
  const body = await res.text();
  return { status: res.status, body, id: res.status === 201 ? res.headers.get('location').split('/').pop() : null };
}

async function streams() {
  return parseInt(await redis.client.get('quota:streams:default'), 10) || 0;
}

describe('WHIP stream quota at the limit', () => {
  it('a broadcast encoder that reconnects is admitted and takes over its old session', async () => {
    const first = await publish(BROADCAST);
    assert.equal(first.status, 201, first.body);
    assert.equal(await streams(), 1);

    const again = await publish(BROADCAST);
    assert.equal(again.status, 201, again.body);
    assert.equal(rig.transportManager.transports.has(first.id), false, 'old session superseded');
    // The release is fire-and-forget from the close observer.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await streams(), 1, 'still one stream: charged once, the old one released');
    const live = [...rig.transportManager.transports.values()].filter((e) => e.roomId === BROADCAST);
    assert.deepEqual(live.map((e) => e.participantId), [STREAM_KEY_PUBLISHER_ID]);
  });

  it('a named publisher that republishes is admitted', async () => {
    assert.equal((await publish(HANGOUT, '?participantId=host')).status, 201);
    assert.equal((await publish(HANGOUT, '?participantId=host')).status, 201);
  });

  it('a second publisher on the broadcast channel is refused', async () => {
    assert.equal((await publish(BROADCAST, '?participantId=cam-a')).status, 201);
    const second = await publish(BROADCAST, '?participantId=cam-b');
    assert.equal(second.status, 429, second.body);
    assert.match(second.body, /Concurrent stream limit exceeded \(1\/1\)/);
  });

  it('an anonymous publish on a multi-publisher channel is a new publisher and is refused', async () => {
    assert.equal((await publish(HANGOUT)).status, 201);
    assert.equal((await publish(HANGOUT)).status, 429);
  });

  it('a session on another channel is not superseded and still counts', async () => {
    assert.equal((await publish(HANGOUT, '?participantId=whip-publisher')).status, 201);
    assert.equal((await publish(BROADCAST)).status, 429);
  });
});
