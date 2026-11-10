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
 * Streams are charged as publisher slots (one per channel + publisher
 * identity, owned by the session that charged it, expiring unless the
 * holding pod refreshes it), so a reconnect re-takes the slot it already
 * holds instead of charging a second unit, the superseded session's late
 * release leaves its successor's slot alone, and a pod that dies frees its
 * streams by itself.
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
const TENANT = 'arn:aws:ivs:us-east-1:000000000000:channel/quota-reconnect-tenant';
const CHANNELS = {
  [BROADCAST]: { arn: BROADCAST, recordingConfiguration: { enabled: true, recordingProfile: 'broadcast', resolved: { profile: 'broadcast' } } },
  [HANGOUT]: { arn: HANGOUT, recordingConfiguration: { enabled: true, recordingProfile: 'hangout', resolved: { profile: 'hangout' } } },
  [TENANT]: { arn: TENANT, accountId: 'tenant-a', recordingConfiguration: { enabled: true, recordingProfile: 'hangout', resolved: { profile: 'hangout' } } },
};
const KEY_FOR = { [BROADCAST]: 'sk_quota_reconnect_b', [HANGOUT]: 'sk_quota_reconnect_h', [TENANT]: 'sk_quota_reconnect_t' };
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
  quotaEnforcer.setAccountQuota('tenant-a', { MAX_CONCURRENT_STREAMS: 2 });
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
after(() => { quotaEnforcer.stop(); return new Promise((r) => server.close(r)); });
const DEFAULT_SLOT_TTL_MS = new QuotaEnforcer({ redisMesh: null }).streamSlotTtlMs;
beforeEach(async () => {
  for (const [id] of [...rig.transportManager.transports]) {
    await rig.transportManager.closeTransport(id).catch(() => {});
  }
  rig.reset();
  quotaEnforcer.streamSlotTtlMs = DEFAULT_SLOT_TTL_MS;
  for (const account of ['default', 'tenant-a', 'tenant-b']) {
    for (const k of [`quota:streams:${account}`, `quota:stream-slots:${account}`, `quota:stream-slot-owners:${account}`]) {
      await redis.client.del(k);
    }
  }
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

// Live streams charged to an account, however they are stored.
async function streams(account = 'default') {
  return (await quotaEnforcer.getUsage(account)).streams.current;
}

const settle = () => new Promise((r) => setTimeout(r, 20));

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
  it('a reconnect is not charged twice while its old session is still closing', async () => {
    rig.deferClose = true; // the old transport's close observer fires late
    const first = await publish(BROADCAST);
    assert.equal(first.status, 201, first.body);
    const again = await publish(BROADCAST);
    assert.equal(again.status, 201, again.body);
    await settle();
    assert.equal(await streams(), 1, 'the reconnect re-took its own slot');

    // The superseded session's release now runs, after its successor
    // charged the same slot: it must leave that slot charged.
    rig.flushDeferredCloses();
    await settle();
    assert.equal(await streams(), 1, 'the successor still holds the stream');
    const other = await publish(BROADCAST, '?participantId=cam-b');
    assert.equal(other.status, 429, other.body);

    // The successor's own release frees it.
    rig.deferClose = false;
    await rig.transportManager.closeTransport(again.id);
    await settle();
    assert.equal(await streams(), 0);
  });

  it('a pod that dies without releasing frees its streams once their slots expire', async () => {
    quotaEnforcer.streamSlotTtlMs = 60;
    const first = await publish(HANGOUT, '?participantId=host');
    assert.equal(first.status, 201, first.body);
    // The pod dies: nothing releases the stream and nothing refreshes it.
    quotaEnforcer.stop();
    quotaEnforcer._heldSlots.clear();

    const survivor = new QuotaEnforcer({ redisMesh: redis });
    survivor.setAccountQuota('default', { MAX_CONCURRENT_STREAMS: 1 });
    try {
      assert.equal((await survivor.checkConcurrentStreams('default')).allowed, false, 'still live within the slot TTL');
      await new Promise((r) => setTimeout(r, 90));
      const check = await survivor.checkConcurrentStreams('default');
      assert.equal(check.allowed, true, `the dead pod's stream no longer counts (${check.current}/${check.limit})`);
    } finally {
      survivor.stop();
    }
  });

  it('a live session keeps its stream charged past the slot TTL while its pod is up', async () => {
    quotaEnforcer.streamSlotTtlMs = 60;
    quotaEnforcer.streamSlotRefreshMs = 15;
    try {
      const first = await publish(HANGOUT, '?participantId=host');
      assert.equal(first.status, 201, first.body);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await streams(), 1);
      assert.equal((await publish(HANGOUT, '?participantId=guest')).status, 429);
    } finally {
      quotaEnforcer.stop();
      quotaEnforcer.streamSlotRefreshMs = new QuotaEnforcer({ redisMesh: null }).streamSlotRefreshMs;
    }
  });

  it('DELETE releases exactly once, against the account the publish was charged to', async () => {
    const a = await publish(TENANT, '?participantId=host');
    const b = await publish(TENANT, '?participantId=guest');
    assert.equal(a.status, 201, a.body);
    assert.equal(b.status, 201, b.body);
    assert.equal(await streams('tenant-a'), 2);

    // The channel moves to another account while the sessions are live.
    CHANNELS[TENANT].accountId = 'tenant-b';
    try {
      const del = await fetch(`${base}/api/channels/${enc(TENANT)}/whip/${a.id}`, {
        method: 'DELETE', headers: { authorization: `Bearer ${KEY_FOR[TENANT]}` },
      });
      assert.equal(del.status, 200);
      await settle(); // the close observer runs the release too
      assert.equal(await streams('tenant-a'), 1, 'one release, on the charged account');
      assert.equal(await streams('tenant-b'), 0);
    } finally {
      CHANNELS[TENANT].accountId = 'tenant-a';
    }
  });

  it('a transport that closes while its charge is in flight is released', async () => {
    const charge = quotaEnforcer.incrementStreams;
    quotaEnforcer.incrementStreams = async function (...args) {
      // The publisher drops (DTLS failure, tab closed) mid-charge.
      for (const [id, e] of rig.transportManager.transports) {
        if (e.roomId === HANGOUT && e.participantId === 'host') await rig.transportManager.closeTransport(id);
      }
      return charge.apply(this, args);
    };
    try {
      await publish(HANGOUT, '?participantId=host');
    } finally {
      quotaEnforcer.incrementStreams = charge;
    }
    await settle();
    assert.equal(await streams(), 0, 'nothing stays charged for a closed transport');
    assert.equal((await publish(HANGOUT, '?participantId=guest')).status, 201);
  });
});
