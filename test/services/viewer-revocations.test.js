'use strict';
/**
 * Viewer-session revocation (src/services/viewerRevocations.js) and the
 * per-pod watcher that closes revoked viewers' WHEP transports
 * (src/workers/viewerRevocationWatcher.js). Two pods share a throwaway
 * redis-server and a cluster pubsub; a third case drops the pubsub to show
 * the Redis resync alone converges.
 *
 * Run: node --test test/services/viewer-revocations.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createClient } = require('redis');
const { findRedisServer, startRedis } = require('../helpers/server-process');

const {
  ViewerRevocations, playbackViewerOf, viewerIdError, versionError, revocationKey,
} = require('../../src/services/viewerRevocations');
const ViewerRevocationWatcher = require('../../src/workers/viewerRevocationWatcher');

const haveRedis = Boolean(findRedisServer());
const ARN = 'arn:local:ivs:channel/revocations';
const settle = () => new Promise((r) => setTimeout(r, 20));

/** An in-process stand-in for the cluster pubsub, shared by every pod. */
function sharedPubsub() {
  const subs = [];
  return {
    subscribe(topic, fn) { subs.push({ topic, fn }); return `sub-${subs.length}`; },
    publish(topic, payload) {
      for (const s of subs) if (s.topic === topic) setImmediate(() => s.fn(topic, JSON.parse(JSON.stringify(payload))));
      return Promise.resolve();
    },
  };
}

function transportManagerWith(entries) {
  const transports = new Map(entries);
  const closed = [];
  return {
    transports,
    closed,
    async closeTransport(id) {
      if (!transports.has(id)) return false;
      transports.delete(id);
      closed.push(id);
      return true;
    },
  };
}

describe('token claims', () => {
  it('names the viewer by viewerId, else viewerSession, with version 0 by default', () => {
    assert.deepEqual(playbackViewerOf({ viewerId: 'u1', viewerSessionVersion: 3, viewerSession: 's' }),
      { viewerId: 'u1', viewerSession: 's', viewerSessionVersion: 3 });
    assert.deepEqual(playbackViewerOf({ viewerSession: 'sess-9' }),
      { viewerId: 'sess-9', viewerSession: 'sess-9', viewerSessionVersion: 0 });
    assert.equal(playbackViewerOf({ channelArn: ARN }), null);
    assert.equal(playbackViewerOf(null), null);
    assert.equal(playbackViewerOf({ viewerId: 'u', viewerSessionVersion: -1 }).viewerSessionVersion, 0);
  });

  it('validates viewer ids and versions', () => {
    assert.equal(viewerIdError('u1'), null);
    assert.match(viewerIdError(''), /non-empty/);
    assert.match(viewerIdError('x'.repeat(129)), /at most 128/);
    assert.equal(versionError(0), null);
    assert.match(versionError(1.5), /non-negative integer/);
    assert.match(versionError(-1), /non-negative integer/);
  });
});

describe('the watcher', () => {
  it('closes only the revoked viewer\'s transports in that channel at or below the version', async () => {
    const tm = transportManagerWith([
      ['v0', { roomId: ARN, playbackViewer: { viewerId: 'u1', viewerSessionVersion: 0 } }],
      ['v2', { roomId: ARN, playbackViewer: { viewerId: 'u1', viewerSessionVersion: 2 } }],
      ['other-viewer', { roomId: ARN, playbackViewer: { viewerId: 'u2', viewerSessionVersion: 0 } }],
      ['other-channel', { roomId: 'arn:x', playbackViewer: { viewerId: 'u1', viewerSessionVersion: 0 } }],
      ['no-token', { roomId: ARN }],
    ]);
    const w = new ViewerRevocationWatcher({ viewerRevocations: { subscribe: () => () => {} }, transportManager: tm });
    assert.equal(await w.handle({ arn: ARN, viewerId: 'u1', maxVersion: 1 }), 1);
    assert.deepEqual(tm.closed, ['v0']);
    assert.equal(await w.handle({ arn: ARN, viewerId: 'u1', maxVersion: 5 }), 1);
    assert.deepEqual(tm.closed, ['v0', 'v2']);
  });
});

