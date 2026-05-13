import { EventEmitter } from 'eventemitter3';
import { RateLimiter } from '../common/RateLimiter';

export interface ChaosInjectorConfig {
  defaultFailureRate?: number;
  enableLogging?: boolean;
  maxConcurrentChaos?: number;
  /**
   * DC-5.3: Hard ceiling on simultaneously-active fault scenarios.
   * Faults attempted while at this limit are dropped (and a `'fault-dropped'`
   * event is emitted with `reason: 'concurrent-limit'`).
   * Defaults to `Infinity` (unlimited).
   */
  maxConcurrentFaults?: number;
  /**
   * DC-5.3: Token-bucket rate cap on fault injections per rolling minute.
   * Reuses `RateLimiter`. Faults that exceed the budget are dropped and
   * a `'fault-dropped'` event is emitted with `reason: 'rate-limit'`.
   * Defaults to `Infinity` (unlimited).
   */
  maxFaultsPerMinute?: number;
  /**
   * DC-5.2: When true (default), `start()` registers SIGINT/SIGTERM
   * handlers that clear all faults before the process exits. Pass
   * `false` if your process owns signal handling globally.
   */
  installSignalHandlers?: boolean;
}

export interface ChaosScenario {
  type: string;
  parameters: Record<string, unknown>;
  startTime: Date;
}

/** Reason a fault was dropped (emitted on the `'fault-dropped'` event). */
export type FaultDropReason = 'concurrent-limit' | 'rate-limit';

const RATE_LIMITER_KEY = 'chaos-injector';

export class ChaosInjector extends EventEmitter {
  private config: Required<Omit<ChaosInjectorConfig, 'maxFaultsPerMinute' | 'maxConcurrentFaults'>> & {
    maxFaultsPerMinute: number;
    maxConcurrentFaults: number;
  };
  private activeScenarios: Map<string, ChaosScenario> = new Map();
  private statistics = {
    totalScenariosStarted: 0,
    activeScenariosCount: 0,
    scenarioTypes: new Set<string>(),
    totalScenariosDropped: 0
  };

  private rateLimiter: RateLimiter | null = null;
  private armed = false;
  private sigintHandler: (() => void) | null = null;
  private sigtermHandler: (() => void) | null = null;

  constructor(config: ChaosInjectorConfig = {}) {
    super();
    this.config = {
      defaultFailureRate: config.defaultFailureRate ?? 0.05,
      enableLogging: config.enableLogging ?? true,
      maxConcurrentChaos: config.maxConcurrentChaos ?? 10,
      maxConcurrentFaults: config.maxConcurrentFaults ?? Number.POSITIVE_INFINITY,
      maxFaultsPerMinute: config.maxFaultsPerMinute ?? Number.POSITIVE_INFINITY,
      installSignalHandlers: config.installSignalHandlers ?? true
    };

    if (Number.isFinite(this.config.maxFaultsPerMinute)) {
      this.rateLimiter = new RateLimiter({
        maxRequests: this.config.maxFaultsPerMinute,
        windowMs: 60_000
      });
    }
  }

  /**
   * DC-5.2: Arm the injector and (optionally) install SIGINT/SIGTERM
   * cleanup handlers. Idempotent — calling twice is a no-op.
   */
  start(): void {
    if (this.armed) return;
    this.armed = true;

    if (this.config.installSignalHandlers) {
      this.sigintHandler = () => this.handleShutdownSignal('SIGINT');
      this.sigtermHandler = () => this.handleShutdownSignal('SIGTERM');
      // `once`-style: we remove ourselves inside the handler too, so listeners
      // never accumulate even across start/stop cycles.
      process.on('SIGINT', this.sigintHandler);
      process.on('SIGTERM', this.sigtermHandler);
    }
  }

  /**
   * Disarm the injector and remove any signal handlers installed by `start()`.
   * Does not stop active scenarios — call `stopAll()` for that.
   */
  stop(): void {
    if (!this.armed) return;
    this.armed = false;

    if (this.sigintHandler) {
      process.removeListener('SIGINT', this.sigintHandler);
      this.sigintHandler = null;
    }
    if (this.sigtermHandler) {
      process.removeListener('SIGTERM', this.sigtermHandler);
      this.sigtermHandler = null;
    }
  }

