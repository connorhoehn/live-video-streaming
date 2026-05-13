/**
 * Unit tests for `PartitionMergeManager`.
 *
 * Exercises:
 *   1. Merges adjacent under-threshold partitions after sustained period
 *   2. Does NOT merge non-adjacent partitions
 *   3. Respects cooldown
 *   4. Respects minimum partition count
 *   5. Does NOT merge if only one partition is below threshold
 *   6. start/stop lifecycle
 *   7. Events emitted correctly
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { makePartition } from '../../../../src/cluster/partition/Partition';
import { InMemoryPartitionMap } from '../../../../src/cluster/partition/PartitionMap';
import { PartitionMergeManager } from '../../../../src/cluster/partition/PartitionMergeManager';
import type { Partition } from '../../../../src/cluster/partition/Partition';
import type {
  PartitionId,
  PartitionMetrics,
} from '../../../../src/cluster/partition/types';
import type { MergeResult } from '../../../../src/cluster/partition/PartitionMergeManager';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const numCompare = (a: number, b: number): number => a - b;

function numPartition(
  id: string,
  lo: number | null,
  hi: number | null,
  opts?: { owner?: string; replicas?: string[] },
): Partition<number> {
  return makePartition<number>({
    id,
    keyRange: { lo, hi },
    owner: opts?.owner ?? 'node-1',
    replicas: opts?.replicas ?? ['node-2'],
    replicationPolicy: { kind: 'single' },
    version: 0,
  });
}

function createMap(partitions: Partition<number>[]) {
  return new InMemoryPartitionMap<number>({
    compare: numCompare,
    partitions,
  });
}

function lowMetrics(partitionId: PartitionId): PartitionMetrics {
  return { partitionId, sizeBytes: 100, readThroughput: 5, writeThroughput: 5 };
}

function highMetrics(partitionId: PartitionId): PartitionMetrics {
  return { partitionId, sizeBytes: 1_000_000_000, readThroughput: 1000, writeThroughput: 1000 };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PartitionMergeManager', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('merges adjacent under-threshold partitions after sustained period', () => {
    it('merges two adjacent partitions via detection loop', async () => {
      vi.useFakeTimers();
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionSizeBytes: 1000,
        minPartitionThroughput: 100,
        sustainedBelowThresholdMs: 1000, // 1 second for test
        cooldownMs: 0,
        minPartitionCount: 2,
        checkIntervalMs: 100,
      });

      const completedEvents: MergeResult<number>[] = [];
      manager.on('partition:merge-completed', (e: MergeResult<number>) => completedEvents.push(e));

      manager.start();

      // First tick — records belowSince timestamps but no merge yet (not sustained)
      vi.advanceTimersByTime(100);
      await Promise.resolve();
      await Promise.resolve();
      expect(completedEvents).toHaveLength(0);

      // Advance past sustained period
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();

      manager.stop();

      expect(completedEvents).toHaveLength(1);
      expect(completedEvents[0]!.leftId).toBe('p1');
      expect(completedEvents[0]!.rightId).toBe('p2');
      expect(completedEvents[0]!.merged.keyRange).toEqual({ lo: 0, hi: 100 });
      expect(completedEvents[0]!.merged.id).toBe('p1+p2');

      // Map updated
      expect(map.byId('p1')).toBeNull();
      expect(map.byId('p2')).toBeNull();
      expect(map.byId('p1+p2')).not.toBeNull();
      expect(map.byId('p3')).not.toBeNull();
    });

    it('manual merge of two adjacent partitions', async () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      const result = await manager.merge('p1', 'p2');

      expect(result.leftId).toBe('p1');
      expect(result.rightId).toBe('p2');
      expect(result.merged.keyRange).toEqual({ lo: 0, hi: 100 });
      expect(result.merged.id).toBe('p1+p2');
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('produces union of replica sets', async () => {
      const p1 = numPartition('p1', 0, 50, { replicas: ['node-2', 'node-3'] });
      const p2 = numPartition('p2', 50, 100, { replicas: ['node-3', 'node-4'] });
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      const result = await manager.merge('p1', 'p2');
      const replicas = [...result.merged.replicas].sort();
      expect(replicas).toEqual(['node-2', 'node-3', 'node-4']);
    });
  });

  describe('does NOT merge non-adjacent partitions', () => {
    it('rejects merge of non-adjacent partitions', async () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      await expect(manager.merge('p1', 'p3')).rejects.toThrow('not adjacent');
    });

    it('detection loop does not merge non-adjacent partitions', async () => {
      vi.useFakeTimers();
      // Create partitions with a gap (p1.hi !== p3.lo in partition ordering)
      // Actually in a partition map they'd be ordered, but we make them non-adjacent
      // by having different boundary values
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 60, 100); // gap between 50 and 60
      const map = createMap([p1, p2]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionSizeBytes: 1000,
        minPartitionThroughput: 100,
        sustainedBelowThresholdMs: 0,
        cooldownMs: 0,
        minPartitionCount: 1, // allow merging down to 1
        checkIntervalMs: 50,
      });

      const completedEvents: MergeResult<number>[] = [];
      manager.on('partition:merge-completed', (e: MergeResult<number>) => completedEvents.push(e));

      manager.start();
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      await Promise.resolve();
      manager.stop();

      // No merge should have occurred — partitions are not adjacent
      expect(completedEvents).toHaveLength(0);
    });
  });

  describe('respects cooldown', () => {
    it('cooldown blocks re-merge of the same pair via detection loop', async () => {
      vi.useFakeTimers();
      // Set up 3 partitions: merge p1+p2 manually (which records cooldown),
      // then re-insert them and verify detection loop won't re-merge p1+p2.
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionSizeBytes: 1000,
        minPartitionThroughput: 100,
        sustainedBelowThresholdMs: 0,
        cooldownMs: 60_000, // 60 second cooldown
        minPartitionCount: 2,
        checkIntervalMs: 50,
      });

      // Manually merge p1+p2 — this records cooldown for the pair "p1|p2"
      await manager.merge('p1', 'p2');

      // Now put p1 and p2 back (simulating a scenario where they reappear)
      map.remove('p1+p2');
      map.upsert(p1);
      map.upsert(p2);

      const completedEvents: MergeResult<number>[] = [];
      manager.on('partition:merge-completed', (e: MergeResult<number>) => completedEvents.push(e));

      manager.start();
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      await Promise.resolve();
      manager.stop();

      // p1+p2 pair is in cooldown — should NOT merge via detection loop
      // p2+p3 pair is NOT in cooldown — should merge
      expect(completedEvents).toHaveLength(1);
      expect(completedEvents[0]!.leftId).toBe('p2');
      expect(completedEvents[0]!.rightId).toBe('p3');
    });

    it('allows re-merge after cooldown expires', async () => {
      vi.useFakeTimers();
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionSizeBytes: 1000,
        minPartitionThroughput: 100,
        sustainedBelowThresholdMs: 0,
        cooldownMs: 1000, // 1 second cooldown
        minPartitionCount: 2,
        checkIntervalMs: 50,
      });

      // Manually merge p1+p2 — records cooldown
      await manager.merge('p1', 'p2');

      // Put them back
      map.remove('p1+p2');
      map.upsert(p1);
      map.upsert(p2);

      const completedEvents: MergeResult<number>[] = [];
      manager.on('partition:merge-completed', (e: MergeResult<number>) => completedEvents.push(e));

      manager.start();

      // First tick (within cooldown) — should only merge p2+p3
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      await Promise.resolve();
      expect(completedEvents).toHaveLength(1);
      expect(completedEvents[0]!.leftId).toBe('p2');
      expect(completedEvents[0]!.rightId).toBe('p3');

      // Put p2 back so p1+p2 can be attempted again
      map.remove('p2+p3');
      map.upsert(p2);
      map.upsert(p3);

      // Advance past cooldown
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();

      // Now p1+p2 cooldown has expired — should merge
      expect(completedEvents).toHaveLength(2);
      expect(completedEvents[1]!.leftId).toBe('p1');
      expect(completedEvents[1]!.rightId).toBe('p2');

      manager.stop();
    });
  });

  describe('respects minimum partition count', () => {
    it('does not merge when at minimum partition count', async () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const map = createMap([p1, p2]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2, // already at minimum
      });

      await expect(manager.merge('p1', 'p2')).rejects.toThrow(
        'minimum partition count',
      );
    });

    it('detection loop respects minimum partition count', async () => {
      vi.useFakeTimers();
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const map = createMap([p1, p2]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionSizeBytes: 1000,
        minPartitionThroughput: 100,
        sustainedBelowThresholdMs: 0,
        cooldownMs: 0,
        minPartitionCount: 2,
        checkIntervalMs: 50,
      });

      const completedEvents: MergeResult<number>[] = [];
      manager.on('partition:merge-completed', (e: MergeResult<number>) => completedEvents.push(e));

      manager.start();
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      await Promise.resolve();
      manager.stop();

      expect(completedEvents).toHaveLength(0);
    });

    it('allows merge when above minimum partition count', async () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      const result = await manager.merge('p1', 'p2');
      expect(result.merged.id).toBe('p1+p2');
      // After merge: 2 partitions remain (p1+p2, p3)
      expect(map.list().length).toBe(2);
    });
  });

  describe('does NOT merge if only one partition is below threshold', () => {
    it('skips pair when left is above threshold', async () => {
      vi.useFakeTimers();
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const metricsProvider = (id: PartitionId): PartitionMetrics => {
        if (id === 'p1') {
          return { partitionId: id, sizeBytes: 2000, readThroughput: 200, writeThroughput: 200 };
        }
        return lowMetrics(id);
      };

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider,
        minPartitionSizeBytes: 1000,
        minPartitionThroughput: 100,
        sustainedBelowThresholdMs: 0,
        cooldownMs: 0,
        minPartitionCount: 2,
        checkIntervalMs: 50,
      });

      const completedEvents: MergeResult<number>[] = [];
      manager.on('partition:merge-completed', (e: MergeResult<number>) => completedEvents.push(e));

      manager.start();
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      await Promise.resolve();
      manager.stop();

      // p1 is above threshold so p1+p2 shouldn't merge
      // p2 and p3 are both below threshold and adjacent — they should merge
      expect(completedEvents).toHaveLength(1);
      expect(completedEvents[0]!.leftId).toBe('p2');
      expect(completedEvents[0]!.rightId).toBe('p3');
    });

    it('skips pair when right is above threshold', async () => {
      vi.useFakeTimers();
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const metricsProvider = (id: PartitionId): PartitionMetrics => {
        if (id === 'p2') {
          return { partitionId: id, sizeBytes: 2000, readThroughput: 200, writeThroughput: 200 };
        }
        return lowMetrics(id);
      };

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider,
        minPartitionSizeBytes: 1000,
        minPartitionThroughput: 100,
        sustainedBelowThresholdMs: 0,
        cooldownMs: 0,
        minPartitionCount: 2,
        checkIntervalMs: 50,
      });

      const completedEvents: MergeResult<number>[] = [];
      manager.on('partition:merge-completed', (e: MergeResult<number>) => completedEvents.push(e));

      manager.start();
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      await Promise.resolve();
      manager.stop();

      // p1+p2: p2 is above threshold — no merge
      // p2+p3: p2 is above threshold — no merge
      expect(completedEvents).toHaveLength(0);
    });
  });

  describe('start/stop lifecycle', () => {
    it('start is idempotent', () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const map = createMap([p1, p2]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
      });

      // Calling start multiple times should not create multiple timers
      manager.start();
      manager.start();
      manager.stop();
    });

    it('stop is idempotent', () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const map = createMap([p1, p2]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
      });

      manager.start();
      manager.stop();
      manager.stop(); // should not throw
    });

    it('detection loop no longer fires after stop()', async () => {
      vi.useFakeTimers();
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      let metricsCallCount = 0;
      const metricsProvider = (id: PartitionId): PartitionMetrics => {
        metricsCallCount++;
        return lowMetrics(id);
      };

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider,
        checkIntervalMs: 50,
      });

      manager.start();

      // Tick once
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      const callsAfterFirstTick = metricsCallCount;
      expect(callsAfterFirstTick).toBeGreaterThan(0);

      // Stop
      manager.stop();

      // Tick again — should NOT call metricsProvider
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      expect(metricsCallCount).toBe(callsAfterFirstTick);
    });
  });

  describe('events emitted correctly', () => {
    it('emits partition:merge-started and partition:merge-completed', async () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      const startedEvents: { leftId: string; rightId: string }[] = [];
      const completedEvents: MergeResult<number>[] = [];

      manager.on('partition:merge-started', (e) => startedEvents.push(e));
      manager.on('partition:merge-completed', (e) => completedEvents.push(e));

      await manager.merge('p1', 'p2');

      expect(startedEvents).toHaveLength(1);
      expect(startedEvents[0]).toEqual({ leftId: 'p1', rightId: 'p2' });

      expect(completedEvents).toHaveLength(1);
      expect(completedEvents[0]!.leftId).toBe('p1');
      expect(completedEvents[0]!.rightId).toBe('p2');
      expect(completedEvents[0]!.merged.id).toBe('p1+p2');
      expect(completedEvents[0]!.merged.keyRange).toEqual({ lo: 0, hi: 100 });
      expect(completedEvents[0]!.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('events include correct merged partition metadata', async () => {
      const p1 = numPartition('p1', 0, 50, { replicas: ['node-2'] });
      const p2 = numPartition('p2', 50, 100, { replicas: ['node-3'] });
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      const completedEvents: MergeResult<number>[] = [];
      manager.on('partition:merge-completed', (e) => completedEvents.push(e));

      await manager.merge('p1', 'p2');

      const merged = completedEvents[0]!.merged;
      expect(merged.owner).toBe('node-1');
      const replicas = [...merged.replicas].sort();
      expect(replicas).toEqual(['node-2', 'node-3']);
      expect(merged.version).toBe(1); // max(0, 0) + 1
    });
  });

  describe('edge cases', () => {
    it('rejects merge of unknown left partition', async () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      await expect(manager.merge('unknown', 'p2')).rejects.toThrow("unknown partition 'unknown'");
    });

    it('rejects merge of unknown right partition', async () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const map = createMap([p1, p2, p3]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      await expect(manager.merge('p1', 'unknown')).rejects.toThrow("unknown partition 'unknown'");
    });

    it('rejects concurrent merge on same partition', async () => {
      const p1 = numPartition('p1', 0, 50);
      const p2 = numPartition('p2', 50, 100);
      const p3 = numPartition('p3', 100, 200);
      const p4 = numPartition('p4', 200, 300);
      const map = createMap([p1, p2, p3, p4]);

      const manager = new PartitionMergeManager<number>(map, {
        metricsProvider: lowMetrics,
        minPartitionCount: 2,
      });

      // Simulate an in-progress merge by adding to the merging set
      (manager as unknown as { merging: Set<string> }).merging.add('p2');

      await expect(manager.merge('p2', 'p3')).rejects.toThrow('already being merged');
    });
  });
});
