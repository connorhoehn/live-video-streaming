/**
 * `PartitionMergeManager<K>` — orchestrates automatic partition merges when
 * adjacent partitions are underutilized, reducing operational overhead of
 * too many small partitions.
 *
 * Responsibilities:
 *   - Periodic detection loop that evaluates adjacent partition pairs against
 *     configurable thresholds (size, throughput) over a sustained period.
 *   - Cooldown enforcement to prevent merge storms.
 *   - Guard rail: never merge below a minimum partition count.
 *   - Event emission for downstream wiring (Raft group teardown, data
 *     migration, routing updates).
 *
 * Design boundary: this manager operates purely on the routing/partition-map
 * layer. It does NOT interact with Raft groups, KV stores, or network I/O.
 * The consumer listens to `partition:merge-completed` and handles storage/
 * consensus teardown for the retired partitions.
 */

import { EventEmitter } from 'events';

import type { Partition } from './Partition';
import { makePartition } from './Partition';
import type { InMemoryPartitionMap } from './PartitionMap';
import type {
  KeyRange,
  MetricsProvider,
  PartitionId,
} from './types';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PartitionMergeManagerOptions<K> {
  /** Callback to get current partition metrics. */
  metricsProvider: MetricsProvider;
  /** Merge when both partitions are below this size. Default 512MB. */
  minPartitionSizeBytes?: number;
  /** Merge when both partitions are below this ops/sec. Default 50. */
  minPartitionThroughput?: number;
  /** How long both must be below thresholds before merge triggers. Default 30 min. */
  sustainedBelowThresholdMs?: number;
  /** Minimum time between merges of the same partition pair. Default 30 min. */
  cooldownMs?: number;
  /** Never merge below this partition count. Default 2. */
  minPartitionCount?: number;
  /** Interval for checking merge conditions. Default 60s. */
  checkIntervalMs?: number;
}

