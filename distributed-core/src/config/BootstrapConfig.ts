import { EventEmitter } from 'events';

export interface FailureDetectorOptions {
  heartbeatInterval?: number;
  failureTimeout?: number;
  deadTimeout?: number;
  pingTimeout?: number;
  maxMissedHeartbeats?: number;
  maxMissedPings?: number;
  enableActiveProbing?: boolean;
  enableLogging?: boolean;
}

export interface LifecycleOptions {
  shutdownTimeout?: number;
  drainTimeout?: number;
  enableAutoRebalance?: boolean;
  rebalanceThreshold?: number;
  enableGracefulShutdown?: boolean;
  maxShutdownWait?: number;
}

export interface KeyManagerOptions {
  privateKeyPem?: string;
  publicKeyPem?: string;
  keySize?: number;
  algorithm?: 'rsa' | 'ec';
  curve?: string;
  enableLogging?: boolean;
}

/**
 * Multi-AZ topology configuration. Single-AZ is the default — no behavior
 * changes from pre-multi-AZ versions when this block is omitted.
 *
 * See `docs/specs/multi-az/phases/P1-topology-foundation.md` for the full
 * design. All multi-AZ behavior across the library (placement, quorum
 * policies, replication batching, bounded-staleness reads) is opt-in via
 * `mode === 'multi-az'`.
 */
export interface TopologyConfig {
  /**
   * Topology mode. Single-AZ is the default — no behavior changes from
   * pre-multi-AZ versions. Multi-AZ enables zone validation and unlocks
   * downstream phases (placement, quorum policies, etc.).
   */
  mode: 'single-az' | 'multi-az';

  /**
   * The zone this node belongs to. Required when `mode === 'multi-az'`.
   * Single-AZ deployments may omit; defaults to 'default'.
   */
  localZone?: string;

  /**
   * The complete set of zones the cluster spans. Required when
   * `mode === 'multi-az'`. Used to validate inbound membership updates
   * and to size zone-quorum decisions.
   */
  expectedZones?: string[];

  /**
   * Minimum number of zones that must be represented in a zone-quorum
   * decision. Defaults to `floor(expectedZones.length / 2) + 1`.
   */
  minZonesForQuorum?: number;

  /**
   * If true, accept membership updates from zones not in `expectedZones`
   * (logged as warnings). Useful during rolling deploys that change the
   * zone set. Defaults to `false`.
   */
  allowExtraZones?: boolean;
}

/** Seed node information with health monitoring */
export interface SeedNodeInfo {
  id: string;
  address: string;
  port: number;
  priority: number;
  isPermanent: boolean;
  metadata?: Record<string, any>;
  health: {
    isAvailable: boolean;
    lastSeen: number;
    failures: number;
    lastFailure?: number;
    error?: string;
  };
}

export interface BootstrapOptions {
  /** Seed nodes - can be strings or structured objects */
  seedNodes?: (string | Omit<SeedNodeInfo, 'health'>)[];
  
  joinTimeout?: number;
  gossipInterval?: number;
  enableLogging?: boolean;
  failureDetector?: FailureDetectorOptions;
  keyManager?: KeyManagerOptions;
  lifecycle?: LifecycleOptions;
  
  /** Seed health monitoring */
  seedHealth?: {
    enabled?: boolean;
    healthCheckInterval?: number;
    maxFailures?: number;
    failureTimeout?: number;
  };

  /**
   * Multi-AZ topology configuration. Omit (or set `mode: 'single-az'`) for
   * traditional single-AZ deployments — behavior is unchanged from
   * pre-multi-AZ versions.
   */
  topology?: TopologyConfig;
}

/**
 * Canonical default values for cluster timers. This module is the single source
 * of truth for these constants — `Cluster` facade and any other higher-level
 * surface should read from here rather than re-declaring their own defaults.
 *
 * Closes audit finding L3 (v0.3.3 audit): three sources of timer-default truth.
 */
export const BOOTSTRAP_DEFAULTS = Object.freeze({
  /** Default join timeout in ms (BootstrapConfig.create / new BootstrapConfig). */
  joinTimeout: 5_000,
  /** Default gossip interval in ms. */
  gossipInterval: 1_000,
  /** Default heartbeat interval for the failure detector (ms). */
  heartbeatInterval: 1_000,
  /** Default time before a node is marked DEAD by the failure detector (ms). */
  deadTimeout: 6_000,
  /** Default whether the failure detector sends active ping probes. */
  enableActiveProbing: true,
});

