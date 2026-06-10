/**
 * Test: ViewerTracker service (hub#800)
 *
 * Verifies concurrent viewer tracking with Redis counters and TTL management.
 * Tests cover viewer lifecycle, counts, TTL refresh, shutdown, and Redis failures.
 */

const assert = require('assert');
const ViewerTracker = require('../src/services/ViewerTracker');

// Mock Redis client with extended API for ViewerTracker
function mockRedis({ connected = true, initialData = {}, failOperations = false } = {}) {
  const data = { ...initialData };
  const ttls = {}; // Track TTLs separately

  return {
    connected,
    async incr(key) {
      if (failOperations) throw new Error('Redis unavailable');
      const current = parseInt(data[key], 10) || 0;
      const newVal = current + 1;
      data[key] = String(newVal);
      return newVal;
    },
    async decr(key) {
      if (failOperations) throw new Error('Redis unavailable');
      const current = parseInt(data[key], 10) || 0;
      const newVal = current - 1;
      data[key] = String(newVal);
      return newVal;
    },
    async get(key) {
      if (failOperations) throw new Error('Redis unavailable');
      return data[key] || null;
    },
    async setEx(key, ttl, value) {
      if (failOperations) throw new Error('Redis unavailable');
      data[key] = String(value);
      ttls[key] = ttl;
      return 'OK';
    },
    async expire(key, ttl) {
      if (failOperations) throw new Error('Redis unavailable');
      if (data[key]) {
        ttls[key] = ttl;
        return 1;
      }
      return 0;
    },
    async del(...keys) {
      if (failOperations) throw new Error('Redis unavailable');
      let count = 0;
      for (const key of keys) {
        if (data[key]) {
          delete data[key];
          delete ttls[key];
          count++;
        }
      }
      return count;
    },
    async keys(pattern) {
      if (failOperations) throw new Error('Redis unavailable');
      return Object.keys(data).filter(k => {
        if (pattern.endsWith('*')) {
          const prefix = pattern.slice(0, -1);
          return k.startsWith(prefix);
        }
        return k === pattern;
      });
    },
    // node-redis v4 scanIterator surface used by getAllViewerCounts.
    scanIterator({ MATCH, COUNT } = {}) {
      if (failOperations) {
        return (async function* () { throw new Error('Redis unavailable'); })();
      }
      const matches = Object.keys(data).filter(k => {
        if (!MATCH || MATCH === '*') return true;
        if (MATCH.endsWith('*')) return k.startsWith(MATCH.slice(0, -1));
        return k === MATCH;
      });
      return (async function* () { for (const k of matches) yield k; })();
    },
    // MGET — returns array of values aligned with input keys, null for missing.
    async mGet(keys) {
      if (failOperations) throw new Error('Redis unavailable');
      return keys.map(k => (k in data ? data[k] : null));
    },
    // multi() / exec() — minimal pipeline shim that just sequences the
    // underlying ops. EXPIRE returns 1 if key exists, else 0 (matches the
    // expire() above). Enough for refreshTTLs to round-trip.
    multi() {
      const ops = [];
      const ctx = this;
      const builder = {
        expire(key, ttl) {
          ops.push(async () => {
            if (failOperations) throw new Error('Redis unavailable');
            if (data[key]) { ttls[key] = ttl; return 1; }
            return 0;
          });
          return builder;
        },
        exists(key) {
          ops.push(async () => {
            if (failOperations) throw new Error('Redis unavailable');
            return data[key] ? 1 : 0;
          });
          return builder;
        },
        sRem(key, members) {
          ops.push(async () => {
            if (failOperations) throw new Error('Redis unavailable');
            const set = data[key];
            if (!set || !(set instanceof Set)) return 0;
            const list = Array.isArray(members) ? members : [members];
            let removed = 0;
            for (const m of list) if (set.delete(m)) removed++;
            return removed;
          });
          return builder;
        },
        del(key) {
          ops.push(async () => {
            if (failOperations) throw new Error('Redis unavailable');
            if (data[key]) { delete data[key]; delete ttls[key]; return 1; }
            return 0;
          });
          return builder;
        },
        async exec() {
          const out = [];
          for (const fn of ops) out.push(await fn());
          return out;
        }
      };
      return builder;
    },
    // Test helper to simulate TTL expiration
    _expireKey(key) {
      delete data[key];
      delete ttls[key];
    },
    _getData() {
      return { ...data };
    },
    _getTTL(key) {
      return ttls[key];
    }
  };
}

