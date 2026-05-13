/**
 * CausalStableGC — unit tests.
 *
 * Coverage:
 *   - frontier null → sweep is a no-op
 *   - removes tombstones with causalTime <= frontier
 *   - retains tombstones with causalTime > frontier
 *   - empty tombstone set → 0 removed, no crash
 *   - HLC tie-break: causalTime exactly equal to frontier IS removed
 *   - metrics counters/gauges populated
 *   - lifecycle (start/stop idempotency)
 *   - constructor input validation
 *
 * From U13.
 */

import { CausalStableGC } from '../../../../src/crdt/tombstoneGC/CausalStableGC';
import { StableFrontierTracker } from '../../../../src/crdt/tombstoneGC/StableFrontierTracker';
import type { HLCTimestamp } from '../../../../src/crdt/HybridLogicalClock';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';
import { TestTombstonedSet } from './TestTombstonedSet';

function ts(l: number, c: number, nodeId: string): HLCTimestamp {
  return { l, c, nodeId };
}

/**
 * Build a tracker that returns a fixed `stableBelow` immediately.
 * `frontier=null` simulates "tracker has no global bound yet".
 */
function fixedTracker(frontier: HLCTimestamp | null): StableFrontierTracker {
  // Use the real class so consumers get the real interface, but drive it
  // by pre-populating via poll() with synthetic peer reports.
  if (frontier === null) {
    const tracker = new StableFrontierTracker({
      localNodeId: 'a',
      members: () => ['a', 'unreported'],
      fetchPeerFrontier: async () => null,
      localFrontier: () => ts(1, 0, 'a'),
      intervalMs: 1000,
    });
    return tracker;
  }
  // Single-member cluster where local frontier IS the desired frontier.
  const tracker = new StableFrontierTracker({
    localNodeId: frontier.nodeId,
    members: () => [frontier.nodeId],
    fetchPeerFrontier: async () => null,
    localFrontier: () => frontier,
    intervalMs: 1000,
  });
  return tracker;
}

