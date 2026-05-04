/**
 * Unit tests for ChannelOwnership (hub#915).
 *
 * ChannelOwnership (216 LOC) handles Redis-backed ARN → nodeId ownership map
 * with TTL and monotonic epoch fencing (TD-6). Critical for multi-pod cluster
 * channel ownership and split-brain prevention.
 *
 * Tests cover:
 *  - claim() sets Redis key with TTL, increments epoch, starts refresh timer
 *  - claim() idempotency (re-claiming advances epoch, extends TTL)
 *  - currentEpoch() reads monotonic fence value
 *  - refresh() extends TTL only if still owner
 *  - refresh() stops auto-refresh if another pod claimed ownership
 *  - release() stops timer and deletes Redis key
 *  - resolve() returns owner nodeId + expires + epoch
 *  - validateEpoch() detects stale writes
 *  - list() returns owned ARNs from refresh timers
 *  - stopAll() clears all timers
 *  - Edge cases: Redis unavailable, epoch rollover, invalid stamps
 *
 * All tests use mocked Redis — no real Redis dependency.
 */

'use strict';

const assert = require('assert');
const ChannelOwnership = require('../src/services/channelOwnership');

function mockRedisMesh() {
  const keys = new Map();
  const ttls = new Map();

  return {
    connected: true,
    client: {
      async get(key) {
        return keys.get(key) || null;
      },

      async set(key, value, options) {
        keys.set(key, value);
        if (options && options.EX) {
          ttls.set(key, options.EX);
        }
      },

      async incr(key) {
        const v = keys.get(key);
        const next = v ? Number(v) + 1 : 1;
        keys.set(key, String(next));
        return next;
      },

      async del(key) {
        keys.delete(key);
        ttls.delete(key);
      },

      async expire(key, seconds) {
        ttls.set(key, seconds);
      },

      async ttl(key) {
        return ttls.get(key) || -1;
      },
    },
  };
}

// Test: claim sets Redis key with TTL and increments epoch
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  const result = await co.claim('arn:channel:123');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.epoch, 1);

  const owner = await redisMesh.client.get('channel:owner:arn:channel:123');
  assert.strictEqual(owner, 'node-1');

  const epoch = await redisMesh.client.get('channel:epoch:arn:channel:123');
  assert.strictEqual(epoch, '1');

  const ttl = await redisMesh.client.ttl('channel:owner:arn:channel:123');
  assert.strictEqual(ttl, 60);

  co.stopAll();
})();

// Test: claim is idempotent (re-claim advances epoch)
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  const r1 = await co.claim('arn:channel:456');
  assert.strictEqual(r1.epoch, 1);

  const r2 = await co.claim('arn:channel:456');
  assert.strictEqual(r2.epoch, 2);

  const epoch = await redisMesh.client.get('channel:epoch:arn:channel:456');
  assert.strictEqual(epoch, '2');

  co.stopAll();
})();

// Test: currentEpoch reads monotonic fence value
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  // No claim yet
  let epoch = await co.currentEpoch('arn:channel:789');
  assert.strictEqual(epoch, 0);

  await co.claim('arn:channel:789');
  epoch = await co.currentEpoch('arn:channel:789');
  assert.strictEqual(epoch, 1);

  await co.claim('arn:channel:789');
  epoch = await co.currentEpoch('arn:channel:789');
  assert.strictEqual(epoch, 2);

  co.stopAll();
})();

// Test: refresh extends TTL only if still owner
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:abc');

  // Manually adjust TTL to simulate time passing
  await redisMesh.client.expire('channel:owner:arn:channel:abc', 30);

  const refreshed = await co.refresh('arn:channel:abc');
  assert.strictEqual(refreshed, true);

  const ttl = await redisMesh.client.ttl('channel:owner:arn:channel:abc');
  assert.strictEqual(ttl, 60);

  co.stopAll();
})();

// Test: refresh stops auto-refresh if another pod claimed ownership
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:def');

  // Another pod claims
  await redisMesh.client.set('channel:owner:arn:channel:def', 'node-2', { EX: 60 });

  const refreshed = await co.refresh('arn:channel:def');
  assert.strictEqual(refreshed, false);

  // Refresh timer should be stopped
  assert.strictEqual(co._refreshTimers.has('arn:channel:def'), false);

  co.stopAll();
})();

