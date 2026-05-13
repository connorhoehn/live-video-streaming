/**
 * Coverage-gap tests for CrossDCReplicator (src/cluster/replication/CrossDCReplicator.ts).
 * The existing tests cover the main replication loop, retry, loop-prevention,
 * origin stamping, and cursor save. This file covers:
 *
 *   - stop() before start(): idle → stopped state transition (lines 253-254)
 *   - bindMetrics(): full metric binding with a real MetricsRegistry (lines 291-304)
 *   - runLoop: stream-level iterator error (lines 320-321)
 *   - applyWithRetry returns false mid-retry (lines 354, 382) via stop() during sleep
 *   - advanceCursor: cursorStore.save() throws (lines 398-408)
 *   - computeLag: opaque (non-numeric) cursor (lines 426-433)
 */

import { CrossDCReplicator } from '../../../../src/cluster/replication/CrossDCReplicator';
import { InMemoryCrossDCCursorStore } from '../../../../src/cluster/replication/CrossDCCursorStore';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';
import type {
  ChangeFeed,
  Mutation,
  MutationWithCursor,
  PartitionId,
} from '../../../../src/cluster/replication/types';
import { TestInMemoryChangeFeed } from './_testChangeFeed';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(
  pred: () => boolean,
  timeoutMs = 3_000,
  pollMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await tick(pollMs);
  }
  throw new Error('waitFor timed out');
}

function mkMutation(key: string, value = 'v'): Mutation<string, string> {
  return {
    type: 'put', key, value,
    previousValue: undefined, timestamp: 1,
  };
}

// ---------------------------------------------------------------------------
// stop() before start() (lines 253-254)
// ---------------------------------------------------------------------------

describe('CrossDCReplicator — stop() before start()', () => {
  it('transitions idle → stopped without error', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const r = new CrossDCReplicator<string, string>({
      localClusterId: 'A', remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore: new InMemoryCrossDCCursorStore(),
      apply: async () => undefined,
    });
    // state is 'idle', not 'started' → hits the early-return branch
    await expect(r.stop()).resolves.toBeUndefined();
    // After that stop(), attempting start() throws "cannot restart"
    await expect(r.start()).rejects.toThrow(/cannot restart/);
  });
});

// ---------------------------------------------------------------------------
// bindMetrics() (lines 291-304) — start() with metrics option
// ---------------------------------------------------------------------------

describe('CrossDCReplicator — bindMetrics() with real MetricsRegistry', () => {
  it('registers all expected metrics on start()', async () => {
    const metrics = new MetricsRegistry('test-node');
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const r = new CrossDCReplicator<string, string>({
      localClusterId: 'A', remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore: new InMemoryCrossDCCursorStore(),
      apply: async () => undefined,
      metrics,
    });

    await r.start();
    await r.stop();

    const snapshot = metrics.getSnapshot();
    const names = snapshot.metrics.map((m) => m.name);
    expect(names).toContain('crossdc.mutations.applied');
    expect(names).toContain('crossdc.mutations.failed');
    expect(names).toContain('crossdc.mutations.skipped');
    expect(names).toContain('crossdc.apply.duration');
    expect(names).toContain('crossdc.lag');
  });
});

// ---------------------------------------------------------------------------
// Stream-level iterator error (lines 320-321)
// ---------------------------------------------------------------------------

/** A ChangeFeed whose iterator's next() always rejects. */
class ErrorFeed implements ChangeFeed<string, string> {
  readonly partitionId: PartitionId = 'err-p';
  publish(_mutation: Mutation<string, string>): void { /* unused */ }
  subscribe(_cursor: string | null): AsyncIterable<MutationWithCursor<string, string>> {
    return {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<MutationWithCursor<string, string>>> {
            return Promise.reject(new Error('stream broken'));
          },
        };
      },
    };
  }
}