// Test: Add and remove viewers
async function testViewerLifecycle() {
  console.log('🔍 Testing: viewer lifecycle (add/remove)');

  const redis = mockRedis();
  const tracker = new ViewerTracker({ redis, ttlSeconds: 300 });

  const arn = 'arn:test:channel:1';
  const viewerId = 'viewer-123';

  // Add viewer
  await tracker.addViewer(arn, viewerId, 'whep');

  // Verify Redis state
  const count = await redis.get('viewers:arn:test:channel:1');
  assert.strictEqual(count, '1', 'counter should be 1');

  const viewerData = await redis.get('viewer:arn:test:channel:1:viewer-123');
  assert.strictEqual(viewerData, 'whep', 'viewer type should be stored');

  // Verify local cache
  assert.ok(tracker.localViewers.has(arn), 'local cache should have arn');
  assert.ok(tracker.localViewers.get(arn).has(viewerId), 'local cache should have viewer');

  // Remove viewer
  await tracker.removeViewer(arn, viewerId);

  // Verify Redis state
  const countAfter = await redis.get('viewers:arn:test:channel:1');
  assert.strictEqual(countAfter, null, 'counter should be deleted when reaching 0');

  const viewerDataAfter = await redis.get('viewer:arn:test:channel:1:viewer-123');
  assert.strictEqual(viewerDataAfter, null, 'viewer key should be deleted');

  // Verify local cache
  assert.strictEqual(tracker.localViewers.has(arn), false, 'local cache should be cleaned up');

  console.log('✅ viewer lifecycle works');
}

// Test: Multiple viewers
async function testMultipleViewers() {
  console.log('🔍 Testing: multiple viewers per channel');

  const redis = mockRedis();
  const tracker = new ViewerTracker({ redis });

  const arn = 'arn:test:channel:2';

  await tracker.addViewer(arn, 'viewer-1', 'whep');
  await tracker.addViewer(arn, 'viewer-2', 'hls');
  await tracker.addViewer(arn, 'viewer-3', 'whep');

  const count = await tracker.getViewerCount(arn);
  assert.strictEqual(count, 3, 'count should be 3');

  // Remove one
  await tracker.removeViewer(arn, 'viewer-2');

  const countAfter = await tracker.getViewerCount(arn);
  assert.strictEqual(countAfter, 2, 'count should be 2 after removal');

  console.log('✅ multiple viewers work');
}

// Test: Remove non-existent viewer (no-op)
async function testRemoveNonExistent() {
  console.log('🔍 Testing: remove non-existent viewer (no-op)');

  const redis = mockRedis({ initialData: { 'viewers:arn:test:channel:3': '5' } });
  const tracker = new ViewerTracker({ redis });

  const arn = 'arn:test:channel:3';

  // Remove a viewer that was never added
  await tracker.removeViewer(arn, 'ghost-viewer');

  // Count should remain unchanged
  const count = await tracker.getViewerCount(arn);
  assert.strictEqual(count, 5, 'count should remain unchanged');

  console.log('✅ remove non-existent viewer works (no-op)');
}

// Test: Duplicate add (idempotent in local cache, increments Redis)
async function testDuplicateAdd() {
  console.log('🔍 Testing: duplicate add (local cache idempotent, Redis increments)');

  const redis = mockRedis();
  const tracker = new ViewerTracker({ redis });

  const arn = 'arn:test:channel:4';
  const viewerId = 'viewer-duplicate';

  await tracker.addViewer(arn, viewerId, 'whep');
  await tracker.addViewer(arn, viewerId, 'whep');

  // Local cache should only have one entry (Set deduplicates)
  assert.strictEqual(tracker.localViewers.get(arn).size, 1, 'local cache should have 1 viewer');

  // Redis counter increments both times (intentional, reflects API calls)
  const count = await tracker.getViewerCount(arn);
  assert.strictEqual(count, 2, 'Redis counter reflects both increments');

  console.log('✅ duplicate add behavior validated');
}

// Test: Get all viewer counts
async function testGetAllViewerCounts() {
  console.log('🔍 Testing: get all viewer counts');

  const redis = mockRedis({
    initialData: {
      'viewers:arn:ch1': '10',
      'viewers:arn:ch2': '25',
      'viewers:arn:ch3': '3'
    }
  });
  const tracker = new ViewerTracker({ redis });

  const counts = await tracker.getAllViewerCounts();

  assert.strictEqual(counts.size, 3, 'should return 3 channels');
  assert.strictEqual(counts.get('arn:ch1'), 10);
  assert.strictEqual(counts.get('arn:ch2'), 25);
  assert.strictEqual(counts.get('arn:ch3'), 3);

  console.log('✅ get all viewer counts works');
}

// Test: TTL refresh
async function testTTLRefresh() {
  console.log('🔍 Testing: TTL refresh for active viewers');

  const redis = mockRedis({
    initialData: {
      'viewer:arn:ch1:v1': 'whep',
      'viewer:arn:ch1:v2': 'hls',
      'viewers:arn:ch1': '2'
    }
  });
  const tracker = new ViewerTracker({ redis, ttlSeconds: 300 });

  // Simulate local cache (as if viewers were added locally)
  tracker.localViewers.set('arn:ch1', new Set(['v1', 'v2']));

  // Refresh TTLs
  await tracker.refreshTTLs();

  // Verify TTLs were updated
  assert.strictEqual(redis._getTTL('viewer:arn:ch1:v1'), 300, 'viewer v1 TTL should be refreshed');
  assert.strictEqual(redis._getTTL('viewer:arn:ch1:v2'), 300, 'viewer v2 TTL should be refreshed');
  assert.strictEqual(redis._getTTL('viewers:arn:ch1'), 300, 'channel counter TTL should be refreshed');

  console.log('✅ TTL refresh works');
}

