/**
 * `PartitionSplitManager<K>` — orchestrates live partition splits without
 * downtime (Phase 2 — managed-nosql-store paper parity, Handoff #2).
 *
 * Responsibilities:
 *   - Periodic detection loop that evaluates per-partition metrics against
 *     configurable thresholds (size, throughput).
 *   - Cooldown enforcement to prevent split storms.
 *   - Public `split()` method for manual/consumer-triggered splits.
 *   - Event emission for downstream wiring (Raft group creation, data
 *     migration, routing updates).
 *
 * Design boundary: this manager operates purely on the routing/partition-map
 * layer. It does NOT interact with Raft groups, KV stores, or network I/O.
 * The consumer listens to `partition:split-completed` and handles storage/
 * consensus setup for the new partitions.
 */

import { EventEmitter } from 'events';

import type { Partition } from './Partition';
import type { InMemoryPartitionMap } from './PartitionMap';
import type {
  PartitionId,
  PartitionSplitManagerOptions,
  SplitKeyStrategy,
  SplitResult,
} from './types';
import type { RangePartitioner } from '../../routing/RangePartitioner';
import { MidpointSplitKeyStrategy } from './SplitKeyStrategy';

// ---------------------------------------------------------------------------
// Default constants
// ---------------------------------------------------------------------------

/** 10 GiB */
const DEFAULT_MAX_PARTITION_SIZE_BYTES = 10 * 1024 * 1024 * 1024;

/** Throughput threshold disabled by default. */
const DEFAULT_MAX_PARTITION_THROUGHPUT = Infinity;

/** 5 minutes between splits of the same partition. */
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;

/** Detection loop runs every 10 seconds. */
const DEFAULT_CHECK_INTERVAL_MS = 10_000;

// ---------------------------------------------------------------------------
// Event types (for TypeScript consumers using typed EventEmitter patterns)
// ---------------------------------------------------------------------------

export interface PartitionSplitEvents<K> {
  'partition:split-started': { parentId: PartitionId; splitKey: K };
  'partition:split-completed': {
    parentId: PartitionId;
    leftId: PartitionId;
    rightId: PartitionId;
    left: Partition<K>;
    right: Partition<K>;
    durationMs: number;
  };
  'partition:split-failed': { parentId: PartitionId; error: Error };
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export class PartitionSplitManager<K> extends EventEmitter {
  private readonly maxPartitionSizeBytes: number;
  private readonly maxPartitionThroughput: number;
  private readonly cooldownMs: number;
  private readonly checkIntervalMs: number;
  private readonly splitKeyStrategy: SplitKeyStrategy<K>;

  /** Partitions currently undergoing a split. Rejects concurrent splits. */
  private readonly splitting = new Set<PartitionId>();

  /** Tracks last split time per partition for cooldown enforcement. */
  private readonly lastSplitTime = new Map<PartitionId, number>();

  /** Handle to the detection loop timer (`null` when stopped). */
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly partitioner: RangePartitioner<K>,
    private readonly partitionMap: InMemoryPartitionMap<K>,
    private readonly options: PartitionSplitManagerOptions<K>,
  ) {
    super();
    this.maxPartitionSizeBytes =
      options.maxPartitionSizeBytes ?? DEFAULT_MAX_PARTITION_SIZE_BYTES;
    this.maxPartitionThroughput =
      options.maxPartitionThroughput ?? DEFAULT_MAX_PARTITION_THROUGHPUT;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.splitKeyStrategy =
      options.splitKeyStrategy ??
      // If no strategy provided, fall back to a midpoint strategy that
      // throws on unbounded ranges. Consumer should supply one if they use
      // unbounded partitions.
      (new MidpointSplitKeyStrategy<K>((_lo, _hi) => {
        throw new Error(
          'PartitionSplitManager: default split key strategy requires a custom ' +
            'midpoint function — provide splitKeyStrategy in options',
        );
      }) as SplitKeyStrategy<K>);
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
      void this.detectAndSplit();
    }, this.checkIntervalMs);
    // Allow the process to exit even if this timer is still active.
    if (this.timer && typeof this.timer === 'object' && 'unref' in this.timer) {
      (this.timer as NodeJS.Timeout).unref();
    }
  }

  /** Stop the detection loop. Idempotent. Does NOT cancel in-flight splits. */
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
   * Manually trigger a split on a specific partition.
   *
   * Bypasses metrics/cooldown checks. Does NOT bypass the concurrent-split
   * guard — if the partition is already being split, this rejects.
   */
  async split(partitionId: PartitionId, splitKey: K): Promise<SplitResult<K>> {
    // Concurrent split guard
    if (this.splitting.has(partitionId)) {
      const err = new Error(
        `PartitionSplitManager: partition '${partitionId}' is already being split`,
      );
      this.emit('partition:split-failed', { parentId: partitionId, error: err });
      throw err;
    }

    const startTime = Date.now();
    this.splitting.add(partitionId);
    this.emit('partition:split-started', { parentId: partitionId, splitKey });

    try {
      // 1. Validate partition exists (partitioner.split will throw if not)
      // 2. Execute the split on the partitioner (updates internal routing)
      const [left, right] = this.partitioner.split(partitionId, splitKey);

      // 3. Update partition map: remove parent, upsert children
      this.partitionMap.remove(partitionId);
      this.partitionMap.upsert(left);
      this.partitionMap.upsert(right);

      // 4. Record split timestamp for cooldown tracking
      const durationMs = Date.now() - startTime;
      this.lastSplitTime.set(partitionId, Date.now());

      const result: SplitResult<K> = {
        parentId: partitionId,
        left,
        right,
        durationMs,
      };

      // 5. Emit completion
      this.emit('partition:split-completed', {
        parentId: partitionId,
        leftId: left.id,
        rightId: right.id,
        left,
        right,
        durationMs,
      });

      return result;
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.emit('partition:split-failed', { parentId: partitionId, error });
      throw err;
    } finally {
      this.splitting.delete(partitionId);
    }
  }

  // -------------------------------------------------------------------------
  // Detection loop
  // -------------------------------------------------------------------------

  private async detectAndSplit(): Promise<void> {
    const snapshot = this.partitioner.snapshot();
    const partitions = snapshot.list();

    for (const partition of partitions) {
      // Skip partitions currently being split
      if (this.splitting.has(partition.id)) {
        continue;
      }

      // Collect metrics
      const metrics = this.options.metricsProvider(partition.id);

      // Evaluate thresholds
      const sizeExceeded = metrics.sizeBytes > this.maxPartitionSizeBytes;
      const throughputExceeded =
        metrics.readThroughput + metrics.writeThroughput > this.maxPartitionThroughput;

      if (!sizeExceeded && !throughputExceeded) {
        continue;
      }

      // Check cooldown
      const lastSplit = this.lastSplitTime.get(partition.id);
      if (lastSplit !== undefined && Date.now() - lastSplit < this.cooldownMs) {
        continue;
      }

      // Select split key
      const splitKey = this.splitKeyStrategy.selectSplitKey(
        partition.id,
        partition.keyRange,
      );

      // Trigger split (fire-and-forget within the loop; errors are emitted)
      try {
        await this.split(partition.id, splitKey);
      } catch {
        // Error already emitted via 'partition:split-failed'
      }
    }
  }
}
