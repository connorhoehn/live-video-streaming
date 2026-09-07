const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const ViewerTracker = require('../src/services/ViewerTracker');

// Mock Redis client.
//
// Presence is a sorted set per channel now — member = viewerId, score = last
// heartbeat — so the counter/`setEx` surface this mock used to model is gone.
// See the note on VIEWERS_PREFIX in the class: the counter and the per-viewer
// keys had independent TTLs and could not stay in agreement.
class MockRedis {
  constructor() {
    this.store = new Map();      // key -> Map<member, score>
    this.expirations = new Map();
  }

  _zset(key) {
    if (!this.store.has(key)) this.store.set(key, new Map());
    return this.store.get(key);
  }

  // Reads must not materialise a key: real Redis does not, and a mock that
  // did would hide "the last viewer out leaves nothing behind".
  _peek(key) { return this.store.get(key) || new Map(); }

  async zAdd(key, { score, value }) { this._zset(key).set(value, score); return 1; }
  async zRem(key, value) { return this._peek(key).delete(value) ? 1 : 0; }
  async zCard(key) { return this._peek(key).size; }
  async zRemRangeByScore(key, min, max) {
    const set = this._peek(key);
    let removed = 0;
    for (const [member, score] of [...set]) {
      if (score >= min && score <= max) { set.delete(member); removed++; }
    }
    return removed;
  }

  /** Test helper: age a viewer's heartbeat out of the window. */
  backdate(key, member, ms) {
    const set = this._peek(key);
    if (set.has(member)) set.set(member, Date.now() - ms);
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
      zAdd(key, entry) { ops.push(() => self.zAdd(key, entry)); return builder; },
      zRem(key, value) { ops.push(() => self.zRem(key, value)); return builder; },
      zCard(key) { ops.push(() => self.zCard(key)); return builder; },
      del(key) { ops.push(() => self.del(key)); return builder; },
      zRemRangeByScore(key, min, max) {
        ops.push(() => self.zRemRangeByScore(key, min, max));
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
    const ARN = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
    const key = (arn) => `viewers:z:${arn}`;

    it('records the viewer as present, and caches a connection-backed one locally', async () => {
      await tracker.addViewer(ARN, 'viewer-001', 'whep');

      assert.ok(tracker.localViewers.get(ARN).has('viewer-001'));
      assert.strictEqual(await redis.zCard(key(ARN)), 1);
    });

    it('counts each viewer on a channel once', async () => {
      await tracker.addViewer(ARN, 'viewer-001', 'whep');
      await tracker.addViewer(ARN, 'viewer-002', 'hls');
      await tracker.addViewer(ARN, 'viewer-003', 'whep');

      assert.strictEqual(await redis.zCard(key(ARN)), 3);
      // The hls viewer is deliberately not cached: nothing will ever tell us
      // it left, so this node must not keep asserting it is here.
      assert.strictEqual(tracker.localViewers.get(ARN).size, 2);
    });

    it('treats a repeat announcement as a heartbeat, not a second viewer', async () => {
      // This is the whole reason presence is a sorted set: an HLS player
      // re-fetches its manifest every few seconds, and the old INCR counter
      // added a body on every poll.
      await tracker.addViewer(ARN, 'viewer-001', 'whep');
      await tracker.addViewer(ARN, 'viewer-001', 'whep');
      await tracker.addViewer(ARN, 'viewer-001', 'whep');

      assert.strictEqual(tracker.localViewers.get(ARN).size, 1);
      assert.strictEqual(await redis.zCard(key(ARN)), 1);
    });

    it('defaults to a connection-backed viewer when no type is given', async () => {
      await tracker.addViewer(ARN, 'viewer-001');
      assert.ok(tracker.localViewers.get(ARN).has('viewer-001'), 'cached, so type defaulted to whep');
    });
  });

