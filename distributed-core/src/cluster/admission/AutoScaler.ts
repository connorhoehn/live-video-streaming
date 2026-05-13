/**
 * AutoScaler — generic target-tracking auto-scaler for partitioned systems.
 *
 * Monitors utilization metrics via a callback, evaluates scaling decisions,
 * and applies actions via another callback. All domain-specific logic is
 * injected through the constructor parameters.
 *
 * Behavior:
 * - Scale-up: Triggered immediately when utilization exceeds target
 * - Scale-down: Triggered only after cooldown period (avoids thrashing)
 * - Min/max bounds: Never scales below min or above max capacity
 * - Cooldown periods: Configurable independently for scale-up and scale-down
 */

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface ScalingMetrics {
  partitionId: string;
  /** Current utilization as a percentage (0-100). */
  utilizationPercent: number;
}

export interface ScaleAction {
  partitionId: string;
  direction: 'up' | 'down';
  newCapacity: number;
}

export interface AutoScalerConfig {
  /** Target utilization percentage (0-100). When exceeded, scale up. */
  targetUtilization: number;
  /** Cooldown after a scale-up event in ms. */
  scaleUpCooldownMs: number;
  /** Cooldown after a scale-down event in ms. */
  scaleDownCooldownMs: number;
  /** Minimum capacity (floor for scale-down). */
  minCapacity: number;
  /** Maximum capacity (ceiling for scale-up). */
  maxCapacity: number;
  /** Interval between evaluation cycles in ms. */
  evaluationIntervalMs: number;
}

// ─── AutoScaler ────────────────────────────────────────────────────────────────

export class AutoScaler {
  private readonly config: AutoScalerConfig;
  private readonly metricsSource: () => ScalingMetrics[];
  private readonly applyAction: (action: ScaleAction) => void;

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  /** Tracks the last scale-up timestamp per partition. */
  private readonly lastScaleUp = new Map<string, number>();
  /** Tracks the last scale-down timestamp per partition. */
  private readonly lastScaleDown = new Map<string, number>();
  /** Tracks the current capacity per partition (starts at minCapacity). */
  private readonly currentCapacity = new Map<string, number>();

  /** Clock override for testing. */
  private nowFn: () => number;

  constructor(
    config: AutoScalerConfig,
    metricsSource: () => ScalingMetrics[],
    applyAction: (action: ScaleAction) => void,
    options?: { nowFn?: () => number },
  ) {
    this.config = config;
    this.metricsSource = metricsSource;
    this.applyAction = applyAction;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  /** Start the periodic evaluation loop. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      this.evaluate();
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

  /** Whether the auto-scaler is currently running. */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Run a single evaluation cycle. Returns the list of scaling actions taken.
   * Can be called manually for testing or is called automatically on the interval.
   */
  evaluate(): ScaleAction[] {
    const now = this.nowFn();
    const metrics = this.metricsSource();
    const actions: ScaleAction[] = [];

    for (const metric of metrics) {
      const { partitionId, utilizationPercent } = metric;
      const currentCap = this.currentCapacity.get(partitionId) ?? this.config.minCapacity;

      if (utilizationPercent > this.config.targetUtilization) {
        // Scale up
        const lastUp = this.lastScaleUp.get(partitionId) ?? -Infinity;
        if (now - lastUp < this.config.scaleUpCooldownMs) continue;

        // Calculate new capacity to bring utilization to target
        const desiredCapacity = Math.ceil(
          (currentCap * utilizationPercent) / this.config.targetUtilization,
        );
        const newCapacity = Math.min(this.config.maxCapacity, Math.max(currentCap + 1, desiredCapacity));

        if (newCapacity <= currentCap) continue;

        const action: ScaleAction = { partitionId, direction: 'up', newCapacity };
        this.applyAction(action);
        this.lastScaleUp.set(partitionId, now);
        this.currentCapacity.set(partitionId, newCapacity);
        actions.push(action);
      } else if (utilizationPercent < this.config.targetUtilization * 0.5) {
        // Scale down — utilization is below 50% of target
        const lastDown = this.lastScaleDown.get(partitionId) ?? -Infinity;
        if (now - lastDown < this.config.scaleDownCooldownMs) continue;

        const desiredCapacity = Math.max(
          this.config.minCapacity,
          Math.ceil((currentCap * utilizationPercent) / this.config.targetUtilization),
        );
        const newCapacity = Math.max(this.config.minCapacity, desiredCapacity);

        if (newCapacity >= currentCap) continue;

        const action: ScaleAction = { partitionId, direction: 'down', newCapacity };
        this.applyAction(action);
        this.lastScaleDown.set(partitionId, now);
        this.currentCapacity.set(partitionId, newCapacity);
        actions.push(action);
      }
    }

    return actions;
  }

  /**
   * Set the known current capacity for a partition.
   * Useful when registering partitions with existing capacity.
   */
  setCurrentCapacity(partitionId: string, capacity: number): void {
    this.currentCapacity.set(partitionId, capacity);
  }
}
