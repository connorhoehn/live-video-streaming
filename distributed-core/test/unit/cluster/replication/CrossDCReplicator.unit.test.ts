/**
 * Phase C3 — CrossDCReplicator unit tests.
 *
 * Mocks `apply` and `cursorStore`. Uses `TestInMemoryChangeFeed` (a local
 * test helper standing in for B3's `InMemoryChangeFeed` until B3 ships).
 */

import { CrossDCReplicator } from '../../../../src/cluster/replication/CrossDCReplicator';
import { InMemoryCrossDCCursorStore } from '../../../../src/cluster/replication/CrossDCCursorStore';
import type {
  ClusterId,
  Mutation,
  MutationWithCursor,
} from '../../../../src/cluster/replication/types';
import { TestInMemoryChangeFeed } from './_testChangeFeed';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  pollMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick(pollMs);
  }
  throw new Error('waitFor: timed out');
}

function mkMutation(
  key: string,
  value: string,
  originClusterId?: ClusterId,
): Mutation<string, string> {
  return {
    type: 'put',
    key,
    value,
    previousValue: undefined,
    timestamp: 1,
    originClusterId,
  };
}

describe('CrossDCReplicator (unit)', () => {
  test('applies all source mutations on remote in order', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    const applied: Array<{ remote: ClusterId; key: string; value: string | undefined }> = [];

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (remote, m) => {
        applied.push({ remote, key: m.key, value: m.value });
      },
    });

    await replicator.start();

    for (let i = 0; i < 5; i++) {
      feed.publish(mkMutation(`k${i}`, `v${i}`));
    }

    await waitFor(() => applied.length === 5);
    await replicator.stop();

    expect(applied).toEqual([
      { remote: 'B', key: 'k0', value: 'v0' },
      { remote: 'B', key: 'k1', value: 'v1' },
      { remote: 'B', key: 'k2', value: 'v2' },
      { remote: 'B', key: 'k3', value: 'v3' },
      { remote: 'B', key: 'k4', value: 'v4' },
    ]);
  });

  test('saves cursor after each successful apply', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    const saveSpy = jest.spyOn(cursorStore, 'save');

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async () => undefined,
    });

    await replicator.start();
    for (let i = 0; i < 3; i++) feed.publish(mkMutation(`k${i}`, `v${i}`));
    await waitFor(() => saveSpy.mock.calls.length === 3);
    await replicator.stop();

    // Expect cursors `'0'`, `'1'`, `'2'` saved against partition `'p0'` and
    // remote cluster `'B'`.
    expect(saveSpy.mock.calls.map((c) => c[2])).toEqual(['0', '1', '2']);
    expect(saveSpy.mock.calls.every((c) => c[0] === 'p0' && c[1] === 'B')).toBe(true);
  });

  test('retries on apply failure; later mutations queue behind', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();

    const applied: string[] = [];
    let failuresLeft = 2; // fail twice on the 3rd mutation, then succeed

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => {
        if (m.key === 'k2' && failuresLeft > 0) {
          failuresLeft--;
          throw new Error('boom');
        }
        applied.push(m.key);
      },
      initialBackoffMs: 1,
      maxBackoffMs: 4,
    });

    await replicator.start();
    feed.publish(mkMutation('k0', 'v0'));
    feed.publish(mkMutation('k1', 'v1'));
    feed.publish(mkMutation('k2', 'v2'));
    feed.publish(mkMutation('k3', 'v3'));
    feed.publish(mkMutation('k4', 'v4'));

    await waitFor(() => applied.length === 5, 10_000);
    await replicator.stop();

    expect(applied).toEqual(['k0', 'k1', 'k2', 'k3', 'k4']);
    // k2 retried twice means apply was called 3 times for k2 + once each for the others.
    expect(failuresLeft).toBe(0);
  });

  test('skips mutations whose origin is the destination cluster (loop prevention)', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    const applied: string[] = [];

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => {
        applied.push(m.key);
      },
    });

    await replicator.start();
    // Mutation that already came FROM cluster B — replicator A→B must skip.
    feed.publish(mkMutation('loop', 'v', 'B'));
    feed.publish(mkMutation('ok', 'v', undefined));
    await waitFor(() => applied.length === 1);
    await replicator.stop();

    expect(applied).toEqual(['ok']);
    // The skipped mutation's cursor should still have been saved so we
    // don't re-evaluate it across restart.
    const saved = await cursorStore.load('p0', 'B');
    expect(saved).toBe('1');
  });

  test('stamps localClusterId on outbound mutations', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    const seen: Array<MutationWithCursor<string, string> | Mutation<string, string>> = [];

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => {
        seen.push(m);
      },
    });

    await replicator.start();
    feed.publish(mkMutation('k', 'v'));
    await waitFor(() => seen.length === 1);
    await replicator.stop();

    expect(seen[0].originClusterId).toBe('A');
  });

  test('preserves upstream origin when forwarding', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    const seen: Mutation<string, string>[] = [];

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'C',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => {
        seen.push(m);
      },
    });

    await replicator.start();
    // Mutation came in from cluster D. A is forwarding it to C — A must
    // preserve `originClusterId = 'D'` so a future C→D replicator can
    // detect the loop.
    feed.publish(mkMutation('k', 'v', 'D'));
    await waitFor(() => seen.length === 1);
    await replicator.stop();

    expect(seen[0].originClusterId).toBe('D');
  });

  test('stop() cancels iteration mid-stream', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    const applied: string[] = [];

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => {
        applied.push(m.key);
      },
    });

    await replicator.start();
    feed.publish(mkMutation('k0', 'v0'));
    await waitFor(() => applied.length === 1);
    await replicator.stop();

    // After stop, additional publishes must NOT be applied.
    feed.publish(mkMutation('k1', 'v1'));
    await tick(50);
    expect(applied).toEqual(['k0']);
  });

  test('restart picks up from saved cursor (no replay of already-applied)', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    const applied: string[] = [];

    const r1 = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => {
        applied.push(m.key);
      },
    });
    await r1.start();
    feed.publish(mkMutation('k0', 'v0'));
    feed.publish(mkMutation('k1', 'v1'));
    await waitFor(() => applied.length === 2);
    await r1.stop();
    expect(await cursorStore.load('p0', 'B')).toBe('1');

    // Publish more before the second replicator starts — these should be
    // applied; the original two should NOT be replayed.
    feed.publish(mkMutation('k2', 'v2'));
    feed.publish(mkMutation('k3', 'v3'));

    const r2 = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => {
        applied.push(m.key);
      },
    });
    await r2.start();
    await waitFor(() => applied.length === 4);
    await r2.stop();

    expect(applied).toEqual(['k0', 'k1', 'k2', 'k3']);
  });

  test('throws when localClusterId === remoteClusterId', () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    expect(() => {
      new CrossDCReplicator<string, string>({
        localClusterId: 'A',
        remoteClusterId: 'A',
        sourceFeeds: [feed],
        cursorStore: new InMemoryCrossDCCursorStore(),
        apply: async () => undefined,
      });
    }).toThrow(/must differ/);
  });

  test('lag() reports a sample per partition (best-effort numeric)', async () => {
    const f0 = new TestInMemoryChangeFeed<string, string>('p0');
    const f1 = new TestInMemoryChangeFeed<string, string>('p1');
    const cursorStore = new InMemoryCrossDCCursorStore();

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [f0, f1],
      cursorStore,
      apply: async () => undefined,
    });
    await replicator.start();

    const samples = await replicator.lag();
    await replicator.stop();

    expect(samples.map((s) => s.partitionId).sort()).toEqual(['p0', 'p1']);
    expect(samples.every((s) => typeof s.lag === 'number')).toBe(true);
    expect(samples.every((s) => typeof s.opaque === 'boolean')).toBe(true);
  });

  test('cannot restart a stopped replicator', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore: new InMemoryCrossDCCursorStore(),
      apply: async () => undefined,
    });
    await replicator.start();
    await replicator.stop();
    await expect(replicator.start()).rejects.toThrow(/cannot restart/);
  });

  test('stop() is idempotent and safe to call before start()', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore: new InMemoryCrossDCCursorStore(),
      apply: async () => undefined,
    });

    // Call stop before start — should be no-op
    await replicator.stop();
    await replicator.stop(); // Call again — should also be safe

    // Should not be able to start after stopping without starting
    await expect(replicator.start()).rejects.toThrow(/cannot restart/);
  });

  test('aborts pending sleeps when stop() is called during retry backoff', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    let applyCount = 0;

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async () => {
        applyCount++;
        throw new Error('boom');
      },
      initialBackoffMs: 5000, // Long backoff so stop() hits during sleep
      maxBackoffMs: 10000,
    });

    await replicator.start();
    feed.publish(mkMutation('k0', 'v0'));

    // Wait for first failure
    await waitFor(() => applyCount >= 1, 2000);

    // Stop during the backoff sleep — should abort quickly
    const stopStart = Date.now();
    await replicator.stop();
    const stopElapsed = Date.now() - stopStart;

    // Stop should complete in under 1 second, not wait for the 5s backoff
    expect(stopElapsed).toBeLessThan(1000);
    expect(applyCount).toBeGreaterThanOrEqual(1);
  });

  test('handles cursor save failures without blocking replication', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    const applied: string[] = [];

    // Make save fail on the second call
    let saveCount = 0;
    const originalSave = cursorStore.save.bind(cursorStore);
    cursorStore.save = jest.fn(async (partition, remote, cursor) => {
      saveCount++;
      if (saveCount === 2) {
        throw new Error('cursor save failed');
      }
      return originalSave(partition, remote, cursor);
    });

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => {
        applied.push(m.key);
      },
    });

    await replicator.start();
    feed.publish(mkMutation('k0', 'v0'));
    feed.publish(mkMutation('k1', 'v1'));
    feed.publish(mkMutation('k2', 'v2'));

    // All mutations should be applied despite cursor save failure
    await waitFor(() => applied.length === 3);
    await replicator.stop();

    expect(applied).toEqual(['k0', 'k1', 'k2']);
    // Cursor for k0 and k2 should be saved, k1 failed
    const saved = await cursorStore.load('p0', 'B');
    expect(saved).toBe('2'); // k2's cursor saved successfully
  });

  test('reports lag with opaque cursors when cursor is not numeric', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();

    // Pre-populate cursor store with a non-numeric cursor
    await cursorStore.save('p0', 'B', 'opaque-cursor-abc');

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async () => undefined,
    });

    await replicator.start();
    const samples = await replicator.lag();
    await replicator.stop();

    expect(samples).toHaveLength(1);
    expect(samples[0].partitionId).toBe('p0');
    expect(samples[0].lag).toBe(0);
    expect(samples[0].opaque).toBe(true);
  });

  test('reports lag with opaque cursors for negative numeric cursors', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();

    // Pre-populate cursor store with a negative cursor
    await cursorStore.save('p0', 'B', '-5');

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async () => undefined,
    });

    await replicator.start();
    const samples = await replicator.lag();
    await replicator.stop();

    expect(samples[0].lag).toBe(0);
    expect(samples[0].opaque).toBe(true);
  });

  test('emits metrics when metrics registry is provided', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();

    const counterInc = jest.fn();
    const histogramObserve = jest.fn();
    const gaugeSet = jest.fn();

    const mockMetrics = {
      counter: jest.fn(() => ({ inc: counterInc })),
      histogram: jest.fn(() => ({ observe: histogramObserve })),
      gauge: jest.fn(() => ({ set: gaugeSet })),
    };

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async () => undefined,
      metrics: mockMetrics as any,
    });

    await replicator.start();
    feed.publish(mkMutation('k0', 'v0'));
    await waitFor(() => counterInc.mock.calls.length > 0);
    await replicator.stop();

    // Should have created counters, histogram, and gauge
    expect(mockMetrics.counter).toHaveBeenCalledWith('crossdc.mutations.applied', expect.any(Object));
    expect(mockMetrics.counter).toHaveBeenCalledWith('crossdc.mutations.failed', expect.any(Object));
    expect(mockMetrics.counter).toHaveBeenCalledWith('crossdc.mutations.skipped', expect.any(Object));
    expect(mockMetrics.histogram).toHaveBeenCalledWith('crossdc.apply.duration', expect.any(Object));
    expect(mockMetrics.gauge).toHaveBeenCalledWith('crossdc.lag', expect.any(Object));

    // Should have incremented applied counter
    expect(counterInc).toHaveBeenCalled();
  });

  test('stops mid-retry when stop() is called during applyWithRetry', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const cursorStore = new InMemoryCrossDCCursorStore();
    let applyCount = 0;

    const replicator = new CrossDCReplicator<string, string>({
      localClusterId: 'A',
      remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async () => {
        applyCount++;
        // Wait a bit to let stop() be called
        await tick(10);
        throw new Error('fail');
      },
      initialBackoffMs: 10,
      maxBackoffMs: 50,
    });

    await replicator.start();
    feed.publish(mkMutation('k0', 'v0'));
    feed.publish(mkMutation('k1', 'v1'));

    // Wait for first attempt
    await waitFor(() => applyCount >= 1);

    // Stop during retry
    await replicator.stop();

    // Apply should have been attempted but stopped before completing all retries
    const finalCount = applyCount;
    await tick(100);

    // Should not continue applying after stop
    expect(applyCount).toBe(finalCount);
  });
});