export class BootstrapConfig extends EventEmitter {
  /**
   * Read-only canonical defaults. Higher-level facades (`Cluster`) read
   * timer defaults from here. See `BOOTSTRAP_DEFAULTS`.
   */
  static readonly defaults = BOOTSTRAP_DEFAULTS;

  private seeds: Map<string, SeedNodeInfo> = new Map();
  private healthCheckInterval?: NodeJS.Timeout;
  
  readonly joinTimeout: number;
  readonly gossipInterval: number;
  readonly enableLogging: boolean;
  readonly failureDetector: FailureDetectorOptions;
  readonly keyManager: KeyManagerOptions;
  readonly lifecycle: LifecycleOptions;
  /**
   * Validated, normalized topology block. `undefined` indicates legacy
   * (single-AZ, no zone awareness) deployments. When present, `mode` and
   * the relevant fields have already passed constructor validation.
   *
   * Multi-AZ–related primitives (ZoneTopology, placement strategies, etc.)
   * read this directly. Most callers should consult ZoneTopology instead.
   */
  readonly topology?: TopologyConfig;

  private readonly seedHealthEnabled: boolean;
  private readonly healthCheckIntervalMs: number;
  private readonly maxFailures: number;
  private readonly failureTimeout: number;

  constructor(
    seedNodes: (string | Omit<SeedNodeInfo, 'health'>)[] = [],
    joinTimeout: number = BOOTSTRAP_DEFAULTS.joinTimeout,
    gossipInterval: number = BOOTSTRAP_DEFAULTS.gossipInterval,
    enableLogging = false,
    failureDetector: FailureDetectorOptions = {},
    keyManager: KeyManagerOptions = {},
    lifecycle: LifecycleOptions = {},
    seedHealthOptions: { enabled?: boolean; healthCheckInterval?: number; maxFailures?: number; failureTimeout?: number; } = {},
    topology?: TopologyConfig
  ) {
    super();

    this.joinTimeout = joinTimeout;
    this.gossipInterval = gossipInterval;
    this.enableLogging = enableLogging;
    this.failureDetector = failureDetector;
    this.keyManager = keyManager;
    this.lifecycle = lifecycle;

    // Validate and normalize topology config
    this.topology = topology !== undefined
      ? BootstrapConfig.validateTopology(topology, enableLogging)
      : undefined;

    // Seed health settings
    this.seedHealthEnabled = seedHealthOptions.enabled !== false;
    this.healthCheckIntervalMs = seedHealthOptions.healthCheckInterval || 30000;
    this.maxFailures = seedHealthOptions.maxFailures || 3;
    this.failureTimeout = seedHealthOptions.failureTimeout || 60000;

    // Process seed nodes
    this.processSeedNodes(seedNodes);
  }

  /**
   * Validate a topology config block. Returns a normalized copy with
   * defaults filled in. Throws when configuration is internally
   * inconsistent (e.g., multi-AZ without `localZone`).
   */
  private static validateTopology(
    topology: TopologyConfig,
    _enableLogging: boolean
  ): TopologyConfig {
    if (topology.mode !== 'single-az' && topology.mode !== 'multi-az') {
      throw new Error(
        `BootstrapConfig.topology.mode must be 'single-az' or 'multi-az' (got: ${String(topology.mode)})`
      );
    }

    if (topology.mode === 'single-az') {
      // Single-AZ accepts no other fields meaningfully; pass through unchanged.
      return { ...topology };
    }

    // multi-az: enforce required fields
    if (!topology.localZone || topology.localZone.length === 0) {
      throw new Error(
        "BootstrapConfig.topology.localZone is required when mode === 'multi-az'"
      );
    }
    if (!topology.expectedZones || topology.expectedZones.length === 0) {
      throw new Error(
        "BootstrapConfig.topology.expectedZones is required when mode === 'multi-az'"
      );
    }
    if (!topology.expectedZones.includes(topology.localZone)) {
      throw new Error(
        `BootstrapConfig.topology.localZone '${topology.localZone}' must appear in expectedZones [${topology.expectedZones.join(', ')}]`
      );
    }
    if (topology.expectedZones.length < 2) {
      throw new Error(
        "BootstrapConfig.topology.expectedZones must list at least 2 zones when mode === 'multi-az'"
      );
    }
    // Reject duplicates in expectedZones
    const uniqueZones = new Set(topology.expectedZones);
    if (uniqueZones.size !== topology.expectedZones.length) {
      throw new Error(
        `BootstrapConfig.topology.expectedZones contains duplicates: [${topology.expectedZones.join(', ')}]`
      );
    }
    // NOTE: 2-AZ deployments cannot tolerate a single AZ failure without
    // losing quorum. Use 3+ AZs in production. This was previously a
    // console.warn; callers should check expectedZones.length themselves.

    const defaultMinZones = Math.floor(topology.expectedZones.length / 2) + 1;
    const minZonesForQuorum = topology.minZonesForQuorum ?? defaultMinZones;
    if (minZonesForQuorum < 1 || minZonesForQuorum > topology.expectedZones.length) {
      throw new Error(
        `BootstrapConfig.topology.minZonesForQuorum (${minZonesForQuorum}) must be between 1 and ${topology.expectedZones.length}`
      );
    }

    return {
      mode: 'multi-az',
      localZone: topology.localZone,
      expectedZones: [...topology.expectedZones],
      minZonesForQuorum,
      allowExtraZones: topology.allowExtraZones ?? false,
    };
  }

