'use strict';
/**
 * A stream-key encoder that reconnects to a single-publisher channel takes
 * over at once: the new WHIP supersedes the previous session (its transport
 * closes, its producers leave, its stream quota is released once), and the
 * channel's roster shows one publisher. On other channels anonymous
 * stream-key publishes stay separate participants, as before.
 *
 * Before: every anonymous stream-key WHIP got `whip-<Date.now()>`, so a
 * reconnect was a second participant and the dead session's producers stayed
 * until ICE consent expired; WHEP picked the first (dead) producer.
 *
 * Run: node --test test/api/channels/whip-stream-key-takeover.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { makeWhipRig, OFFER } = require('./whipRig');

process.env.ADMIN_TOKEN = 'whip-takeover-admin';
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const apiRouter = require('../../../src/handlers/api/index');
const channelsModule = require('../../../src/api/channels/index');
const ChannelStore = require('../../../src/services/channelStore');

const BROADCAST = 'arn:aws:ivs:us-east-1:000000000000:channel/takeover-broadcast';
const STAGE = 'arn:aws:ivs:us-east-1:000000000000:channel/takeover-stage';
const HANGOUT = 'arn:aws:ivs:us-east-1:000000000000:channel/takeover-hangout';
const CHANNELS = {
  [BROADCAST]: { arn: BROADCAST, recordingConfiguration: { enabled: true, recordingProfile: 'broadcast', resolved: { profile: 'broadcast' } } },
  [STAGE]: { arn: STAGE, recordingConfiguration: { enabled: true, recordingProfile: 'none', resolved: { profile: 'none' } } },
  [HANGOUT]: { arn: HANGOUT, recordingConfiguration: { enabled: true, recordingProfile: 'hangout', resolved: { profile: 'hangout' } } },
};
const KEY_FOR = { [BROADCAST]: 'sk_takeover_b', [STAGE]: 'sk_takeover_s', [HANGOUT]: 'sk_takeover_h' };
const ARN_FOR_KEY = Object.fromEntries(Object.entries(KEY_FOR).map(([arn, k]) => [k, arn]));
const enc = encodeURIComponent;

const rig = makeWhipRig();
let quota = [];
let frames = [];
let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => CHANNELS[arn] || null,
      resolveByKey: async (key) => (ARN_FOR_KEY[key] ? CHANNELS[ARN_FOR_KEY[key]] : null),
    },
    roomManager: rig.roomManager,
    transportManager: rig.transportManager,
    quotaEnforcer: {
      async checkConcurrentStreams() { return { allowed: true }; },
      async incrementStreams(account) { quota.push(['inc', account]); },
      async decrementStreams(account) { quota.push(['dec', account]); },
    },
    streamEventsHub: { emit(arn, type, data) { frames.push({ arn, type, ...data }); } },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { rig.reset(); quota = []; frames = []; });

async function publish(arn, query = '', credential = KEY_FOR[arn]) {
  const res = await fetch(`${base}/api/channels/${enc(arn)}/whip${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${credential}` },
    body: OFFER,
  });
  assert.equal(res.status, 201, await res.text());
  return res.headers.get('location').split('/').pop();
}

function roster(arn) {
  const room = rig.roomManager.getRoom(arn);
  if (!room) return {};
  const out = {};
  for (const [pid, part] of room.participants) out[pid] = [...part.producers.keys()];
  return out;
}

describe('single-publisher channel (recording profile broadcast)', () => {
  it('an anonymous stream-key publish uses the stable publisher id', async () => {
    await publish(BROADCAST);
    assert.deepEqual(Object.keys(roster(BROADCAST)), [channelsModule.STREAM_KEY_PUBLISHER_ID]);
  });

  it('a reconnect supersedes the previous session immediately', async () => {
    const first = await publish(BROADCAST);
    const firstProducers = roster(BROADCAST)[channelsModule.STREAM_KEY_PUBLISHER_ID];
    assert.equal(firstProducers.length, 2);

    const second = await publish(BROADCAST);
    assert.notEqual(first, second);
    // The old transport is gone and only the new session's producers remain.
    assert.equal(rig.transportManager.transports.has(first), false);
    assert.equal(rig.transportManager.transports.has(second), true);
    const now = roster(BROADCAST);
    assert.deepEqual(Object.keys(now), [channelsModule.STREAM_KEY_PUBLISHER_ID]);
    assert.equal(now[channelsModule.STREAM_KEY_PUBLISHER_ID].length, 2);
    for (const id of firstProducers) assert.ok(!now[channelsModule.STREAM_KEY_PUBLISHER_ID].includes(id));

    // Stage sockets hear the old producers leave (the lvs-client resubscribe signal).
    const removed = frames.filter((f) => f.type === 'producer.removed').map((f) => f.producerId).sort();
    assert.deepEqual(removed, [...firstProducers].sort());
    // No participant.left: the publisher never dropped to zero producers.
    assert.equal(frames.filter((f) => f.type === 'participant.left').length, 0);
  });

  it('the superseded session releases its stream quota exactly once', async () => {
    await publish(BROADCAST);
    await publish(BROADCAST);
    assert.deepEqual(quota, [['inc', 'default'], ['inc', 'default'], ['dec', 'default']]);
  });

  it('an explicit participant id is still honoured (no takeover across ids)', async () => {
    await publish(BROADCAST, '?participantId=cam-a');
    await publish(BROADCAST, '?participantId=cam-b');
    assert.deepEqual(Object.keys(roster(BROADCAST)).sort(), ['cam-a', 'cam-b']);
  });

  it('the admin token without an id takes over the same way', async () => {
    const first = await publish(BROADCAST, '', process.env.ADMIN_TOKEN);
    await publish(BROADCAST);
    assert.equal(rig.transportManager.transports.has(first), false);
    assert.deepEqual(Object.keys(roster(BROADCAST)), [channelsModule.STREAM_KEY_PUBLISHER_ID]);
  });
});

describe('channels that may have several stream-key publishers keep separate sessions', () => {
  for (const [label, arn] of [['no recording profile (stage)', STAGE], ['hangout profile', HANGOUT]]) {
    it(label, async () => {
      const first = await publish(arn);
      await new Promise((r) => setTimeout(r, 2)); // distinct whip-<ts> ids
      const second = await publish(arn);
      assert.ok(rig.transportManager.transports.has(first));
      assert.ok(rig.transportManager.transports.has(second));
      const pids = Object.keys(roster(arn));
      assert.equal(pids.length, 2);
      for (const pid of pids) assert.match(pid, /^whip-\d+$/);
    });
  }
});

describe('isSinglePublisherChannel', () => {
  const { isSinglePublisherChannel } = channelsModule;

  function storeWithMemoryRedis() {
    const hashes = new Map();
    const client = {
      async hSet(k, f) { hashes.set(k, { ...(hashes.get(k) || {}), ...f }); },
      async hGetAll(k) { return hashes.get(k) || {}; },
      async set() {}, async sAdd() {},
    };
    return new ChannelStore({ redisMesh: { connected: true, client } });
  }

  it('reads the profile from a stored channel', async () => {
    const store = storeWithMemoryRedis();
    const b = await store.create({ recordingConfiguration: { recordingProfile: 'broadcast' } });
    const legacy = await store.create({ recordingConfiguration: { composePerPeer: false, transcribe: false } });
    const plain = await store.create({});
    const dm = await store.create({ recordingConfiguration: { recordingProfile: 'dm' } });
    assert.equal(isSinglePublisherChannel(await store.get(b.arn)), true);
    assert.equal(isSinglePublisherChannel(await store.get(legacy.arn)), true);
    assert.equal(isSinglePublisherChannel(await store.get(plain.arn)), false);
    assert.equal(isSinglePublisherChannel(await store.get(dm.arn)), false);
  });

  it('is false for a missing channel or config', () => {
    assert.equal(isSinglePublisherChannel(null), false);
    assert.equal(isSinglePublisherChannel({ arn: 'x' }), false);
  });
});