  isActive(): boolean {
    return this.activeScenarios.size > 0;
  }

  getActiveScenarios(): string[] {
    return Array.from(this.activeScenarios.keys());
  }

  async injectNetworkLatency(latencyMs: number): Promise<void> {
    this.validateLatency(latencyMs);
    await this.startScenario('network-latency', { latencyMs });
  }

  async injectPacketLoss(lossRate: number): Promise<void> {
    this.validateRate(lossRate, 'Packet loss rate');
    await this.startScenario('packet-loss', { lossRate });
  }

  async injectNetworkPartition(nodeIds: string[]): Promise<void> {
    await this.startScenario('network-partition', { nodeIds });
  }

  async injectNodeCrash(nodeId: string): Promise<void> {
    await this.startScenario('node-crash', { nodeId });
  }

  async injectMemoryPressure(nodeId: string, pressureLevel: number): Promise<void> {
    this.validateRate(pressureLevel, 'Memory pressure');
    await this.startScenario('memory-pressure', { nodeId, pressureLevel });
  }

  async injectCpuStress(nodeId: string, cpuLoad: number): Promise<void> {
    this.validateRate(cpuLoad, 'CPU load');
    await this.startScenario('cpu-stress', { nodeId, cpuLoad });
  }

  async injectMessageDrop(dropRate: number): Promise<void> {
    this.validateRate(dropRate, 'Message drop rate');
    await this.startScenario('message-drop', { dropRate });
  }

  async injectMessageCorruption(corruptionRate: number): Promise<void> {
    this.validateRate(corruptionRate, 'Message corruption rate');
    await this.startScenario('message-corruption', { corruptionRate });
  }

  async injectMessageDuplication(duplicationRate: number): Promise<void> {
    this.validateRate(duplicationRate, 'Message duplication rate');
    await this.startScenario('message-duplication', { duplicationRate });
  }

  async startScenario(type: string, parameters: Record<string, unknown>): Promise<void> {
    const validTypes = [
      'network-latency', 'packet-loss', 'network-partition',
      'node-crash', 'memory-pressure', 'cpu-stress',
      'message-drop', 'message-corruption', 'message-duplication'
    ];

    if (!validTypes.includes(type)) {
      throw new Error(`Unknown scenario type: ${type}`);
    }

    // DC-5.3: budget enforcement. Re-injecting an already-active scenario is
    // an in-place update and does not consume budget.
    const isUpdate = this.activeScenarios.has(type);
    if (!isUpdate) {
      if (this.activeScenarios.size >= this.config.maxConcurrentFaults) {
        this.dropFault(type, parameters, 'concurrent-limit');
        return;
      }
      if (this.rateLimiter) {
        const result = this.rateLimiter.check(RATE_LIMITER_KEY);
        if (!result.allowed) {
          this.dropFault(type, parameters, 'rate-limit');
          return;
        }
      }
    }

    const scenario: ChaosScenario = {
      type,
      parameters,
      startTime: new Date()
    };

    this.activeScenarios.set(type, scenario);
    this.statistics.totalScenariosStarted++;
    this.statistics.activeScenariosCount = this.activeScenarios.size;
    this.statistics.scenarioTypes.add(type);

    this.emit('scenario-started', {
      type,
      parameters,
      timestamp: scenario.startTime
    });
  }

  async stopScenario(type: string): Promise<void> {
    if (this.activeScenarios.has(type)) {
      this.activeScenarios.delete(type);
      this.statistics.activeScenariosCount = this.activeScenarios.size;

      this.emit('scenario-stopped', {
        type,
        timestamp: new Date()
      });
    }
  }

  async stopAll(): Promise<void> {
    const scenarios = Array.from(this.activeScenarios.keys());
    for (const scenario of scenarios) {
      await this.stopScenario(scenario);
    }
  }

  /**
   * Alias for `stopAll()` — used by the SIGINT/SIGTERM cleanup path so the
   * intent is unambiguous at the call site.
   */
  async clearAllFaults(): Promise<void> {
    await this.stopAll();
  }