  static create(options: Partial<BootstrapOptions> = {}): BootstrapConfig {
    return new BootstrapConfig(
      options.seedNodes || [],
      options.joinTimeout || BOOTSTRAP_DEFAULTS.joinTimeout,
      options.gossipInterval || BOOTSTRAP_DEFAULTS.gossipInterval,
      options.enableLogging || false,
      options.failureDetector || {},
      options.keyManager || {},
      options.lifecycle || {},
      options.seedHealth || {},
      options.topology
    );
  }

  /**
   * Convert string array to structured seed format
   */
  static fromStringArray(seeds: string[]): Omit<SeedNodeInfo, 'health'>[] {
    return seeds.map((seedStr, index) => {
      const [address, portStr] = seedStr.includes(':') ? seedStr.split(':') : [seedStr, '8080'];
      return {
        id: `seed-${address}-${index}`,
        address: address!,
        port: parseInt(portStr!, 10),
        priority: 100 - index, // Earlier seeds get higher priority
        isPermanent: true,
        metadata: { source: 'string-array' }
      };
    });
  }

  /**
   * Process mixed seed node input (strings or objects)
   */
  private processSeedNodes(seedNodes: (string | Omit<SeedNodeInfo, 'health'>)[]): void {
    seedNodes.forEach((seed, index) => {
      if (typeof seed === 'string') {
        // Convert string to structured format
        const hasPort = seed.includes(':');
        const [address, portStr] = hasPort ? seed.split(':') : [seed, '8080'];
        this.addSeed({
          id: `seed-${address}-${index}`,
          address: address!,
          port: parseInt(portStr!, 10),
          priority: 100 - index, // Earlier seeds get higher priority
          isPermanent: true,
          metadata: { 
            source: 'string',
            originalFormat: hasPort ? 'address:port' : 'address'
          }
        });
      } else {
        // Already structured
        this.addSeed(seed);
      }
    });
  }

  /**
   * Add a seed node
   */
  addSeed(seedInfo: Omit<SeedNodeInfo, 'health'>): void {
    const seed: SeedNodeInfo = {
      ...seedInfo,
      health: {
        isAvailable: true,
        lastSeen: Date.now(),
        failures: 0
      }
    };

    this.seeds.set(seed.id, seed);
    this.emit('seed-added', { seed });
  }

  /**
   * Add structured seed node (alias for addSeed)
   */
  addStructuredSeed(seedInfo: Omit<SeedNodeInfo, 'health'>): void {
    this.addSeed(seedInfo);
  }

  /**
   * Add seed node (supports both string and object)
   */
  addSeedNode(seed: string | Omit<SeedNodeInfo, 'health'>): void {
    if (typeof seed === 'string') {
      const hasPort = seed.includes(':');
      const [address, portStr] = hasPort ? seed.split(':') : [seed, '8080'];
      this.addSeed({
        id: `seed-${address}-${Date.now()}`,
        address: address!,
        port: parseInt(portStr!, 10),
        priority: 50,
        isPermanent: true,
        metadata: { 
          source: 'added-string',
          originalFormat: hasPort ? 'address:port' : 'address'
        }
      });
    } else {
      this.addSeed(seed);
    }
  }

