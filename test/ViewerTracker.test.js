const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const ViewerTracker = require('../src/services/ViewerTracker');

// Mock Redis client
class MockRedis {
  constructor() {
    this.store = new Map();
    this.expirations = new Map();
  }

  async incr(key) {
    const current = parseInt(this.store.get(key) || '0', 10);
    const newValue = current + 1;
    this.store.set(key, String(newValue));
    return newValue;
  }

  async decr(key) {
    const current = parseInt(this.store.get(key) || '0', 10);
    const newValue = current - 1;
    this.store.set(key, String(newValue));
    return newValue;
  }

  async get(key) {
    return this.store.get(key) || null;
  }

  async setEx(key, ttl, value) {
    this.store.set(key, value);
    this.expirations.set(key, Date.now() + ttl * 1000);
  }

  async expire(key, ttl) {
    if (this.store.has(key)) {
      this.expirations.set(key, Date.now() + ttl * 1000);
    }
  }

  async del(key) {
    this.store.delete(key);
    this.expirations.delete(key);
    return 1;
  }

  async keys(pattern) {
    const regex = new RegExp('^' + pattern.replace('*', '.*') + '$');
    return Array.from(this.store.keys()).filter(key => regex.test(key));
  }

  // node-redis v4 scanIterator (yielded by getAllViewerCounts).
  scanIterator({ MATCH } = {}) {
    const store = this.store;
    const regex = MATCH
      ? new RegExp('^' + MATCH.replace('*', '.*') + '$')
      : /.*/;
    const keys = Array.from(store.keys()).filter(k => regex.test(k));
    return (async function* () { for (const k of keys) yield k; })();
  }

  async mGet(keys) {
    return keys.map(k => this.store.get(k) || null);
  }

  multi() {
    const ops = [];
    const self = this;
    const builder = {
      expire(key, ttl) {
        ops.push(async () => {
          if (self.store.has(key)) {
            self.expirations.set(key, Date.now() + ttl * 1000);
            return 1;
          }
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
  }

  // Test helper: simulate TTL expiry
  simulateExpiry(key) {
    this.store.delete(key);
    this.expirations.delete(key);
  }

  reset() {
    this.store.clear();
    this.expirations.clear();
  }
}

describe('ViewerTracker', () => {
  let redis;
  let tracker;

  beforeEach(() => {
    redis = new MockRedis();
    tracker = new ViewerTracker({ redis, ttlSeconds: 300 });
  });

  afterEach(() => {
    if (tracker) {
      tracker.stopTTLRefresh();
    }
  });

  describe('addViewer', () => {
    it('should add viewer to local cache and Redis', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
      const viewerId = 'viewer-001';

      await tracker.addViewer(arn, viewerId, 'whep');

      // Check local cache
      assert.ok(tracker.localViewers.has(arn));
      assert.ok(tracker.localViewers.get(arn).has(viewerId));

      // Check Redis
      const count = await redis.get(`viewers:${arn}`);
      assert.strictEqual(count, '1');

      const viewerType = await redis.get(`viewer:${arn}:${viewerId}`);
      assert.strictEqual(viewerType, 'whep');
    });

    it('should increment counter for multiple viewers on same channel', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';

      await tracker.addViewer(arn, 'viewer-001', 'whep');
      await tracker.addViewer(arn, 'viewer-002', 'hls');
      await tracker.addViewer(arn, 'viewer-003', 'whep');

      const count = await redis.get(`viewers:${arn}`);
      assert.strictEqual(count, '3');

      assert.strictEqual(tracker.localViewers.get(arn).size, 3);
    });

    it('should handle duplicate add gracefully', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
      const viewerId = 'viewer-001';

      await tracker.addViewer(arn, viewerId, 'whep');
      await tracker.addViewer(arn, viewerId, 'whep'); // duplicate

      // Local cache should have only one entry (Set deduplication)
      assert.strictEqual(tracker.localViewers.get(arn).size, 1);

      // Redis counter incremented twice (no deduplication)
      const count = await redis.get(`viewers:${arn}`);
      assert.strictEqual(count, '2');
    });

    it('should default to whep type when not specified', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
      const viewerId = 'viewer-001';

      await tracker.addViewer(arn, viewerId);

      const viewerType = await redis.get(`viewer:${arn}:${viewerId}`);
      assert.strictEqual(viewerType, 'whep');
    });
  });

  describe('removeViewer', () => {
    it('should remove viewer from local cache and Redis', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
      const viewerId = 'viewer-001';

      await tracker.addViewer(arn, viewerId, 'whep');
      await tracker.removeViewer(arn, viewerId);

      // Check local cache
      assert.ok(!tracker.localViewers.has(arn));

      // Check Redis
      const count = await redis.get(`viewers:${arn}`);
      assert.strictEqual(count, null);

      const viewerKey = await redis.get(`viewer:${arn}:${viewerId}`);
      assert.strictEqual(viewerKey, null);
    });

    it('should decrement counter when removing one of multiple viewers', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';

      await tracker.addViewer(arn, 'viewer-001', 'whep');
      await tracker.addViewer(arn, 'viewer-002', 'hls');
      await tracker.removeViewer(arn, 'viewer-001');

      const count = await redis.get(`viewers:${arn}`);
      assert.strictEqual(count, '1');

      assert.strictEqual(tracker.localViewers.get(arn).size, 1);
      assert.ok(!tracker.localViewers.get(arn).has('viewer-001'));
      assert.ok(tracker.localViewers.get(arn).has('viewer-002'));
    });

    it('should clean up counter when reaching zero', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
      const viewerId = 'viewer-001';

      await tracker.addViewer(arn, viewerId, 'whep');
      await tracker.removeViewer(arn, viewerId);

      const count = await redis.get(`viewers:${arn}`);
      assert.strictEqual(count, null);
    });

