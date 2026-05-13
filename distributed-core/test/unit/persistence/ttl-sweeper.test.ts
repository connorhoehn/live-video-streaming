import { SimpleTTLSweeper, TTLStore } from '../../../src/persistence/ttl/SimpleTTLSweeper';

/**
 * A minimal in-memory TTLStore implementation for testing.
 */
class TestTTLStore<K> implements TTLStore<K> {
  private entries: Map<K, number> = new Map();
  private removed: K[] = [];

  getExpiredKeys(nowMs: number, limit: number): K[] {
    const result: K[] = [];
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= nowMs) {
        result.push(key);
        if (result.length >= limit) break;
      }
    }
    return result;
  }

  track(key: K, expiresAtMs: number): void {
    this.entries.set(key, expiresAtMs);
  }

  untrack(key: K): void {
    this.entries.delete(key);
  }

  remove(key: K): void {
    this.removed.push(key);
  }

  getRemoved(): K[] {
    return this.removed;
  }

  trackedCount(): number {
    return this.entries.size;
  }
}

describe('SimpleTTLSweeper', () => {
  describe('construction', () => {
    it('throws on non-positive intervalMs', () => {
      const store = new TestTTLStore<string>();
      expect(
        () => new SimpleTTLSweeper(store, () => {}, { intervalMs: 0 }),
      ).toThrow(RangeError);
      expect(
        () => new SimpleTTLSweeper(store, () => {}, { intervalMs: -1 }),
      ).toThrow(RangeError);
    });

    it('throws on non-positive batchSize', () => {
      const store = new TestTTLStore<string>();
      expect(
        () => new SimpleTTLSweeper(store, () => {}, { intervalMs: 100, batchSize: 0 }),
      ).toThrow(RangeError);
    });
  });

  describe('sweep()', () => {
    it('expires keys that have passed their TTL', () => {
      const store = new TestTTLStore<string>();
      const expired: string[] = [];
      const sweeper = new SimpleTTLSweeper(store, (key) => expired.push(key), {
        intervalMs: 1000,
      });

      // Track keys with expiry in the past
      store.track('a', Date.now() - 1000);
      store.track('b', Date.now() - 500);
      store.track('c', Date.now() + 10000); // future, should not expire

      const count = sweeper.sweep();
      expect(count).toBe(2);
      expect(expired.sort()).toEqual(['a', 'b']);
      expect(store.getRemoved().sort()).toEqual(['a', 'b']);
    });

    it('untracks expired keys from the store', () => {
      const store = new TestTTLStore<string>();
      const sweeper = new SimpleTTLSweeper(store, () => {}, { intervalMs: 1000 });

      store.track('x', Date.now() - 100);
      expect(store.trackedCount()).toBe(1);

      sweeper.sweep();
      expect(store.trackedCount()).toBe(0);
    });

    it('returns 0 when no keys are expired', () => {
      const store = new TestTTLStore<string>();
      const sweeper = new SimpleTTLSweeper(store, () => {}, { intervalMs: 1000 });

      store.track('future', Date.now() + 99999);
      expect(sweeper.sweep()).toBe(0);
    });

    it('respects batchSize limit', () => {
      const store = new TestTTLStore<string>();
      const expired: string[] = [];
      const sweeper = new SimpleTTLSweeper(store, (key) => expired.push(key), {
        intervalMs: 1000,
        batchSize: 2,
      });

      store.track('a', Date.now() - 300);
      store.track('b', Date.now() - 200);
      store.track('c', Date.now() - 100);

      const count = sweeper.sweep();
      expect(count).toBe(2);
      expect(expired).toHaveLength(2);
    });

    it('calls onExpire for each expired key', () => {
      const store = new TestTTLStore<string>();
      const expired: string[] = [];
      const sweeper = new SimpleTTLSweeper(store, (key) => expired.push(key), {
        intervalMs: 1000,
      });

      store.track('k1', Date.now() - 50);
      sweeper.sweep();
      expect(expired).toEqual(['k1']);
    });
  });

  describe('start / stop', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('start sets isRunning to true', () => {
      const store = new TestTTLStore<string>();
      const sweeper = new SimpleTTLSweeper(store, () => {}, { intervalMs: 100 });
      expect(sweeper.isRunning).toBe(false);
      sweeper.start();
      expect(sweeper.isRunning).toBe(true);
      sweeper.stop();
    });

    it('stop sets isRunning to false', () => {
      const store = new TestTTLStore<string>();
      const sweeper = new SimpleTTLSweeper(store, () => {}, { intervalMs: 100 });
      sweeper.start();
      sweeper.stop();
      expect(sweeper.isRunning).toBe(false);
    });

    it('start is idempotent', () => {
      const store = new TestTTLStore<string>();
      const sweeper = new SimpleTTLSweeper(store, () => {}, { intervalMs: 100 });
      sweeper.start();
      sweeper.start(); // second call should not throw or double-schedule
      sweeper.stop();
    });

    it('stop is idempotent', () => {
      const store = new TestTTLStore<string>();
      const sweeper = new SimpleTTLSweeper(store, () => {}, { intervalMs: 100 });
      sweeper.stop(); // stop before start should not throw
      sweeper.start();
      sweeper.stop();
      sweeper.stop(); // double stop should not throw
    });

    it('fires sweeps on the interval', () => {
      const store = new TestTTLStore<string>();
      const expired: string[] = [];
      const sweeper = new SimpleTTLSweeper(store, (key) => expired.push(key), {
        intervalMs: 50,
      });

      store.track('a', 0); // already expired (epoch)

      sweeper.start();
      jest.advanceTimersByTime(50);
      expect(expired).toEqual(['a']);

      // No more to expire
      store.track('b', 0);
      jest.advanceTimersByTime(50);
      expect(expired).toEqual(['a', 'b']);

      sweeper.stop();
    });
  });

  describe('track / untrack convenience', () => {
    it('track delegates to store', () => {
      const store = new TestTTLStore<string>();
      const sweeper = new SimpleTTLSweeper(store, () => {}, { intervalMs: 1000 });
      sweeper.track('key1', Date.now() + 5000);
      expect(store.trackedCount()).toBe(1);
    });

    it('untrack delegates to store', () => {
      const store = new TestTTLStore<string>();
      const sweeper = new SimpleTTLSweeper(store, () => {}, { intervalMs: 1000 });
      sweeper.track('key1', Date.now() + 5000);
      sweeper.untrack('key1');
      expect(store.trackedCount()).toBe(0);
    });
  });
});