  /**
   * Remove a seed node
   */
  removeSeed(seedId: string): boolean {
    const removed = this.seeds.delete(seedId);
    if (removed) {
      this.emit('seed-removed', { seedId });
    }
    return removed;
  }

  /**
   * Get all seed nodes
   */
  getAllSeeds(): SeedNodeInfo[] {
    return Array.from(this.seeds.values());
  }

  /**
   * Get structured seeds (alias for getAllSeeds)
   */
  getStructuredSeeds(): SeedNodeInfo[] {
    return this.getAllSeeds();
  }

  /**
   * Get available seed nodes ordered by priority
   */
  getAvailableSeeds(): SeedNodeInfo[] {
    return Array.from(this.seeds.values())
      .filter(seed => seed.health.isAvailable && seed.priority > 0)
      .sort((a, b) => b.priority - a.priority);
  }

  /**
   * Get permanent seed nodes only
   */
  getPermanentSeeds(): SeedNodeInfo[] {
    return this.getAllSeeds().filter(seed => seed.isPermanent);
  }

  /**
   * Get bootstrap seeds (mix of permanent and best temporary)
   */
  getBootstrapSeeds(): SeedNodeInfo[] {
    const permanent = this.getPermanentSeeds().filter(s => s.health.isAvailable);
    const temporary = this.getAllSeeds()
      .filter(s => !s.isPermanent && s.health.isAvailable && s.priority > 0)
      .sort((a, b) => b.priority - a.priority)
      .slice(0, 3);

    const sortedPermanent = permanent.sort((a, b) => b.priority - a.priority);
    return [...sortedPermanent, ...temporary];
  }

  /**
   * Get seed nodes as string array (for compatibility)
   */
  getSeedNodes(): string[] {
    return this.getAvailableSeeds()
      .map(seed => {
        // If original format was bare address (no port), return bare address
        if (seed.metadata?.originalFormat === 'address') {
          return seed.address;
        }
        return `${seed.address}:${seed.port}`;
      });
  }

  /**
   * Mark a seed as successful
   */
  markSeedSuccess(seedId: string): void {
    const seed = this.seeds.get(seedId);
    if (seed) {
      seed.health.isAvailable = true;
      seed.health.lastSeen = Date.now();
      seed.health.failures = 0;
      delete seed.health.lastFailure;
      delete seed.health.error;
      this.emit('seed-success', { seed });
    }
  }

  /**
   * Mark a seed as failed
   */
  markSeedFailure(seedId: string, error?: Error): void {
    const seed = this.seeds.get(seedId);
    if (seed) {
      seed.health.failures++;
      seed.health.lastFailure = Date.now();
      seed.health.error = error?.message;

      if (seed.health.failures >= this.maxFailures) {
        seed.health.isAvailable = false;
        this.emit('seed-failed', { seed, error });
      }
    }
  }

  /**
   * Start health monitoring
   */
  startHealthMonitoring(): void {
    if (!this.seedHealthEnabled || this.healthCheckInterval) return;

    this.healthCheckInterval = setInterval(() => {
      this.performHealthCheck();
    }, this.healthCheckIntervalMs);

    this.healthCheckInterval.unref();
  }

  /**
   * Stop health monitoring
   */
  stopHealthMonitoring(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = undefined;
    }
  }

  /**
   * Get seed health status
   */
  getHealthStatus() {
    const seeds = this.getAllSeeds();
    return {
      totalSeeds: seeds.length,
      availableSeeds: seeds.filter(s => s.health.isAvailable).length,
      failedSeeds: seeds.filter(s => !s.health.isAvailable).length,
      seedDetails: seeds.map(s => ({
        id: s.id,
        address: `${s.address}:${s.port}`,
        isAvailable: s.health.isAvailable,
        failures: s.health.failures,
        lastSeen: s.health.lastSeen,
        isPermanent: s.isPermanent,
        priority: s.priority
      }))
    };
  }

  /**
   * Perform health check cycle
   */
  private performHealthCheck(): void {
    const now = Date.now();
    for (const seed of this.seeds.values()) {
      // Auto-recover seeds that have been down long enough
      if (!seed.health.isAvailable && 
          seed.health.lastFailure && 
          (now - seed.health.lastFailure) > this.failureTimeout) {
        
        seed.health.isAvailable = true;
        seed.health.failures = 0;
        delete seed.health.lastFailure;
        delete seed.health.error;
        this.emit('seed-recovered', { seed });
      }
    }
  }
}