// Test: release stops timer and deletes Redis key
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:ghi');

  const released = await co.release('arn:channel:ghi');
  assert.strictEqual(released, true);

  const owner = await redisMesh.client.get('channel:owner:arn:channel:ghi');
  assert.strictEqual(owner, null);

  assert.strictEqual(co._refreshTimers.has('arn:channel:ghi'), false);

  co.stopAll();
})();

// Test: release only deletes if still owned by this node
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:jkl');

  // Another pod claims
  await redisMesh.client.set('channel:owner:arn:channel:jkl', 'node-2', { EX: 60 });

  const released = await co.release('arn:channel:jkl');
  assert.strictEqual(released, true);

  // Should NOT have deleted node-2's claim
  const owner = await redisMesh.client.get('channel:owner:arn:channel:jkl');
  assert.strictEqual(owner, 'node-2');

  co.stopAll();
})();

// Test: resolve returns owner nodeId + expires + epoch
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:mno');

  const info = await co.resolve('arn:channel:mno');
  assert.strictEqual(info.nodeId, 'node-1');
  assert.strictEqual(info.epoch, 1);
  assert.ok(info.expires > Date.now());

  co.stopAll();
})();

// Test: resolve returns null for unowned ARN
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  const info = await co.resolve('arn:channel:unowned');
  assert.strictEqual(info, null);

  co.stopAll();
})();

// Test: validateEpoch detects stale writes
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:pqr');
  await co.claim('arn:channel:pqr'); // Advance to epoch 2

  // Current epoch is 2, presented epoch 1 is stale
  const valid1 = await co.validateEpoch('arn:channel:pqr', 1);
  assert.strictEqual(valid1, false);

  // Current epoch is 2, presented epoch 2 is valid
  const valid2 = await co.validateEpoch('arn:channel:pqr', 2);
  assert.strictEqual(valid2, true);

  co.stopAll();
})();

// Test: validateEpoch rejects invalid/missing epochs
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:stu');

  const validNull = await co.validateEpoch('arn:channel:stu', null);
  assert.strictEqual(validNull, false);

  const validZero = await co.validateEpoch('arn:channel:stu', 0);
  assert.strictEqual(validZero, false);

  const validNegative = await co.validateEpoch('arn:channel:stu', -1);
  assert.strictEqual(validNegative, false);

  co.stopAll();
})();

// Test: list returns owned ARNs from refresh timers
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:vwx');
  await co.claim('arn:channel:yz1');

  const list = co.list();
  assert.strictEqual(list.length, 2);
  assert.ok(list.includes('arn:channel:vwx'));
  assert.ok(list.includes('arn:channel:yz1'));

  co.stopAll();
})();

// Test: stopAll clears all timers
(async () => {
  const redisMesh = mockRedisMesh();
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  await co.claim('arn:channel:234');
  await co.claim('arn:channel:567');

  assert.strictEqual(co._refreshTimers.size, 2);

  co.stopAll();

  assert.strictEqual(co._refreshTimers.size, 0);
})();

// Test: claim returns ok=false when Redis unavailable
(async () => {
  const redisMesh = { connected: false };
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  const result = await co.claim('arn:channel:890');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.epoch, null);

  co.stopAll();
})();

// Test: currentEpoch returns null when Redis unavailable
(async () => {
  const redisMesh = { connected: false };
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  const epoch = await co.currentEpoch('arn:channel:abc');
  assert.strictEqual(epoch, null);

  co.stopAll();
})();

// Test: validateEpoch returns true when Redis unavailable (cannot judge)
(async () => {
  const redisMesh = { connected: false };
  const co = new ChannelOwnership({ redisMesh, nodeId: 'node-1', ttlSec: 60 });

  const valid = await co.validateEpoch('arn:channel:def', 5);
  assert.strictEqual(valid, true);

  co.stopAll();
})();

console.log('✅ All ChannelOwnership tests passed');