  updateConfiguration(newConfig: Partial<ChaosInjectorConfig>): void {
    if (newConfig.defaultFailureRate !== undefined) {
      this.validateRate(newConfig.defaultFailureRate, 'Default failure rate');
      this.config.defaultFailureRate = newConfig.defaultFailureRate;
    }
    if (newConfig.enableLogging !== undefined) {
      this.config.enableLogging = newConfig.enableLogging;
    }
    if (newConfig.maxConcurrentChaos !== undefined) {
      this.config.maxConcurrentChaos = newConfig.maxConcurrentChaos;
    }
    if (newConfig.maxConcurrentFaults !== undefined) {
      this.config.maxConcurrentFaults = newConfig.maxConcurrentFaults;
    }
    if (newConfig.maxFaultsPerMinute !== undefined) {
      this.config.maxFaultsPerMinute = newConfig.maxFaultsPerMinute;
      this.rateLimiter = Number.isFinite(newConfig.maxFaultsPerMinute)
        ? new RateLimiter({ maxRequests: newConfig.maxFaultsPerMinute, windowMs: 60_000 })
        : null;
    }
  }

  getConfiguration(): Required<ChaosInjectorConfig> {
    return { ...this.config };
  }

  getStatistics() {
    return {
      totalScenariosStarted: this.statistics.totalScenariosStarted,
      activeScenariosCount: this.statistics.activeScenariosCount,
      scenarioTypes: Array.from(this.statistics.scenarioTypes),
      totalScenariosDropped: this.statistics.totalScenariosDropped
    };
  }

  /**
   * Generic inject entry-point used by external callers (e.g. Node.injectChaos).
   * Delegates to startScenario so that all scenario lifecycle tracking is preserved.
   */
  async inject(scenario: string, config: Record<string, unknown> = {}): Promise<void> {
    await this.startScenario(scenario, config);
  }

  // Transport integration methods
  shouldInterceptMessage(): boolean {
    return this.isActive();
  }

  shouldDelayMessage(): boolean {
    return this.activeScenarios.has('network-latency');
  }

  shouldDropMessage(): boolean {
    if (this.activeScenarios.has('message-drop')) {
      const scenario = this.activeScenarios.get('message-drop');
      return Math.random() < (scenario!.parameters.dropRate as number);
    }
    return false;
  }

  calculateMessageDelay(): number {
    if (this.activeScenarios.has('network-latency')) {
      const scenario = this.activeScenarios.get('network-latency');
      const baseLatency = scenario!.parameters.latencyMs as number;
      // Add some variance (±20%)
      const variance = baseLatency * 0.2;
      return baseLatency + (Math.random() - 0.5) * variance;
    }
    return 0;
  }

  private dropFault(type: string, parameters: Record<string, unknown>, reason: FaultDropReason): void {
    this.statistics.totalScenariosDropped++;
    this.emit('fault-dropped', {
      type,
      parameters,
      reason,
      timestamp: new Date()
    });
  }

  private handleShutdownSignal(signal: 'SIGINT' | 'SIGTERM'): void {
    // Synchronous cleanup: clear scenario state and emit events. We avoid
    // awaiting the (already-synchronous-internally) stopAll() so the handler
    // itself never returns a promise — callers that want to wait can listen
    // for `'shutdown-cleanup'`.
    void this.clearAllFaults();
    this.emit('shutdown-cleanup', { signal, timestamp: new Date() });
    // Disarm so a second signal doesn't double-fire.
    this.stop();
  }

  private validateLatency(latency: number): void {
    if (typeof latency !== 'number' || isNaN(latency)) {
      throw new Error('Latency must be a valid number');
    }
    if (latency < 0) {
      throw new Error('Latency must be non-negative');
    }
  }

  private validateRate(rate: number, rateName: string): void {
    if (typeof rate !== 'number' || isNaN(rate)) {
      throw new Error(`${rateName} must be a valid number`);
    }
    if (rate < 0 || rate > 1) {
      throw new Error(`${rateName} must be between 0 and 1`);
    }
  }
}
