/**
 * coordination.lock mutual exclusion across pods.
 *
 * Two coordination façades (two pods) share one Redis (an in-memory port that
 * runs distributed-core's own FencedLease scripts). Each pod's dcore
 * cluster.lock is modelled the way the CRDT-registry `distributed` backend
 * behaves: every pod grants every acquire locally (LWW merge, no cross-node
 * exclusion). The façade must not use it while Redis exists.
 */

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const buildCoordination = require('../src/cluster/coordination');
const { FakeLeaseRedis } = require('./helpers/fake-lease-redis');

/** dcore DistributedLock over a CRDT registry: grants everything locally. */
function crdtLikeLock(nodeId) {
  let n = 0;
  return {
    async tryAcquire(lockId, opts = {}) {
      n += 1;
      return { lockId, nodeId, acquiredAt: Date.now(), expiresAt: Date.now() + (opts.ttlMs || 1000), fencingToken: BigInt(n) };
    },
    async acquire(lockId, opts) { return this.tryAcquire(lockId, opts); },
    async release() {},
    async extend(h) { return h; },
  };
}

/** A RedisMeshState stand-in whose node-redis client talks to the fake. */
function meshOver(fake) {
  return {
    connected: true,
    client: {
      sendCommand: (args) => fake.command(...args),
      on() {},
      off() {},
    },
  };
}

function pod(nodeId, channelRedis) {
  return buildCoordination({
    nodeId,
    channelRedis,
    _clusterAdapter: { started: true, nodeId, lock: crdtLikeLock(nodeId) },
  });
}

const held = [];
afterEach(async () => {
  for (const [c, h] of held.splice(0)) { try { await c.lock.release(h); } catch (_) {} }
});

