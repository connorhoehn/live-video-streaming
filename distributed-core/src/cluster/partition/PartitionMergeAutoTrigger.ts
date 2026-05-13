/**
 * PartitionMergeAutoTrigger — automatically triggers merges of adjacent
 * partitions when both are underutilized for a sustained period.
 *
 * Fully decoupled from any specific data model. All dependencies are injected:
 * - Partition list via a callback
 * - Utilization metrics via a callback
 * - Merge execution via a callback
 *
 * Trigger conditions:
 *   - Two adjacent partitions both below utilizationThreshold
 *   - Condition sustained for sustainedDurationMs
 */

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface PartitionMergeAutoTriggerConfig {
  /**
   * Utilization threshold below which a partition is considered underutilized.
   * Default: 0.20 (20%).
   */
  utilizationThreshold?: number;

  /**
   * Duration (ms) that both adjacent partitions must remain below the
   * threshold before a merge is triggered. Default: 15 minutes.
   */
  sustainedDurationMs?: number;

  /**
   * How often (ms) the background check runs. Default: 60 seconds.
   */
  evaluationIntervalMs?: number;
}

export interface MergeResult {
  partitionA: string;
  partitionB: string;
}

// ─── Resolved config with defaults ────────────────────────────────────────────

interface ResolvedConfig {
  utilizationThreshold: number;
  sustainedDurationMs: number;
  evaluationIntervalMs: number;
}

// ─── PartitionMergeAutoTrigger ─────────────────────────────────────────────────

export class PartitionMergeAutoTrigger {
  private readonly config: ResolvedConfig;
  private readonly getPartitions: () => string[];
  private readonly utilizationSource: (partitionId: string) => number;
  private readonly mergeExecutor: (a: string, b: string) => Promise<void>;

  /** Maps pair key -> timestamp when both first became underutilized. */
  private readonly pendingMerges = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  /** Clock override for testing. */
  private nowFn: () => number;

  constructor(
    config: PartitionMergeAutoTriggerConfig,
    getPartitions: () => string[],
    utilizationSource: (partitionId: string) => number,
    mergeExecutor: (a: string, b: string) => Promise<void>,
    options?: { nowFn?: () => number },
  ) {
    this.config = {
      utilizationThreshold: config.utilizationThreshold ?? 0.20,
      sustainedDurationMs: config.sustainedDurationMs ?? 15 * 60 * 1000,
      evaluationIntervalMs: config.evaluationIntervalMs ?? 60_000,
    };
    this.getPartitions = getPartitions;
    this.utilizationSource = utilizationSource;
    this.mergeExecutor = mergeExecutor;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  /** Start the background evaluation loop. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(
      () => { this.evaluateAndMerge(); },
      this.config.evaluationIntervalMs,
    );
  }

  /** Stop the background evaluation loop. */
  stop(): void {
    if (!this.started) return;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.started = false;
  }

  /** Whether the trigger is currently running. */
  isRunning(): boolean {
    return this.started;
  }

  /**
   * Run a single evaluation cycle. Returns the list of merges that were executed.
   * Can be called manually for testing without waiting for the interval.
   */
  async evaluateAndMerge(): Promise<MergeResult[]> {
    const partitions = this.getPartitions();
    if (partitions.length < 2) return [];

    const now = this.nowFn();
    const executedMerges: MergeResult[] = [];
    const currentPairKeys = new Set<string>();

    // Check all adjacent pairs
    for (let i = 0; i < partitions.length - 1; i++) {
      const a = partitions[i];
      const b = partitions[i + 1];

      const utilA = this.utilizationSource(a);
      const utilB = this.utilizationSource(b);

      const pairKey = `${a}|${b}`;
      currentPairKeys.add(pairKey);

      if (utilA < this.config.utilizationThreshold && utilB < this.config.utilizationThreshold) {
        // Both underutilized — track or check sustained duration
        if (!this.pendingMerges.has(pairKey)) {
          this.pendingMerges.set(pairKey, now);
        } else {
          const firstDetected = this.pendingMerges.get(pairKey)!;
          const elapsed = now - firstDetected;

          if (elapsed >= this.config.sustainedDurationMs) {
            // Sustained long enough — execute merge
            await this.mergeExecutor(a, b);
            executedMerges.push({ partitionA: a, partitionB: b });
            this.pendingMerges.delete(pairKey);
            // After merging, the partition list has changed; break and
            // let the next cycle pick up further merges.
            break;
          }
        }
      } else {
        // One or both recovered — remove from pending
        this.pendingMerges.delete(pairKey);
      }
    }

    // Clean up stale pending entries for pairs that no longer exist
    for (const key of this.pendingMerges.keys()) {
      if (!currentPairKeys.has(key)) {
        this.pendingMerges.delete(key);
      }
    }

    return executedMerges;
  }

  /**
   * Get the number of pairs currently being tracked as merge candidates.
   */
  getPendingCount(): number {
    return this.pendingMerges.size;
  }
}
