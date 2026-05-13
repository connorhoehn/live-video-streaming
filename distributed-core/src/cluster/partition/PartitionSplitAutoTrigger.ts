/**
 * PartitionSplitAutoTrigger — automatically triggers splits of partitions
 * when they remain hot (high utilization) for a sustained period.
 *
 * Fully decoupled from any specific data model. All dependencies are injected:
 * - Partition list via a callback
 * - Utilization metrics via a callback
 * - Split execution via a callback
 *
 * Trigger conditions:
 *   - A partition's utilization >= hotThreshold
 *   - Condition sustained for sustainedDurationMs
 *   - Cooldown period since last split has elapsed
 */

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface PartitionSplitAutoTriggerConfig {
  /**
   * Utilization threshold above which a partition is considered hot.
   * Default: 0.90 (90%).
   */
  hotThreshold?: number;

  /**
   * Duration (ms) a partition must remain hot before triggering a split.
   * Default: 5 minutes.
   */
  sustainedDurationMs?: number;

  /**
   * How often (ms) the background check runs. Default: 10 seconds.
   */
  evaluationIntervalMs?: number;

  /**
   * Cooldown (ms) after a split for that partition. Default: 5 minutes.
   */
  cooldownMs?: number;
}

// ─── Resolved config with defaults ────────────────────────────────────────────

interface ResolvedConfig {
  hotThreshold: number;
  sustainedDurationMs: number;
  evaluationIntervalMs: number;
  cooldownMs: number;
}

// ─── PartitionSplitAutoTrigger ────────────────────────────────────────────────

export class PartitionSplitAutoTrigger {
  private readonly config: ResolvedConfig;
  private readonly getPartitions: () => string[];
  private readonly utilizationSource: (partitionId: string) => number;
  private readonly splitExecutor: (partitionId: string) => Promise<void>;

  /** Maps partition ID -> timestamp when it first exceeded the hot threshold. */
  private readonly hotSince = new Map<string, number>();
  /** Maps partition ID -> timestamp of last split (for cooldown). */
  private readonly lastSplitTime = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  /** Clock override for testing. */
  private nowFn: () => number;

  constructor(
    config: PartitionSplitAutoTriggerConfig,
    getPartitions: () => string[],
    utilizationSource: (partitionId: string) => number,
    splitExecutor: (partitionId: string) => Promise<void>,
    options?: { nowFn?: () => number },
  ) {
    this.config = {
      hotThreshold: config.hotThreshold ?? 0.90,
      sustainedDurationMs: config.sustainedDurationMs ?? 5 * 60 * 1000,
      evaluationIntervalMs: config.evaluationIntervalMs ?? 10_000,
      cooldownMs: config.cooldownMs ?? 5 * 60 * 1000,
    };
    this.getPartitions = getPartitions;
    this.utilizationSource = utilizationSource;
    this.splitExecutor = splitExecutor;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  /** Start the background evaluation loop. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(
      () => { this.evaluate(); },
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
   * Run a single evaluation cycle. Returns the list of partition IDs that were split.
   * Can be called manually for testing without waiting for the interval.
   */
  async evaluate(): Promise<string[]> {
    const partitions = this.getPartitions();
    const now = this.nowFn();
    const splitPartitions: string[] = [];

    // Build set of current partitions for cleanup
    const currentPartitionSet = new Set(partitions);

    // Clean up stale tracked entries for partitions no longer in list
    for (const key of this.hotSince.keys()) {
      if (!currentPartitionSet.has(key)) {
        this.hotSince.delete(key);
      }
    }

    // Evaluate partitions, prioritizing the oldest hot partition
    // Collect candidates that are eligible for split
    let oldestCandidate: string | null = null;
    let oldestHotSince = Infinity;

    for (const partitionId of partitions) {
      const utilization = this.utilizationSource(partitionId);

      if (utilization >= this.config.hotThreshold) {
        // Partition is hot
        if (!this.hotSince.has(partitionId)) {
          // Start tracking
          this.hotSince.set(partitionId, now);
        } else {
          const firstDetected = this.hotSince.get(partitionId)!;
          const elapsed = now - firstDetected;

          if (elapsed >= this.config.sustainedDurationMs) {
            // Check cooldown
            const lastSplit = this.lastSplitTime.get(partitionId);
            const cooldownExpired = !lastSplit || (now - lastSplit) >= this.config.cooldownMs;

            if (cooldownExpired && firstDetected < oldestHotSince) {
              oldestCandidate = partitionId;
              oldestHotSince = firstDetected;
            }
          }
        }
      } else {
        // Partition is not hot — remove from tracking
        this.hotSince.delete(partitionId);
      }
    }

    // Execute at most one split per cycle (oldest hot partition first)
    if (oldestCandidate !== null) {
      await this.splitExecutor(oldestCandidate);
      this.lastSplitTime.set(oldestCandidate, now);
      this.hotSince.delete(oldestCandidate);
      splitPartitions.push(oldestCandidate);
    }

    return splitPartitions;
  }

  /**
   * Get the number of partitions currently tracked as hot.
   */
  getHotCount(): number {
    return this.hotSince.size;
  }
}