    it('should handle removing nonexistent viewer gracefully', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';

      // Should not throw
      await tracker.removeViewer(arn, 'nonexistent-viewer');

      const count = await redis.get(`viewers:${arn}`);
      assert.strictEqual(count, null);
    });

    it('should clean up local cache when all viewers removed', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';

      await tracker.addViewer(arn, 'viewer-001', 'whep');
      await tracker.addViewer(arn, 'viewer-002', 'hls');
      await tracker.removeViewer(arn, 'viewer-001');
      await tracker.removeViewer(arn, 'viewer-002');

      assert.ok(!tracker.localViewers.has(arn));
    });
  });

  describe('getViewerCount', () => {
    it('should return correct count for channel with viewers', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';

      await tracker.addViewer(arn, 'viewer-001', 'whep');
      await tracker.addViewer(arn, 'viewer-002', 'hls');

      const count = await tracker.getViewerCount(arn);
      assert.strictEqual(count, 2);
    });

    it('should return 0 for nonexistent channel', async () => {
      const count = await tracker.getViewerCount('arn:aws:ivs:us-west-2:123456789012:channel/nonexistent');
      assert.strictEqual(count, 0);
    });

    it('should return 0 after all viewers removed', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';

      await tracker.addViewer(arn, 'viewer-001', 'whep');
      await tracker.removeViewer(arn, 'viewer-001');

      const count = await tracker.getViewerCount(arn);
      assert.strictEqual(count, 0);
    });
  });

  describe('getAllViewerCounts', () => {
    it('should return counts for all channels', async () => {
      const arn1 = 'arn:aws:ivs:us-west-2:123456789012:channel/channel1';
      const arn2 = 'arn:aws:ivs:us-west-2:123456789012:channel/channel2';

      await tracker.addViewer(arn1, 'viewer-001', 'whep');
      await tracker.addViewer(arn1, 'viewer-002', 'hls');
      await tracker.addViewer(arn2, 'viewer-003', 'whep');

      const counts = await tracker.getAllViewerCounts();

      assert.strictEqual(counts.size, 2);
      assert.strictEqual(counts.get(arn1), 2);
      assert.strictEqual(counts.get(arn2), 1);
    });

    it('should return empty map when no viewers', async () => {
      const counts = await tracker.getAllViewerCounts();
      assert.strictEqual(counts.size, 0);
    });
  });

  describe('refreshTTLs', () => {
    it('should extend TTL for active viewers', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
      const viewerId = 'viewer-001';

      await tracker.addViewer(arn, viewerId, 'whep');

      const initialExpiry = redis.expirations.get(`viewer:${arn}:${viewerId}`);
      assert.ok(initialExpiry);

      // Wait a moment and refresh
      await new Promise(resolve => setTimeout(resolve, 10));
      await tracker.refreshTTLs();

      const newExpiry = redis.expirations.get(`viewer:${arn}:${viewerId}`);
      assert.ok(newExpiry >= initialExpiry);
    });

    it('should prune expired viewers from local cache', async () => {
      const arn = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
      const viewerId = 'viewer-001';

      await tracker.addViewer(arn, viewerId, 'whep');

      // Simulate Redis expiry
      redis.simulateExpiry(`viewer:${arn}:${viewerId}`);

      await tracker.refreshTTLs();

      // Should be pruned from local cache
      assert.ok(!tracker.localViewers.has(arn) || !tracker.localViewers.get(arn).has(viewerId));
    });

    it('should handle multiple channels', async () => {
      const arn1 = 'arn:aws:ivs:us-west-2:123456789012:channel/channel1';
      const arn2 = 'arn:aws:ivs:us-west-2:123456789012:channel/channel2';

      await tracker.addViewer(arn1, 'viewer-001', 'whep');
      await tracker.addViewer(arn2, 'viewer-002', 'hls');

      await tracker.refreshTTLs();

      // Both should still be present
      assert.ok(tracker.localViewers.has(arn1));
      assert.ok(tracker.localViewers.has(arn2));
    });
  });

  describe('TTL refresh interval', () => {
    it('should start and stop refresh interval', async () => {
      tracker.startTTLRefresh(100);
      assert.ok(tracker._ttlInterval);

      tracker.stopTTLRefresh();
      assert.strictEqual(tracker._ttlInterval, null);
    });

    it('should not create multiple intervals', async () => {
      tracker.startTTLRefresh(100);
      const firstInterval = tracker._ttlInterval;

      tracker.startTTLRefresh(100);
      assert.strictEqual(tracker._ttlInterval, firstInterval);

      tracker.stopTTLRefresh();
    });
  });

  describe('shutdown', () => {
    it('should remove all local viewers from Redis', async () => {
      const arn1 = 'arn:aws:ivs:us-west-2:123456789012:channel/channel1';
      const arn2 = 'arn:aws:ivs:us-west-2:123456789012:channel/channel2';

      await tracker.addViewer(arn1, 'viewer-001', 'whep');
      await tracker.addViewer(arn1, 'viewer-002', 'hls');
      await tracker.addViewer(arn2, 'viewer-003', 'whep');

      await tracker.shutdown();

      // All viewers should be removed
      const count1 = await redis.get(`viewers:${arn1}`);
      const count2 = await redis.get(`viewers:${arn2}`);
      assert.strictEqual(count1, null);
      assert.strictEqual(count2, null);

      // Local cache should be cleared
      assert.strictEqual(tracker.localViewers.size, 0);
    });

    it('should stop TTL refresh', async () => {
      tracker.startTTLRefresh(100);
      await tracker.shutdown();

      assert.strictEqual(tracker._ttlInterval, null);
    });

    it('should handle shutdown with no active viewers', async () => {
      // Should not throw
      await tracker.shutdown();
      assert.strictEqual(tracker.localViewers.size, 0);
    });
  });
});