describe('CrossDCReplicator — stream-level iterator error', () => {
  it('increments mFailed and exits the loop without crashing', async () => {
    const metrics = new MetricsRegistry('test-node');
    const r = new CrossDCReplicator<string, string>({
      localClusterId: 'A', remoteClusterId: 'B',
      sourceFeeds: [new ErrorFeed()],
      cursorStore: new InMemoryCrossDCCursorStore(),
      apply: async () => undefined,
      metrics,
    });

    await r.start();
    // Give the run-loop a moment to hit the error and exit
    await tick(20);
    await r.stop();

    const snap = metrics.getSnapshot();
    const failed = snap.metrics.find((m) => m.name === 'crossdc.mutations.failed');
    expect(failed?.value).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// stop() during retry (lines 354 + 382)
// Lines 354: runLoop's `if (!applied) return;`
// Lines 382: applyWithRetry's `return false;` when while condition fails
// ---------------------------------------------------------------------------

describe('CrossDCReplicator — stop() mid-retry (lines 354, 382)', () => {
  it('exits cleanly when stopped while sleeping between retries', async () => {
    let applyCalls = 0;
    let sleepStarted = false;
    let resolveSleep!: () => void;
    const sleepGate = new Promise<void>((resolve) => { resolveSleep = resolve; });
    let sleepTimerId: ReturnType<typeof setTimeout> | undefined;

    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const r = new CrossDCReplicator<string, string>({
      localClusterId: 'A', remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore: new InMemoryCrossDCCursorStore(),
      apply: async () => {
        applyCalls++;
        throw new Error('always fail');
      },
      // Custom sleep that signals when it starts, then waits a long time.
      // We track the timer ID so we can clear it after stop() to avoid Jest
      // "open handles" warnings.
      sleep: (_ms: number) => new Promise<void>((resolve) => {
        if (!sleepStarted) {
          sleepStarted = true;
          resolveSleep();
        }
        sleepTimerId = setTimeout(resolve, 10_000);
      }),
      initialBackoffMs: 10_000,
    });

    await r.start();
    feed.publish(mkMutation('k'));

    // Wait until apply has been called and sleep has started
    await sleepGate;
    expect(applyCalls).toBeGreaterThanOrEqual(1);

    // Stop while the sleep is running — aborts the signal, causes
    // applyWithRetry to return false (line 382) → runLoop hits line 354.
    await r.stop();
    clearTimeout(sleepTimerId); // prevent open-handle warning

    // Replicator stopped cleanly; no unhandled rejection
    expect(applyCalls).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// advanceCursor: cursorStore.save() throws (lines 398-408)
// ---------------------------------------------------------------------------

describe('CrossDCReplicator — advanceCursor save failure', () => {
  it('increments mFailed when cursor save throws, then continues', async () => {
    const metrics = new MetricsRegistry('test-node');
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    let saveCount = 0;
    const cursorStore = new InMemoryCrossDCCursorStore();
    jest.spyOn(cursorStore, 'save').mockImplementation(async (...args) => {
      saveCount++;
      if (saveCount === 1) throw new Error('storage error');
      return (InMemoryCrossDCCursorStore.prototype.save as any).call(cursorStore, ...args);
    });

    const applied: string[] = [];
    const r = new CrossDCReplicator<string, string>({
      localClusterId: 'A', remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore,
      apply: async (_remote, m) => { applied.push(m.key); },
      metrics,
    });

    await r.start();
    feed.publish(mkMutation('k0'));
    feed.publish(mkMutation('k1'));
    await waitFor(() => applied.length >= 2);
    await r.stop();

    const snap = metrics.getSnapshot();
    const failed = snap.metrics.find((m) => m.name === 'crossdc.mutations.failed');
    // The first save failure should have been counted
    expect(failed?.value).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// computeLag: opaque (non-numeric) cursor (lines 426-433)
// ---------------------------------------------------------------------------

describe('CrossDCReplicator — computeLag opaque path', () => {
  it('returns opaque=true for a non-numeric lastSavedCursor', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const r = new CrossDCReplicator<string, string>({
      localClusterId: 'A', remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore: new InMemoryCrossDCCursorStore(),
      apply: async () => undefined,
    });

    await r.start();
    // Directly set a non-numeric cursor on the runner to trigger the opaque path
    (r as any).runners[0].lastSavedCursor = 'not-a-number';

    const samples = await r.lag();
    await r.stop();

    expect(samples[0]!.opaque).toBe(true);
    expect(samples[0]!.lag).toBe(0);
  });

  it('returns opaque=false and lag=0 when lastSavedCursor is null', async () => {
    const feed = new TestInMemoryChangeFeed<string, string>('p0');
    const r = new CrossDCReplicator<string, string>({
      localClusterId: 'A', remoteClusterId: 'B',
      sourceFeeds: [feed],
      cursorStore: new InMemoryCrossDCCursorStore(),
      apply: async () => undefined,
    });

    await r.start();
    // lastSavedCursor starts as null (before any mutation is applied)
    const samples = await r.lag();
    await r.stop();

    expect(samples[0]!.opaque).toBe(false);
    expect(samples[0]!.lag).toBe(0);
  });
});