  describe('removeViewer', () => {
    const ARN = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
    const key = (arn) => `viewers:z:${arn}`;

    it('withdraws the viewer from the cache and from Redis', async () => {
      await tracker.addViewer(ARN, 'viewer-001', 'whep');
      await tracker.removeViewer(ARN, 'viewer-001');

      assert.ok(!tracker.localViewers.has(ARN));
      assert.strictEqual(await redis.zCard(key(ARN)), 0);
    });

    it('leaves the others counted', async () => {
      await tracker.addViewer(ARN, 'viewer-001', 'whep');
      await tracker.addViewer(ARN, 'viewer-002', 'whep');
      await tracker.removeViewer(ARN, 'viewer-001');

      assert.strictEqual(await redis.zCard(key(ARN)), 1);
      assert.strictEqual(tracker.localViewers.get(ARN).size, 1);
      assert.ok(tracker.localViewers.get(ARN).has('viewer-002'));
    });

    it('leaves no key behind when the last viewer goes', async () => {
      await tracker.addViewer(ARN, 'viewer-001', 'whep');
      await tracker.removeViewer(ARN, 'viewer-001');
      assert.ok(!redis.store.has(key(ARN)), 'an unwatched channel occupies nothing');
    });

    it('is a no-op for a viewer who was never here', async () => {
      await tracker.removeViewer(ARN, 'nonexistent-viewer');
      assert.strictEqual(await redis.zCard(key(ARN)), 0);
    });

    it('should clean up local cache when all viewers removed', async () => {
      await tracker.addViewer(ARN, 'viewer-001', 'whep');
      await tracker.addViewer(ARN, 'viewer-002', 'whep');
      await tracker.removeViewer(ARN, 'viewer-001');
      await tracker.removeViewer(ARN, 'viewer-002');
      assert.ok(!tracker.localViewers.has(ARN));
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
    const ARN = 'arn:aws:ivs:us-west-2:123456789012:channel/abcd1234';
    const key = (arn) => `viewers:z:${arn}`;

    it('re-asserts a connected viewer whose heartbeat has gone stale', async () => {
      const tick = new ViewerTracker({ redis, ttlSeconds: 60 });
      await tick.addViewer(ARN, 'viewer-001', 'whep');
      redis.backdate(key(ARN), 'viewer-001', 59_000);

      await tick.refreshTTLs();

      // Still connected, so still counted — the node holding the transport is
      // the authority on that.
      assert.strictEqual(await tick.getViewerCount(ARN), 1);
    });

    it('does not resurrect an hls viewer who stopped polling', async () => {
      // Nothing will ever tell us an HLS viewer left, so they are not cached
      // and the refresh loop must not speak for them. Otherwise the count
      // could only ever go up.
      const tick = new ViewerTracker({ redis, ttlSeconds: 60 });
      await tick.addViewer(ARN, 'hls-1', 'hls');
      redis.backdate(key(ARN), 'hls-1', 61_000);

      await tick.refreshTTLs();

      assert.strictEqual(await tick.getViewerCount(ARN), 0);
    });

    it('should handle multiple channels', async () => {
      const arn1 = 'arn:aws:ivs:us-west-2:123456789012:channel/channel1';
      const arn2 = 'arn:aws:ivs:us-west-2:123456789012:channel/channel2';

      await tracker.addViewer(arn1, 'viewer-001', 'whep');
      await tracker.addViewer(arn2, 'viewer-002', 'whep');

      await tracker.refreshTTLs();

      assert.strictEqual(await tracker.getViewerCount(arn1), 1);
      assert.strictEqual(await tracker.getViewerCount(arn2), 1);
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

      // Everything this node was speaking for is withdrawn. The hls viewer is
      // not: nobody told us they left, so their own heartbeat has to lapse.
      assert.strictEqual(await tracker.getViewerCount(arn1), 1, 'only the hls viewer is left to age out');
      assert.strictEqual(await tracker.getViewerCount(arn2), 0);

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
