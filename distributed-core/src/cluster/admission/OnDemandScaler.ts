/**
 * OnDemandScaler — budget-doubling adaptive scaler with historical peak retention.
 *
 * Unlike the target-tracking AutoScaler, OnDemandScaler uses a multiplicative
 * approach: capacity doubles on scale-up and halves on scale-down. When scaling
 * up, the scaler remembers the historical peak and can jump directly to it if
 * doubling alone would undershoot previous demand.
 *
 * Behavior:
 * - Scale-up: Doubles current capacity when utilization >= scaleUpThreshold
 * - Peak retention: Jumps to historical peak if peak > doubled value
 * - Scale-down: Halves capacity after N consecutive low-utilization checks
 * - Bounded: Caps at maxCapacity, floors at initialCapacity
 * - Cooldown: Independent cooldown periods for scale-up and scale-down
 */

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface OnDemandScalerConfig {
  /** Starting budget per partition. */
  initialCapacity: number;
  /** Ceiling capacity (e.g. 40000). */
  maxCapacity: number;
  /** Utilization ratio (0-1) that triggers scale-up. Default 0.75. */
  scaleUpThreshold: number;
  /** Utilization ratio (0-1) below which counts toward scale-down. Default 0.20. */
  scaleDownThreshold: number;
  /** Minimum ms between scale-ups per partition. Default 1800000 (30 min). */
  scaleUpCooldownMs: number;
  /** Minimum ms between scale-downs per partition. Default 3600000 (60 min). */
  scaleDownCooldownMs: number;
  /** Consecutive low-utilization checks before halving. Default 5. */
  scaleDownChecks: number;
  /** Interval between evaluation cycles in ms. Default 60000. */
  evaluationIntervalMs: number;
}

export interface OnDemandScalingEvent {
  partitionId: string;
  timestamp: number;
  direction: 'up' | 'down';
  previousCapacity: number;
  newCapacity: number;
}

// ─── Defaults ──────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG: OnDemandScalerConfig = {
  initialCapacity: 100,
  maxCapacity: 40000,
  scaleUpThreshold: 0.75,
  scaleDownThreshold: 0.20,
  scaleUpCooldownMs: 30 * 60 * 1000,
  scaleDownCooldownMs: 60 * 60 * 1000,
  scaleDownChecks: 5,
  evaluationIntervalMs: 60000,
};

// ─── Internal per-partition state ──────────────────────────────────────────────

interface PartitionState {
  currentCapacity: number;
  historicalPeak: number;
  lowCount: number;
  lastScaleUpTime: number;
  lastScaleDownTime: number;
}

// ─── OnDemandScaler ────────────────────────────────────────────────────────────

export class OnDemandScaler {
  private readonly config: OnDemandScalerConfig;
  private readonly getConsumed: (partitionId: string) => number;
  private readonly applyCapacity: (partitionId: string, newCapacity: number) => void;

  private readonly partitions = new Map<string, PartitionState>();
  private readonly events: OnDemandScalingEvent[] = [];

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  /** Clock override for testing. */
  private readonly nowFn: () => number;

  constructor(
    config: Partial<OnDemandScalerConfig>,
    getConsumed: (partitionId: string) => number,
    applyCapacity: (partitionId: string, newCapacity: number) => void,
    options?: { nowFn?: () => number },
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.getConsumed = getConsumed;
    this.applyCapacity = applyCapacity;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  /** Register a partition for on-demand scaling at initial capacity. */
  registerPartition(id: string): void {
    this.partitions.set(id, {
      currentCapacity: this.config.initialCapacity,
      historicalPeak: this.config.initialCapacity,
      lowCount: 0,
      lastScaleUpTime: -Infinity,
      lastScaleDownTime: -Infinity,
    });
  }

  /** Unregister a partition and stop tracking it. */
  unregisterPartition(id: string): void {
    this.partitions.delete(id);
  }

  /** Start the periodic evaluation loop. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      this.check();
    }, this.config.evaluationIntervalMs);
  }

  /** Stop the periodic evaluation loop. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Whether the scaler is currently running. */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Run a single evaluation cycle across all registered partitions.
   * Can be called manually for testing or is called automatically on the interval.
   */
  check(): void {
    const now = this.nowFn();

    for (const [id, state] of this.partitions) {
      const utilization = this.getConsumed(id);

      if (utilization >= this.config.scaleUpThreshold) {
        // Check cooldown
        if (now - state.lastScaleUpTime < this.config.scaleUpCooldownMs) {
          continue;
        }

        const previousCapacity = state.currentCapacity;
        let newCap = state.currentCapacity * 2;

        // Jump to historical peak if it exceeds the doubled value
        if (state.historicalPeak > newCap) {
          newCap = state.historicalPeak;
        }

        // Cap at maxCapacity
        newCap = Math.min(newCap, this.config.maxCapacity);

        // Apply
        state.currentCapacity = newCap;
        state.lastScaleUpTime = now;
        state.lowCount = 0;

        // Update historical peak
        if (newCap > state.historicalPeak) {
          state.historicalPeak = newCap;
        }

        this.applyCapacity(id, newCap);
        this.events.push({
          partitionId: id,
          timestamp: now,
          direction: 'up',
          previousCapacity,
          newCapacity: newCap,
        });
      } else if (utilization < this.config.scaleDownThreshold) {
        state.lowCount++;

        if (
          state.lowCount >= this.config.scaleDownChecks &&
          now - state.lastScaleDownTime >= this.config.scaleDownCooldownMs
        ) {
          const previousCapacity = state.currentCapacity;
          let newCap = Math.floor(state.currentCapacity / 2);

          // Floor at initialCapacity
          newCap = Math.max(newCap, this.config.initialCapacity);

          state.currentCapacity = newCap;
          state.lastScaleDownTime = now;
          state.lowCount = 0;

          this.applyCapacity(id, newCap);
          this.events.push({
            partitionId: id,
            timestamp: now,
            direction: 'down',
            previousCapacity,
            newCapacity: newCap,
          });
        }
      } else {
        // Utilization within normal range — reset low count
        state.lowCount = 0;
      }
    }
  }

  /** Get the current capacity for a partition, or undefined if not registered. */
  getCapacity(id: string): number | undefined {
    return this.partitions.get(id)?.currentCapacity;
  }

  /** Get all scaling events that have occurred. */
  getScalingEvents(): OnDemandScalingEvent[] {
    return [...this.events];
  }
}
