/**
 * CapacityManager — generic admission control via token buckets per partition.
 *
 * Decoupled from any specific data model. Consumers inject a `sizeEstimator`
 * callback to translate their domain items into a size metric, and this module
 * handles read/write budgeting, utilization tracking, and adaptive capacity
 * reallocation across partitions.
 */

import { TokenBucket, TokenBucketConfig } from './TokenBucket';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface CapacityManagerConfig<T> {
  /**
   * Callback that estimates the "cost" of an item in abstract units.
   * The returned number is what gets consumed from the token bucket.
   */
  sizeEstimator: (item: T) => number;

  /** Default admission mode for partitions that don't specify one. */
  defaultMode: 'provisioned' | 'on_demand';
}

interface PartitionState {
  readBucket: TokenBucket;
  writeBucket: TokenBucket;
  readConfig: TokenBucketConfig;
  writeConfig: TokenBucketConfig;
  /** Cumulative reads consumed (all-time). */
  totalReadConsumed: number;
  /** Cumulative writes consumed (all-time). */
  totalWriteConsumed: number;
}

// ─── CapacityManager ───────────────────────────────────────────────────────────

export class CapacityManager<T> {
  private readonly config: CapacityManagerConfig<T>;
  private readonly partitions = new Map<string, PartitionState>();
  private mode: 'provisioned' | 'on_demand';

  constructor(config: CapacityManagerConfig<T>) {
    this.config = config;
    this.mode = config.defaultMode;
  }

  /**
   * Register a partition with explicit read and write token bucket configs.
   */
  register(partitionId: string, read: TokenBucketConfig, write: TokenBucketConfig): void {
    this.partitions.set(partitionId, {
      readBucket: new TokenBucket(read),
      writeBucket: new TokenBucket(write),
      readConfig: read,
      writeConfig: write,
      totalReadConsumed: 0,
      totalWriteConsumed: 0,
    });
  }

  /**
   * Try to consume read capacity for a given item on a partition.
   * In 'provisioned' mode, returns false if insufficient tokens.
   * In 'on_demand' mode, always succeeds (tracks consumption).
   */
  consumeRead(partitionId: string, item: T): boolean {
    const state = this.partitions.get(partitionId);
    if (!state) return false;

    const cost = this.config.sizeEstimator(item);

    if (this.mode === 'provisioned') {
      const ok = state.readBucket.tryConsume(cost);
      if (ok) state.totalReadConsumed += cost;
      return ok;
    }

    // on_demand: always succeeds, just track
    state.readBucket.tryConsume(cost);
    state.totalReadConsumed += cost;
    return true;
  }

  /**
   * Try to consume write capacity for a given item on a partition.
   * In 'provisioned' mode, returns false if insufficient tokens.
   * In 'on_demand' mode, always succeeds (tracks consumption).
   */
  consumeWrite(partitionId: string, item: T): boolean {
    const state = this.partitions.get(partitionId);
    if (!state) return false;

    const cost = this.config.sizeEstimator(item);

    if (this.mode === 'provisioned') {
      const ok = state.writeBucket.tryConsume(cost);
      if (ok) state.totalWriteConsumed += cost;
      return ok;
    }

    // on_demand: always succeeds, just track
    state.writeBucket.tryConsume(cost);
    state.totalWriteConsumed += cost;
    return true;
  }

  /**
   * Get the utilization of a partition as a fraction [0, 1+].
   * Utilization = (consumed since last refill) / capacity.
   */
  getUtilization(partitionId: string): { read: number; write: number } {
    const state = this.partitions.get(partitionId);
    if (!state) return { read: 0, write: 0 };

    const readAvail = state.readBucket.available();
    const writeAvail = state.writeBucket.available();

    const readUtil = 1 - readAvail / state.readConfig.capacity;
    const writeUtil = 1 - writeAvail / state.writeConfig.capacity;

    return {
      read: Math.max(0, Math.min(1, readUtil)),
      write: Math.max(0, Math.min(1, writeUtil)),
    };
  }

  /**
   * Run adaptive capacity reallocation across all registered partitions.
   *
   * Takes capacity from underutilized partitions (< 30% util) and gives it
   * to overutilized partitions (> 90% util) by adjusting refill rates.
   */
  runAdaptiveCapacity(): void {
    if (this.partitions.size < 2) return;

    const entries: Array<{ id: string; state: PartitionState; readUtil: number; writeUtil: number }> = [];

    for (const [id, state] of this.partitions) {
      const util = this.getUtilization(id);
      entries.push({ id, state, readUtil: util.read, writeUtil: util.write });
    }

    // Hot partitions: either read or write utilization > 90%
    const hot = entries.filter(e => e.readUtil > 0.9 || e.writeUtil > 0.9);
    // Cold partitions: both read and write utilization < 30%
    const cold = entries.filter(e => e.readUtil < 0.3 && e.writeUtil < 0.3);

    if (hot.length === 0 || cold.length === 0) return;

    // Calculate surplus from cold partitions (take up to 70% of their rate)
    const totalSurplusRead = cold.reduce(
      (sum, e) => sum + e.state.readBucket.getRefillRate() * 0.7,
      0,
    );
    const totalSurplusWrite = cold.reduce(
      (sum, e) => sum + e.state.writeBucket.getRefillRate() * 0.7,
      0,
    );

    // Distribute surplus to hot partitions evenly
    const readBoostPerHot = totalSurplusRead / hot.length;
    const writeBoostPerHot = totalSurplusWrite / hot.length;

    for (const h of hot) {
      h.state.readBucket.setRefillRate(h.state.readBucket.getRefillRate() + readBoostPerHot);
      h.state.writeBucket.setRefillRate(h.state.writeBucket.getRefillRate() + writeBoostPerHot);
    }

    // Reduce cold partition rates
    const readReductionPerCold = totalSurplusRead / cold.length;
    const writeReductionPerCold = totalSurplusWrite / cold.length;

    for (const c of cold) {
      c.state.readBucket.setRefillRate(
        Math.max(c.state.readBucket.getRefillRate() * 0.3, c.state.readBucket.getRefillRate() - readReductionPerCold),
      );
      c.state.writeBucket.setRefillRate(
        Math.max(c.state.writeBucket.getRefillRate() * 0.3, c.state.writeBucket.getRefillRate() - writeReductionPerCold),
      );
    }
  }
}