describe('coordination.lock with a Redis client', () => {
  it('gives the lock to exactly one of two pods sharing Redis', async () => {
    const redis = new FakeLeaseRedis();
    const a = pod('sfu-a', meshOver(redis));
    const b = pod('sfu-b', meshOver(redis));
    assert.equal(a.lock.backend(), 'redis');

    const [ha, hb] = await Promise.all([
      a.lock.tryAcquire('recording:arn:x', { ttlMs: 10000 }),
      b.lock.tryAcquire('recording:arn:x', { ttlMs: 10000 }),
    ]);
    const winners = [ha, hb].filter(Boolean);
    assert.equal(winners.length, 1, 'exactly one pod must hold the lock');
    held.push([ha ? a : b, winners[0]]);
    assert.equal(typeof winners[0].fencingToken, 'bigint');
  });

  it('hands the lock to the other pod after release, with a larger fencing token', async () => {
    const redis = new FakeLeaseRedis();
    const a = pod('sfu-a', meshOver(redis));
    const b = pod('sfu-b', meshOver(redis));

    const h1 = await a.lock.tryAcquire('clip:arn:x:0', { ttlMs: 5000 });
    assert.ok(h1);
    assert.equal(await b.lock.tryAcquire('clip:arn:x:0', { ttlMs: 5000 }), null);
    await a.lock.release(h1);
    const h2 = await b.lock.tryAcquire('clip:arn:x:0', { ttlMs: 5000 });
    assert.ok(h2);
    held.push([b, h2]);
    assert.ok(h2.fencingToken > h1.fencingToken);
  });

  it('a stale release cannot free a lock another pod now holds', async () => {
    const redis = new FakeLeaseRedis();
    const a = pod('sfu-a', meshOver(redis));
    const b = pod('sfu-b', meshOver(redis));

    const ha = await a.lock.tryAcquire('recording:arn:y', { ttlMs: 5000 });
    // a's key expires in Redis (e.g. a was partitioned) and b takes it.
    redis.expire('lvs:lock:coord:recording:arn:y');
    const hb = await b.lock.tryAcquire('recording:arn:y', { ttlMs: 5000 });
    assert.ok(hb);
    held.push([b, hb]);
    await a.lock.release(ha);
    assert.equal(await a.lock.tryAcquire('recording:arn:y', { ttlMs: 5000 }), null,
      'b must still hold the lock after a released its stale handle');
  });

  it('stays held past its ttl while the holder keeps working (auto-renewal)', async () => {
    const redis = new FakeLeaseRedis();
    const a = pod('sfu-a', meshOver(redis));
    const b = pod('sfu-b', meshOver(redis));

    const ha = await a.lock.tryAcquire('recording:arn:z', { ttlMs: 300 });
    held.push([a, ha]);
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(ha.isLive(), true);
    assert.equal(await b.lock.tryAcquire('recording:arn:z', { ttlMs: 300 }), null);
    assert.equal(await a.lock.extend(ha, 1000), ha);
  });

  it('a holder whose renewals are refused is fenced and extend() reports LOCK_LOST', async () => {
    const redis = new FakeLeaseRedis();
    const a = pod('sfu-a', meshOver(redis));
    const ha = await a.lock.tryAcquire('recording:arn:w', { ttlMs: 300 });
    redis.steal('lvs:lock:coord:recording:arn:w', 'someone-else');
    await assert.rejects(a.lock.extend(ha), { code: 'LOCK_LOST' });
    assert.equal(ha.isLive(), false);
  });

  it('fails with LOCK_UNAVAILABLE while Redis is disconnected and never uses cluster.lock', async () => {
    const redis = new FakeLeaseRedis();
    const mesh = meshOver(redis);
    mesh.connected = false;
    const a = pod('sfu-a', mesh);
    assert.equal(a.lock.isAvailable(), true, 'callers must still attempt the lock');
    await assert.rejects(a.lock.tryAcquire('recording:arn:x', { ttlMs: 1000 }), { code: 'LOCK_UNAVAILABLE' });
    assert.equal(redis.ops.length, 0, 'no command is queued against a disconnected client');
  });

  it('fails with LOCK_UNAVAILABLE when a Redis command errors', async () => {
    const redis = new FakeLeaseRedis();
    const a = pod('sfu-a', meshOver(redis));
    redis.failNext(1);
    await assert.rejects(a.lock.tryAcquire('recording:arn:x', { ttlMs: 1000 }), { code: 'LOCK_UNAVAILABLE' });
  });

  it('acquire() waits for the holder to release', async () => {
    const redis = new FakeLeaseRedis();
    const a = pod('sfu-a', meshOver(redis));
    const b = pod('sfu-b', meshOver(redis));
    const ha = await a.lock.tryAcquire('res:q', { ttlMs: 5000 });
    setTimeout(() => { a.lock.release(ha); }, 50);
    const hb = await b.lock.acquire('res:q', { ttlMs: 5000, timeoutMs: 2000, retryIntervalMs: 20 });
    held.push([b, hb]);
    await assert.rejects(a.lock.acquire('res:q', { ttlMs: 5000, timeoutMs: 60, retryIntervalMs: 20 }), { code: 'LOCK_TIMEOUT' });
  });

  it('releaseAll() frees every lock this pod holds', async () => {
    const redis = new FakeLeaseRedis();
    const a = pod('sfu-a', meshOver(redis));
    const b = pod('sfu-b', meshOver(redis));
    await a.lock.tryAcquire('res:1', { ttlMs: 5000 });
    await a.lock.tryAcquire('res:2', { ttlMs: 5000 });
    await a.lock.releaseAll();
    const h1 = await b.lock.tryAcquire('res:1', { ttlMs: 5000 });
    const h2 = await b.lock.tryAcquire('res:2', { ttlMs: 5000 });
    assert.ok(h1 && h2);
    held.push([b, h1], [b, h2]);
  });
});

describe('coordination.lock without Redis', () => {
  it('uses the cluster lock (single-node dev)', async () => {
    const c = buildCoordination({ nodeId: 'solo', _clusterAdapter: { started: true, lock: crdtLikeLock('solo') } });
    assert.equal(c.lock.backend(), 'cluster');
    const h = await c.lock.tryAcquire('res:x', { ttlMs: 1000 });
    assert.equal(h.nodeId, 'solo');
  });
});
