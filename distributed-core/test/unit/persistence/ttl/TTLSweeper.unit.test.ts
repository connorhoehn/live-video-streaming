/**
 * Unit tests for `TTLSweeper` (U1, library-expansion-2). Drives the test
 * plan in `docs/specs/library-expansion-2/phases/U1-ttl.md`:
 *
 *   - Start → tick fires onExpire(key) for each expired key, then store
 *     clearTTLs it
 *   - Async onExpire is awaited
 *   - Concurrent ticks: second tick during in-flight is no-op
 *   - batchSize caps work per tick
 *   - stop cancels and awaits in-flight
 *   - sweep() forces an immediate sweep
 *   - Metrics emitted: ttl.sweep.total, ttl.keys.expired, ttl.sweep.duration
 */

import { InMemoryTTLStore } from '../../../../src/persistence/ttl/InMemoryTTLStore';
import { TTLSweeper } from '../../../../src/persistence/ttl/TTLSweeper';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

/** Resolves on the next macrotask — gives setTimeout(0) a chance to fire. */
function flushTimers(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('TTLSweeper', () => {
  describe('construction', () => {
    it('throws on non-positive intervalMs', () => {
      const expirable = new InMemoryTTLStore<string>();
      expect(
        () =>
          new TTLSweeper({
            expirable,
            onExpire: () => {},
            intervalMs: 0,
          }),
      ).toThrow(RangeError);
      expect(
        () =>
          new TTLSweeper({
            expirable,
            onExpire: () => {},
            intervalMs: -1,
          }),
      ).toThrow(RangeError);
    });

    it('throws on non-positive batchSize', () => {
      const expirable = new InMemoryTTLStore<string>();
      expect(
        () =>
          new TTLSweeper({
            expirable,
            onExpire: () => {},
            intervalMs: 100,
            batchSize: 0,
          }),
      ).toThrow(RangeError);
    });
  });

  describe('sweep() — manual', () => {
    it('fires onExpire for each expired key and clearTTLs it', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      expirable.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });
      expirable.setTTL('b', { kind: 'absolute', expiresAtMs: 200 });
      expirable.setTTL('c', { kind: 'absolute', expiresAtMs: 5_000 });

      const evicted: string[] = [];
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: (key) => {
          evicted.push(key);
        },
        intervalMs: 10_000,
        now: () => 1_000,
      });

      const result = await sweeper.sweep();
      expect(evicted.sort()).toEqual(['a', 'b']);
      expect(result.keysExpired).toBe(2);
      expect(expirable.getTTL('a')).toBeNull();
      expect(expirable.getTTL('b')).toBeNull();
      expect(expirable.getTTL('c')).not.toBeNull();
    });

    it('awaits async onExpire callbacks', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      expirable.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });

      let cbStarted = false;
      let cbResolved = false;
      let cbResolve!: () => void;
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: async () => {
          cbStarted = true;
          await new Promise<void>((r) => {
            cbResolve = r;
          });
          cbResolved = true;
        },
        intervalMs: 10_000,
        now: () => 1_000,
      });
      const p = sweeper.sweep();
      // Yield until the callback is mid-flight.
      await flushTimers();
      expect(cbStarted).toBe(true);
      expect(cbResolved).toBe(false);

      // Race: is the sweep settled? It must NOT be.
      const stillPending = await Promise.race([
        p.then(() => 'settled'),
        flushTimers().then(() => 'pending'),
      ]);
      expect(stillPending).toBe('pending');

      cbResolve();
      const result = await p;
      expect(cbResolved).toBe(true);
      expect(result.keysExpired).toBe(1);
      expect(expirable.getTTL('a')).toBeNull();
    });

    it('does not clearTTL on async onExpire rejection; surfaces via onExpireError', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      expirable.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });
      expirable.setTTL('b', { kind: 'absolute', expiresAtMs: 200 });

      const errors: Array<{ err: unknown; key: string }> = [];
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: async (key) => {
          if (key === 'a') throw new Error('nope');
        },
        onExpireError: (err, key) => {
          errors.push({ err, key });
        },
        intervalMs: 10_000,
        now: () => 1_000,
      });

      const result = await sweeper.sweep();
      // 'a' failed; 'b' succeeded. keysExpired counts only successes.
      expect(result.keysExpired).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0].key).toBe('a');
      // 'a' retains its TTL; 'b' was cleared.
      expect(expirable.getTTL('a')).not.toBeNull();
      expect(expirable.getTTL('b')).toBeNull();
    });

    it('caps work per sweep at batchSize; remaining keys handled on next sweep', async () => {
      const expirable = new InMemoryTTLStore<number>({ now: () => 1_000 });
      for (let i = 0; i < 10; i++) {
        expirable.setTTL(i, { kind: 'absolute', expiresAtMs: i + 1 });
      }
      const evicted: number[] = [];
      const sweeper = new TTLSweeper<number>({
        expirable,
        onExpire: (key) => {
          evicted.push(key);
        },
        intervalMs: 10_000,
        batchSize: 3,
        now: () => 1_000,
      });

      const r1 = await sweeper.sweep();
      expect(r1.keysExpired).toBe(3);
      expect(evicted).toEqual([0, 1, 2]); // sorted by expiry

      const r2 = await sweeper.sweep();
      expect(r2.keysExpired).toBe(3);
      expect(evicted).toEqual([0, 1, 2, 3, 4, 5]);

      const r3 = await sweeper.sweep();
      expect(r3.keysExpired).toBe(3);
      const r4 = await sweeper.sweep();
      expect(r4.keysExpired).toBe(1);
      expect(evicted).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });

    it('returns durationMs', async () => {
      const expirable = new InMemoryTTLStore<string>();
      const ticks = [0, 5];
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: () => {},
        intervalMs: 10_000,
        now: () => ticks.shift() ?? 5,
      });
      const result = await sweeper.sweep();
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('concurrent sweep() calls share the same in-flight result', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      expirable.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });

      let inFlight = 0;
      let peakInFlight = 0;
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: async () => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await flushTimers();
          inFlight -= 1;
        },
        intervalMs: 10_000,
        now: () => 1_000,
      });

      const [r1, r2, r3] = await Promise.all([
        sweeper.sweep(),
        sweeper.sweep(),
        sweeper.sweep(),
      ]);
      // All three return the SAME result instance (same in-flight sweep).
      expect(r1).toBe(r2);
      expect(r2).toBe(r3);
      expect(peakInFlight).toBe(1); // never overlapped
    });
  });

  describe('start / stop — timer-driven', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('start fires sweeps on the cadence', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      expirable.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });

      const evicted: string[] = [];
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: (key) => {
          evicted.push(key);
        },
        intervalMs: 5,
        now: () => 1_000,
      });

      await sweeper.start();
      // Wait a few intervals.
      await jest.advanceTimersByTimeAsync(40);
      await sweeper.stop();

      expect(evicted).toEqual(['a']);
      expect(expirable.getTTL('a')).toBeNull();
    });

    it('stop cancels future ticks and awaits the in-flight sweep', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      expirable.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });

      let cbResolve!: () => void;
      let cbStarted = false;
      let cbCompleted = false;
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: async () => {
          cbStarted = true;
          await new Promise<void>((r) => {
            cbResolve = r;
          });
          cbCompleted = true;
        },
        intervalMs: 5,
        now: () => 1_000,
      });

      await sweeper.start();
      // Wait for the first tick to begin a sweep.
      await jest.advanceTimersByTimeAsync(5);
      // Need to process microtasks to let the sweep callback start
      await Promise.resolve();

      // Initiate stop; do NOT await yet.
      const stopP = sweeper.stop();
      // Stop must wait for the in-flight callback to finish.
      let stopSettled = false;
      stopP.then(() => {
        stopSettled = true;
      });
      await Promise.resolve();
      expect(stopSettled).toBe(false);
      expect(cbCompleted).toBe(false);

      // Release.
      cbResolve();
      await stopP;
      expect(cbCompleted).toBe(true);

      // After stop, no further sweeps fire. Add a fresh expired key and
      // verify it stays around.
      expirable.setTTL('b', { kind: 'absolute', expiresAtMs: 100 });
      await jest.advanceTimersByTimeAsync(30);
      expect(expirable.getTTL('b')).not.toBeNull();
    });

    it('start is idempotent', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: () => {},
        intervalMs: 10,
        now: () => 1_000,
      });
      await sweeper.start();
      await sweeper.start();
      await sweeper.stop();
      // No assertions — must not throw / double-schedule.
    });

    it('stop is idempotent', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: () => {},
        intervalMs: 10,
        now: () => 1_000,
      });
      await sweeper.start();
      await sweeper.stop();
      await sweeper.stop();
    });

    it('a tick that fires while a sweep is in flight is a no-op', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      expirable.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });

      let sweepStarts = 0;
      let cbResolve!: () => void;
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: async () => {
          sweepStarts += 1;
          // Hold the sweep open longer than several intervals.
          await new Promise<void>((r) => {
            cbResolve = r;
          });
        },
        intervalMs: 5,
        now: () => 1_000,
      });

      await sweeper.start();
      // Wait long enough for several intervals to elapse.
      await jest.advanceTimersByTimeAsync(40);
      // Only ONE sweep should have started — subsequent ticks while
      // in-flight are no-ops.
      expect(sweepStarts).toBe(1);

      cbResolve();
      await sweeper.stop();
    });
  });

  describe('metrics', () => {
    it('emits ttl.sweep.total, ttl.keys.expired, ttl.sweep.duration', async () => {
      const expirable = new InMemoryTTLStore<string>({ now: () => 1_000 });
      expirable.setTTL('a', { kind: 'absolute', expiresAtMs: 50 });
      expirable.setTTL('b', { kind: 'absolute', expiresAtMs: 50 });

      const metrics = new MetricsRegistry('test-node');
      const sweeper = new TTLSweeper<string>({
        expirable,
        onExpire: () => {},
        intervalMs: 10_000,
        metrics,
        now: () => 1_000,
      });

      await sweeper.sweep();

      const snap = metrics.getSnapshot();
      const byName = new Map(snap.metrics.map((m) => [m.name, m]));

      const sweepTotal = byName.get('ttl.sweep.total');
      expect(sweepTotal).toBeDefined();
      expect(sweepTotal?.type).toBe('counter');
      expect(sweepTotal?.value).toBe(1);

      const keysExpired = byName.get('ttl.keys.expired');
      expect(keysExpired).toBeDefined();
      expect(keysExpired?.type).toBe('counter');
      expect(keysExpired?.value).toBe(2);

      const duration = byName.get('ttl.sweep.duration');
      expect(duration).toBeDefined();
      expect(duration?.type).toBe('histogram');
      expect(typeof duration?.value === 'object' && duration?.value !== null).toBe(true);
    });
  });
});