// Test: TTL refresh removes expired viewers from local cache
async function testTTLRefreshExpiredCleanup() {
  console.log('🔍 Testing: TTL refresh removes expired viewers from local cache');

  const redis = mockRedis({
    initialData: {
      'viewer:arn:ch1:v1': 'whep'
      // v2 not in Redis (expired)
    }
  });
  const tracker = new ViewerTracker({ redis, ttlSeconds: 300 });

  // Simulate local cache with both viewers
  tracker.localViewers.set('arn:ch1', new Set(['v1', 'v2']));

  // Refresh TTLs
  await tracker.refreshTTLs();

  // v2 should be removed from local cache
  const viewers = tracker.localViewers.get('arn:ch1');
  assert.ok(viewers.has('v1'), 'v1 should remain in local cache');
  assert.strictEqual(viewers.has('v2'), false, 'v2 should be removed from local cache');

  console.log('✅ TTL refresh expired cleanup works');
}

// Test: Start and stop TTL refresh interval
async function testTTLRefreshInterval() {
  console.log('🔍 Testing: TTL refresh interval start/stop');

  const redis = mockRedis();
  const tracker = new ViewerTracker({ redis });

  // Start refresh (short interval for testing)
  tracker.startTTLRefresh(100);
  assert.ok(tracker._ttlInterval, 'interval should be started');

  // Double-start should be no-op
  tracker.startTTLRefresh(100);
  assert.ok(tracker._ttlInterval, 'interval should still be running');

  // Stop refresh
  tracker.stopTTLRefresh();
  assert.strictEqual(tracker._ttlInterval, null, 'interval should be stopped');

  console.log('✅ TTL refresh interval works');
}

// Test: Shutdown
async function testShutdown() {
  console.log('🔍 Testing: shutdown removes all viewers and stops TTL refresh');

  const redis = mockRedis({
    initialData: {
      'viewer:arn:ch1:v1': 'whep',
      'viewer:arn:ch1:v2': 'hls',
      'viewers:arn:ch1': '2'
    }
  });
  const tracker = new ViewerTracker({ redis });

  // Simulate local viewers
  tracker.localViewers.set('arn:ch1', new Set(['v1', 'v2']));

  // Start TTL refresh
  tracker.startTTLRefresh(100);

  // Shutdown
  await tracker.shutdown();

  // Verify TTL refresh stopped
  assert.strictEqual(tracker._ttlInterval, null, 'TTL refresh should be stopped');

  // Verify local cache cleared
  assert.strictEqual(tracker.localViewers.size, 0, 'local cache should be cleared');

  // Verify Redis cleaned up
  assert.strictEqual(await redis.get('viewer:arn:ch1:v1'), null, 'viewer v1 should be removed');
  assert.strictEqual(await redis.get('viewer:arn:ch1:v2'), null, 'viewer v2 should be removed');
  assert.strictEqual(await redis.get('viewers:arn:ch1'), null, 'counter should be deleted');

  console.log('✅ shutdown works');
}

// Test: Redis unavailable (fail gracefully)
async function testRedisUnavailable() {
  console.log('🔍 Testing: Redis unavailable (operations fail gracefully)');

  const redis = mockRedis({ failOperations: true });
  const tracker = new ViewerTracker({ redis });

  const arn = 'arn:test:channel:fail';
  const viewerId = 'viewer-fail';

  // addViewer should not throw
  await tracker.addViewer(arn, viewerId, 'whep');

  // removeViewer should not throw
  await tracker.removeViewer(arn, viewerId);

  // getViewerCount should return 0
  const count = await tracker.getViewerCount(arn);
  assert.strictEqual(count, 0, 'count should be 0 when Redis fails');

  // getAllViewerCounts should return empty map
  const counts = await tracker.getAllViewerCounts();
  assert.strictEqual(counts.size, 0, 'should return empty map when Redis fails');

  console.log('✅ Redis unavailable handling works');
}

// Test: Empty state
async function testEmptyState() {
  console.log('🔍 Testing: empty state (no viewers)');

  const redis = mockRedis();
  const tracker = new ViewerTracker({ redis });

  const count = await tracker.getViewerCount('arn:empty');
  assert.strictEqual(count, 0, 'count should be 0 for empty channel');

  const allCounts = await tracker.getAllViewerCounts();
  assert.strictEqual(allCounts.size, 0, 'should return empty map');

  console.log('✅ empty state works');
}

async function run() {
  console.log('🧪 ViewerTracker Tests\n');

  try {
    await testViewerLifecycle();
    await testMultipleViewers();
    await testRemoveNonExistent();
    await testDuplicateAdd();
    await testGetAllViewerCounts();
    await testTTLRefresh();
    await testTTLRefreshExpiredCleanup();
    await testTTLRefreshInterval();
    await testShutdown();
    await testRedisUnavailable();
    await testEmptyState();

    console.log('\n📊 All tests passed');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failed:', err.message);
    console.error(err.stack);
    process.exit(1);
  }
}

run();