describe('across pods (throwaway redis-server)', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  let redisProc;
  let clients = [];
  const connect = async () => {
    const c = createClient({ url: redisProc.url });
    c.on('error', () => {});
    await c.connect();
    clients.push(c);
    return c;
  };
  const pods = [];
  async function pod({ pubsub, nodeId, ttlSeconds = 3600, entries = [] }) {
    const revocations = new ViewerRevocations({
      redis: await connect(), nodeId, ttlSeconds: () => ttlSeconds,
      clusterAdapter: pubsub ? { pubsub } : null, syncIntervalMs: 60_000,
    });
    const tm = transportManagerWith(entries);
    const watcher = new ViewerRevocationWatcher({ viewerRevocations: revocations, transportManager: tm });
    watcher.start();
    pods.push(revocations);
    return { revocations, tm, watcher };
  }

  before(async () => { redisProc = await startRedis(); });
  after(async () => {
    for (const p of pods) p.stop();
    for (const c of clients) { try { await c.quit(); } catch (_) { /* gone */ } }
    clients = [];
    if (redisProc) await redisProc.stop();
  });
  beforeEach(async () => { const c = await connect(); await c.flushAll(); });

  it('a revoke on one pod refuses the session and closes its transport on the other pod', async () => {
    const pubsub = sharedPubsub();
    const a = await pod({ pubsub, nodeId: 'pod-a' });
    const b = await pod({
      pubsub, nodeId: 'pod-b',
      entries: [['viewer-transport', { roomId: ARN, playbackViewer: { viewerId: 'u1', viewerSessionVersion: 0 } }]],
    });
    const viewer = { viewerId: 'u1', viewerSessionVersion: 0 };
    assert.equal(await b.revocations.isRevoked(ARN, viewer), false);

    const result = await a.revocations.revoke(ARN, 'u1');
    assert.equal(result.maxVersion, 0);
    await settle();

    assert.equal(b.revocations.isRevokedCached(ARN, viewer), true, 'HLS path (memory) on the other pod');
    assert.equal(await b.revocations.isRevoked(ARN, viewer), true, 'WHEP path (Redis) on the other pod');
    assert.deepEqual(b.tm.closed, ['viewer-transport']);
    // A newer version of the same viewer is let back in, as in IVS.
    assert.equal(await b.revocations.isRevoked(ARN, { viewerId: 'u1', viewerSessionVersion: 1 }), false);
    assert.equal(b.revocations.isRevokedCached(ARN, { viewerId: 'u1', viewerSessionVersion: 1 }), false);
    // Other channels and viewers are untouched.
    assert.equal(await b.revocations.isRevoked('arn:other', viewer), false);
    assert.equal(await b.revocations.isRevoked(ARN, { viewerId: 'u2', viewerSessionVersion: 0 }), false);
  });

  it('keeps the highest revoked version and bounds the entry by the token max TTL', async () => {
    const a = await pod({ pubsub: null, nodeId: 'pod-a', ttlSeconds: 120 });
    assert.equal((await a.revocations.revoke(ARN, 'u1', { versionsLessThanOrEqualTo: 4 })).maxVersion, 4);
    assert.equal((await a.revocations.revoke(ARN, 'u1', { versionsLessThanOrEqualTo: 2 })).maxVersion, 4);
    const ttl = await clients[0].ttl(revocationKey(ARN, 'u1'));
    assert.ok(ttl > 0 && ttl <= 120, `ttl ${ttl}`);
    assert.equal(await a.revocations.isRevoked(ARN, { viewerId: 'u1', viewerSessionVersion: 4 }), true);
    assert.equal(await a.revocations.isRevoked(ARN, { viewerId: 'u1', viewerSessionVersion: 5 }), false);
  });

  it('without the pubsub, the other pod converges on its next resync', async () => {
    const a = await pod({ pubsub: null, nodeId: 'pod-a' });
    const b = await pod({
      pubsub: null, nodeId: 'pod-b',
      entries: [['t1', { roomId: ARN, playbackViewer: { viewerId: 'u9', viewerSessionVersion: 1 } }]],
    });
    await a.revocations.revoke(ARN, 'u9', { versionsLessThanOrEqualTo: 1 });
    await settle();
    assert.equal(b.revocations.isRevokedCached(ARN, { viewerId: 'u9', viewerSessionVersion: 1 }), false, 'not heard yet');
    await b.revocations.sync();
    assert.equal(b.revocations.isRevokedCached(ARN, { viewerId: 'u9', viewerSessionVersion: 1 }), true);
    await settle();
    assert.deepEqual(b.tm.closed, ['t1'], 'the resync also closes the transport');
  });

  it('an entry Redis has expired stops refusing after the next resync', async () => {
    const a = await pod({ pubsub: null, nodeId: 'pod-a', ttlSeconds: 1 });
    await a.revocations.revoke(ARN, 'u1');
    assert.equal(a.revocations.isRevokedCached(ARN, { viewerId: 'u1', viewerSessionVersion: 0 }), true);
    await new Promise((r) => setTimeout(r, 1100));
    await a.revocations.sync();
    assert.equal(a.revocations.isRevokedCached(ARN, { viewerId: 'u1', viewerSessionVersion: 0 }), false);
    assert.equal(await a.revocations.isRevoked(ARN, { viewerId: 'u1', viewerSessionVersion: 0 }), false);
  });
});
