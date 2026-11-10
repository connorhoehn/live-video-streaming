/**
 * A pod that boots while Redis is down must still join the singleton
 * elections (recording GC, channel reaper, ...) once Redis comes back.
 *
 * SingletonManager used to build its lease store only when the Redis client
 * was connected at start() and never retried, so a pod that booted during a
 * Redis blip ran without leader-elected workers for its whole life. The
 * channelRedis client is one object that reconnects forever
 * (src/services/redis-mesh-state.js), so the store is built on it whatever
 * its state and the claim timer keeps trying.
 *
 * Both ways a node-redis client behaves while disconnected are covered:
 * commands rejecting, and commands waiting in the offline queue.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const SingletonManager = require('../src/cluster/singletons');
const { FakeLeaseRedis } = require('./helpers/fake-lease-redis');

function makeWorker() {
  const w = { running: false, startCalls: 0, stopCalls: 0 };
  w.start = async () => { w.startCalls += 1; w.running = true; };
  w.stop = async () => { w.stopCalls += 1; w.running = false; };
  return w;
}

// node-redis-shaped client over the in-memory lease Redis. `down` makes
// every command reject, as an unreachable Redis with the offline queue off
// or a closed socket does.
function makeOutageClient() {
  const redis = new FakeLeaseRedis();
  const client = {
    down: true,
    calls: 0,
    async sendCommand(args) {
      client.calls += 1;
      if (client.down) throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
      return redis.command(...args);
    },
    on() {},
    off() {},
  };
  return { client, redis };
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('singleton elections after Redis was down at boot', () => {
  it('claims and starts the worker once Redis comes back (commands rejected while down)', async () => {
    const { client } = makeOutageClient();
    const channelRedis = { client, connected: false };
    const worker = makeWorker();
    const mgr = new SingletonManager({ channelRedis, recordingGc: worker, nodeId: 'boot-pod', ttlMs: 600 });
    await mgr.start();
    try {
      // Claim timer is ttl/3 = 200ms: several attempts fail while down.
      await waitFor(() => client.calls >= 3, { timeoutMs: 2000 });
      assert.equal(worker.startCalls, 0, 'no lease while Redis is down');
      assert.equal(mgr.isLeader('recording-gc'), false);
      assert.ok(mgr._leases.get('recording-gc').failing >= 2,
        'failures are counted (logged once at warn, then at debug)');

      client.down = false;
      channelRedis.connected = true;
      await waitFor(() => worker.running, { timeoutMs: 2000 });
      assert.equal(mgr.isLeader('recording-gc'), true);
      assert.equal(mgr._leases.get('recording-gc').failing, 0, 'streak reset after recovery');
    } finally { await mgr.stop(); }
  });

  it('claims once Redis comes back when the acquire waited in the offline queue', async () => {
    const { client, redis } = makeOutageClient();
    client.down = false;
    redis.pause(); // every command waits, as node-redis queues them while reconnecting
    const channelRedis = { client, connected: false };
    const worker = makeWorker();
    const mgr = new SingletonManager({ channelRedis, recordingGc: worker, nodeId: 'boot-pod', ttlMs: 600 });
    await mgr.start();
    try {
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(worker.startCalls, 0);
      assert.equal(client.calls, 1, 'one queued acquire; later ticks join it instead of piling up');

      redis.resume();
      channelRedis.connected = true;
      await waitFor(() => worker.running, { timeoutMs: 3000 });
      assert.equal(mgr.isLeader('recording-gc'), true);
    } finally { await mgr.stop(); }
  });
});