export interface MergeResult<K> {
  leftId: PartitionId;
  rightId: PartitionId;
  merged: Partition<K>;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export interface PartitionMergeEvents<K> {
  'partition:merge-started': { leftId: PartitionId; rightId: PartitionId };
  'partition:merge-completed': MergeResult<K>;
}

// ---------------------------------------------------------------------------
// Default constants
// ---------------------------------------------------------------------------

/** 512 MiB */
const DEFAULT_MIN_PARTITION_SIZE_BYTES = 512 * 1024 * 1024;

/** 50 ops/sec */
const DEFAULT_MIN_PARTITION_THROUGHPUT = 50;

/** 30 minutes sustained below threshold */
const DEFAULT_SUSTAINED_BELOW_THRESHOLD_MS = 30 * 60 * 1000;

/** 30 minutes cooldown between merges of the same pair */
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

/** Never merge below 2 partitions */
const DEFAULT_MIN_PARTITION_COUNT = 2;

/** Detection loop runs every 60 seconds */
const DEFAULT_CHECK_INTERVAL_MS = 60_000;

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export class PartitionMergeManager<K> extends EventEmitter {
  private readonly minPartitionSizeBytes: number;
  private readonly minPartitionThroughput: number;
  private readonly sustainedBelowThresholdMs: number;
  private readonly cooldownMs: number;
  private readonly minPartitionCount: number;
  private readonly checkIntervalMs: number;
  private readonly metricsProvider: MetricsProvider;

  /**
   * Tracks when a partition first started being below thresholds.
   * Key: partitionId, Value: timestamp when it first went below.
   */
  private readonly belowSince = new Map<PartitionId, number>();

  /**
   * Tracks last merge time per partition pair for cooldown enforcement.
   * Key: `${leftId}|${rightId}`, Value: timestamp of last merge.
   */
  private readonly lastMergeTime = new Map<string, number>();

  /** Partitions currently undergoing a merge. Rejects concurrent merges. */
  private readonly merging = new Set<PartitionId>();

  /** Handle to the detection loop timer (`null` when stopped). */
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly partitionMap: InMemoryPartitionMap<K>,
    private readonly options: PartitionMergeManagerOptions<K>,
  ) {
    super();
    this.metricsProvider = options.metricsProvider;
    this.minPartitionSizeBytes =
      options.minPartitionSizeBytes ?? DEFAULT_MIN_PARTITION_SIZE_BYTES;
    this.minPartitionThroughput =
      options.minPartitionThroughput ?? DEFAULT_MIN_PARTITION_THROUGHPUT;
    this.sustainedBelowThresholdMs =
      options.sustainedBelowThresholdMs ?? DEFAULT_SUSTAINED_BELOW_THRESHOLD_MS;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.minPartitionCount =
      options.minPartitionCount ?? DEFAULT_MIN_PARTITION_COUNT;
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Start the automatic detection loop. Idempotent. */
  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      void this.detectAndMerge();
    }, this.checkIntervalMs);
    // Allow the process to exit even if this timer is still active.
    if (this.timer && typeof this.timer === 'object' && 'unref' in this.timer) {
      (this.timer as NodeJS.Timeout).unref();
    }
  }

  /** Stop the detection loop. Idempotent. Does NOT cancel in-flight merges. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Manually trigger a merge of two adjacent partitions.
   *
   * Bypasses metrics/cooldown/sustained-period checks. Does NOT bypass the
   * minimum-partition-count guard or the concurrent-merge guard.
   */
  async merge(leftId: PartitionId, rightId: PartitionId): Promise<MergeResult<K>> {
    // Minimum partition count guard
    const currentCount = this.partitionMap.list().length;
    if (currentCount <= this.minPartitionCount) {
      throw new Error(
        `PartitionMergeManager: cannot merge — would drop below minimum partition count (${this.minPartitionCount})`,
      );
    }

    // Concurrent merge guard
    if (this.merging.has(leftId) || this.merging.has(rightId)) {
      throw new Error(
        `PartitionMergeManager: partition '${leftId}' or '${rightId}' is already being merged`,
      );
    }

    const startTime = Date.now();
    this.merging.add(leftId);
    this.merging.add(rightId);
    this.emit('partition:merge-started', { leftId, rightId });

    try {
      const left = this.partitionMap.byId(leftId);
      const right = this.partitionMap.byId(rightId);

      if (!left) {
        throw new Error(`PartitionMergeManager: unknown partition '${leftId}'`);
      }
      if (!right) {
        throw new Error(`PartitionMergeManager: unknown partition '${rightId}'`);
      }

      // Adjacency check: left.hi must equal right.lo
      if (!this.areAdjacent(left, right)) {
        throw new Error(
          `PartitionMergeManager: partitions '${leftId}' and '${rightId}' are not adjacent`,
        );
      }

      // Create merged partition with union of replica sets
      const unionReplicas = this.unionReplicas(left, right);
      const merged = makePartition<K>({
        id: `${leftId}+${rightId}`,
        keyRange: { lo: left.keyRange.lo, hi: right.keyRange.hi },
        owner: left.owner,
        replicas: unionReplicas,
        replicationPolicy: left.replicationPolicy,
        version: Math.max(left.version, right.version) + 1,
      });

      // Update partition map: remove both, insert merged
      this.partitionMap.remove(leftId);
      this.partitionMap.remove(rightId);
      this.partitionMap.upsert(merged);

      const durationMs = Date.now() - startTime;

      // Record merge time for cooldown tracking
      this.lastMergeTime.set(this.pairKey(leftId, rightId), Date.now());

      const result: MergeResult<K> = {
        leftId,
        rightId,
        merged,
        durationMs,
      };

      this.emit('partition:merge-completed', result);

      return result;
    } finally {
      this.merging.delete(leftId);
      this.merging.delete(rightId);
    }
  }

  // -------------------------------------------------------------------------
  // Detection loop
  // -------------------------------------------------------------------------

  private async detectAndMerge(): Promise<void> {
    const partitions = this.partitionMap.list();
    const now = Date.now();

    // Guard: respect minimum partition count
    if (partitions.length <= this.minPartitionCount) {
      return;
    }

    // Update belowSince tracking for all partitions
    for (const partition of partitions) {
      const metrics = this.metricsProvider(partition.id);
      const totalThroughput = metrics.readThroughput + metrics.writeThroughput;
      const isBelowThreshold =
        metrics.sizeBytes < this.minPartitionSizeBytes &&
        totalThroughput < this.minPartitionThroughput;

      if (isBelowThreshold) {
        if (!this.belowSince.has(partition.id)) {
          this.belowSince.set(partition.id, now);
        }
      } else {
        this.belowSince.delete(partition.id);
      }
    }

    // Check adjacent pairs (list is sorted by keyRange.lo)
    for (let i = 0; i < partitions.length - 1; i++) {
      const left = partitions[i]!;
      const right = partitions[i + 1]!;

      // Re-check partition count (may have decreased from a previous merge in this tick)
      if (this.partitionMap.list().length <= this.minPartitionCount) {
        break;
      }

      // Skip if either is currently being merged
      if (this.merging.has(left.id) || this.merging.has(right.id)) {
        continue;
      }

      // Check adjacency
      if (!this.areAdjacent(left, right)) {
        continue;
      }

      // Both must be below threshold for sustained period
      const leftBelowSince = this.belowSince.get(left.id);
      const rightBelowSince = this.belowSince.get(right.id);

      if (leftBelowSince === undefined || rightBelowSince === undefined) {
        continue;
      }

      const leftSustained = now - leftBelowSince >= this.sustainedBelowThresholdMs;
      const rightSustained = now - rightBelowSince >= this.sustainedBelowThresholdMs;

      if (!leftSustained || !rightSustained) {
        continue;
      }

      // Check cooldown
      const pairKey = this.pairKey(left.id, right.id);
      const lastMerge = this.lastMergeTime.get(pairKey);
      if (lastMerge !== undefined && now - lastMerge < this.cooldownMs) {
        continue;
      }

      // Trigger merge
      try {
        await this.merge(left.id, right.id);
        // Clean up belowSince for merged partitions
        this.belowSince.delete(left.id);
        this.belowSince.delete(right.id);
      } catch {
        // Error is non-fatal in detection loop
      }
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Two partitions are adjacent if left.hi equals right.lo.
   * Both must be non-null for a valid adjacency check.
   */
  private areAdjacent(left: Partition<K>, right: Partition<K>): boolean {
    // left.hi and right.lo must both be non-null and equal
    if (left.keyRange.hi === null || right.keyRange.lo === null) {
      return false;
    }
    // Use referential equality — in our partition maps, adjacent partitions
    // share the same key value at the boundary.
    return left.keyRange.hi === right.keyRange.lo;
  }

  /** Compute union of replica sets from both partitions (deduped). */
  private unionReplicas(left: Partition<K>, right: Partition<K>): readonly string[] {
    const set = new Set<string>([...left.replicas, ...right.replicas]);
    return Array.from(set);
  }

  /** Create a stable key for a pair of partition IDs. */
  private pairKey(leftId: PartitionId, rightId: PartitionId): string {
    return `${leftId}|${rightId}`;
  }
}