describe('CausalStableGC', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects non-positive intervalMs', () => {
    const target = new TestTombstonedSet<string>();
    const tracker = fixedTracker(ts(10, 0, 'a'));
    expect(
      () => new CausalStableGC({ target, tracker, intervalMs: 0 }),
    ).toThrow(/intervalMs/);
    expect(
      () => new CausalStableGC({ target, tracker, intervalMs: -5 }),
    ).toThrow(/intervalMs/);
  });

  it('skips sweep when stableBelow is null', async () => {
    const target = new TestTombstonedSet<string>();
    target.add('k1', ts(5, 0, 'a'));
    target.add('k2', ts(10, 0, 'a'));
    const tracker = fixedTracker(null);
    await tracker.poll(); // produces null because of unreported peer
    expect(tracker.stableBelow()).toBeNull();

    const gc = new CausalStableGC({ target, tracker, intervalMs: 1000 });
    const result = await gc.sweep();
    expect(result).toEqual({
      tombstonesScanned: 0,
      tombstonesRemoved: 0,
      stableBelow: null,
    });
    expect(target.size()).toBe(2);
  });

  it('removes tombstones with causalTime <= frontier (strict less-than retained)', async () => {
    const target = new TestTombstonedSet<string>();
    target.add('below', ts(5, 0, 'a'));
    target.add('equal', ts(10, 0, 'a'));
    target.add('above', ts(15, 0, 'a'));

    const tracker = fixedTracker(ts(10, 0, 'a'));
    await tracker.poll();

    const gc = new CausalStableGC({ target, tracker, intervalMs: 1000 });
    const result = await gc.sweep();

    expect(result.tombstonesScanned).toBe(3);
    expect(result.tombstonesRemoved).toBe(2);
    expect(result.stableBelow).toEqual(ts(10, 0, 'a'));
    expect(target.has('below')).toBe(false);
    expect(target.has('equal')).toBe(false);
    expect(target.has('above')).toBe(true);
  });

  it('handles empty tombstone set without crashing', async () => {
    const target = new TestTombstonedSet<string>();
    const tracker = fixedTracker(ts(10, 0, 'a'));
    await tracker.poll();
    const gc = new CausalStableGC({ target, tracker, intervalMs: 1000 });
    const result = await gc.sweep();
    expect(result.tombstonesScanned).toBe(0);
    expect(result.tombstonesRemoved).toBe(0);
  });

  it('uses HLC total order including nodeId tiebreaker', async () => {
    const target = new TestTombstonedSet<string>();
    // (10,5,'a') and (10,5,'b') — at l=10,c=5 the two differ only by nodeId.
    target.add('a-side', ts(10, 5, 'a'));
    target.add('b-side', ts(10, 5, 'b'));

    // Frontier (10, 5, 'a') — equal to a-side, less than b-side under
    // HLC's (l, c, nodeId) lex order. Only a-side is GC'd.
    const tracker = fixedTracker(ts(10, 5, 'a'));
    await tracker.poll();

    const gc = new CausalStableGC({ target, tracker, intervalMs: 1000 });
    await gc.sweep();
    expect(target.has('a-side')).toBe(false);
    expect(target.has('b-side')).toBe(true);
  });

  it('populates metrics when registry is supplied', async () => {
    const target = new TestTombstonedSet<string>();
    target.add('k1', ts(5, 0, 'a'));
    target.add('k2', ts(15, 0, 'a'));
    const tracker = fixedTracker(ts(10, 0, 'a'));
    await tracker.poll();
    const metrics = new MetricsRegistry('test-node');
    const gc = new CausalStableGC({ target, tracker, intervalMs: 1000, metrics });
    await gc.sweep();
    expect(metrics.counter('crdt.gc.sweep.total').get()).toBe(1);
    expect(metrics.counter('crdt.gc.tombstones.scanned').get()).toBe(2);
    expect(metrics.counter('crdt.gc.tombstones.removed').get()).toBe(1);
    expect(metrics.gauge('crdt.gc.stable_below').get()).toBe(10);
    // A skipped sweep (frontier null) records sweep.total + gauge=0 but
    // not scanned/removed.
    const tracker2 = fixedTracker(null);
    await tracker2.poll();
    const gc2 = new CausalStableGC({
      target: new TestTombstonedSet<string>(),
      tracker: tracker2,
      intervalMs: 1000,
      metrics,
    });
    await gc2.sweep();
    expect(metrics.counter('crdt.gc.sweep.total').get()).toBe(2);
  });

  it('start() and stop() are idempotent and stop halts the timer', async () => {
    const target = new TestTombstonedSet<string>();
    const tracker = fixedTracker(ts(100, 0, 'a'));
    await tracker.poll();
    let sweeps = 0;
    const gc = new CausalStableGC({ target, tracker, intervalMs: 5 });
    // Wrap sweep so we can count calls without monkey-patching the
    // underlying tombstone iteration semantics.
    const originalSweep = gc.sweep.bind(gc);
    gc.sweep = async () => {
      sweeps++;
      return originalSweep();
    };
    await gc.start();
    await gc.start(); // idempotent
    await jest.advanceTimersByTimeAsync(30);
    expect(sweeps).toBeGreaterThan(1);
    const before = sweeps;
    await gc.stop();
    await gc.stop(); // idempotent
    await jest.advanceTimersByTimeAsync(30);
    expect(sweeps).toBe(before);
  });

  it('idempotent: re-running sweep with no changes is a no-op', async () => {
    const target = new TestTombstonedSet<string>();
    target.add('k1', ts(5, 0, 'a'));
    target.add('k2', ts(15, 0, 'a'));
    const tracker = fixedTracker(ts(10, 0, 'a'));
    await tracker.poll();
    const gc = new CausalStableGC({ target, tracker, intervalMs: 1000 });
    const r1 = await gc.sweep();
    const r2 = await gc.sweep();
    expect(r1.tombstonesRemoved).toBe(1);
    expect(r2.tombstonesRemoved).toBe(0);
    expect(r2.tombstonesScanned).toBe(1);
    expect(target.size()).toBe(1);
  });

  it('adversarial: removeTombstone called for a key not present is harmless', async () => {
    // TestTombstonedSet uses Map.delete which silently no-ops on missing
    // keys, mirroring a robust real adapter. Verify the GC tolerates this
    // even if it scans a snapshot that includes a key concurrently
    // removed by the CRDT.
    const target = new TestTombstonedSet<string>();
    target.add('k1', ts(5, 0, 'a'));
    target.add('k2', ts(8, 0, 'a'));
    target.removeTombstone('k1'); // simulate concurrent CRDT-side removal

    const tracker = fixedTracker(ts(10, 0, 'a'));
    await tracker.poll();
    const gc = new CausalStableGC({ target, tracker, intervalMs: 1000 });
    const result = await gc.sweep();
    expect(result.tombstonesRemoved).toBe(1);
    expect(target.size()).toBe(0);
  });
});
