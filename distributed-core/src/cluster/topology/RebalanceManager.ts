// RebalanceManager — DC-4.1 path (a) first cut.
//
// Single named orchestrator that owns the rebalance loop end-to-end. Composes
// the existing primitives (`ResourceTopologyManager`, `RebalancePolicy`,
// `AutoReclaimPolicy`) under one lifecycle so consuming projects (notably
// `websocket-gateway`) have one constructor + one event surface to integrate
// against rather than wiring three components separately.
//
// Scope of this first cut (intentional, see §1 of docs/ROADMAP.md):
//   - lifecycle: start() / stop() / isStarted() (LifecycleAware contract).
//   - triggers: ClusterManager `member-joined` / `member-left`, an interval
//     timer (configurable, 0 disables), and explicit `rebalanceNow()`.
//   - consumes `topology:optimization-recommendations` from
//     ResourceTopologyManager and converts it into a rebalance trigger.
//   - emits `ownership:gained` / `ownership:lost` on top of the existing
//     `resource:migrated` flow from ResourceRegistry (closes DC-4.3).
//
// What this does NOT do (folded into later DC-4.1 work):
//   - partition-safety integration test (DC-4.4).
//   - examples/room-ownership/ worked example.
//   - migration of existing consumers off RebalancePolicy + AutoReclaimPolicy
//     direct wiring.
//
// Backwards compatibility: RebalancePolicy and AutoReclaimPolicy continue to
// work standalone. RebalanceManager is purely additive.

import { EventEmitter } from 'events';
import { ClusterManager } from '../ClusterManager';
import { ResourceRouter } from '../../routing/ResourceRouter';
import {
  RebalancePolicy,
  RebalancePolicyConfig,
} from '../../routing/RebalancePolicy';
import {
  AutoReclaimPolicy,
  AutoReclaimPolicyConfig,
} from '../../routing/AutoReclaimPolicy';
import { ResourceRegistry } from '../resources/ResourceRegistry';
import { ResourceMetadata } from '../resources/types';
import { ResourceTopologyManager } from './ResourceTopologyManager';
import { LifecycleAware } from '../../common/LifecycleAware';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';

/**
 * Reasons surfaced on `rebalance:triggered` so observers can distinguish
 * scheduled passes from explicit / membership-driven ones.
 */
export type RebalanceReason =
  | 'manual'
  | 'member-joined'
  | 'member-left'
  | 'interval'
  | 'topology-recommendation';

/**
 * Configuration for the RebalanceManager.
 *
 * `autoRebalanceIntervalMs` — interval (ms) for the manager's own timer. The
 * interval is independent of the underlying `RebalancePolicy.periodicTrigger`
 * (that one stays available for direct callers). 0 disables the timer.
 *
 * `rebalancePolicy` / `autoReclaimPolicy` — config passed to the underlying
 * policies. If you supply pre-constructed instances via `policies`, these are
 * ignored.
 *
 * `policies` — optional escape hatch for advanced wiring (e.g. test injection,
 * sharing one policy across managers). When provided, the manager does NOT
 * own the policy lifecycle; the caller must start/stop them.
 *
 * `topologyManager` — optional. When supplied, the manager subscribes to its
 * `topology:optimization-recommendations` event and treats every emission as
 * a rebalance trigger. Lifecycle of the topology manager is the caller's
 * responsibility (it has heavier dependencies).
 */
export interface RebalanceManagerConfig {
  autoRebalanceIntervalMs?: number;
  rebalancePolicy?: RebalancePolicyConfig;
  autoReclaimPolicy?: AutoReclaimPolicyConfig;
  policies?: {
    rebalance?: RebalancePolicy;
    autoReclaim?: AutoReclaimPolicy;
  };
  topologyManager?: ResourceTopologyManager;
  /**
   * Optional ResourceRegistry. When supplied, the manager listens for
   * `resource:migrated` and emits `ownership:gained` / `ownership:lost` for
   * the local node. Without it, those events do not fire — direct callers
   * who only need orchestration (no ownership delta events) can omit it.
   */
  resourceRegistry?: ResourceRegistry;
  /**
   * Optional metrics registry. When provided, the manager records:
   *   - `rebalance.triggered.count{reason}` — counter, one increment per
   *     `rebalanceNow()` invocation while started.
   *   - `rebalance.duration_ms{reason}` — histogram, observed on every
   *     dispatched trigger (best-effort wall-time, not the underlying
   *     policy's evaluation latency).
   * Mirrors the optional-registry pattern from FailureDetector / ResourceRouter.
   */
  metrics?: MetricsRegistry;
}

/**
 * Payload for ownership transition events. `previousOwnerId` may be null if
 * the manager has not yet observed an owner for the resource (first
 * migration after start, or remote-only history).
 */
export interface OwnershipChangePayload {
  resourceId: string;
  resourceType: string;
  newOwnerId: string;
  previousOwnerId: string | null;
  timestamp: number;
}

/**
 * Options accepted by {@link RebalanceManager.start}.
 *
 * `seedOwnership` controls whether the manager pre-populates its
 * `ownerCache` from a wired source at start-time, so the very first
 * observed migration can compare against an accurate previous owner.
 *
 * Trade-off:
 *   - `seedOwnership: false` (default) — the cache is built lazily as
 *     `resource:claimed` / `resource:transferred` / `resource:migrated`
 *     events fire. Cheap startup; `previousOwnerId` is `null` on the
 *     first observation per resource (current behaviour).
 *   - `seedOwnership: true` — the manager walks the wired source at
 *     start-time (preferring `ResourceRegistry` if supplied, else falling
 *     back to `ResourceRouter.getAllResources()`) and seeds
 *     `ownerCache` before any subscriptions fire. The first observed
 *     migration then has `previousOwnerId` populated, at the cost of an
 *     O(n) start-up walk where n = registry size.
 *
 * The seeded state should be equivalent to the ownership picture that
 * `cluster.snapshot().ownership` produces — both walk
 * `registry.getAllKnownEntities()` (or the resource-typed subset).
 */
export interface RebalanceManagerStartOptions {
  /**
   * When `true`, walk the wired registry / router at start-time and
   * populate `ownerCache`. Default: `false`.
   */
  seedOwnership?: boolean;
}

/**
 * RebalanceManager — orchestrator for cluster-wide resource rebalancing.
 *
 * Lifecycle:
 *   - construct with router + cluster + (optional) config.
 *   - call `start()` to begin orchestration. start() is idempotent.
 *   - call `rebalanceNow(reason?)` for explicit passes.
 *   - call `stop()` to unwire all listeners and clear timers.
 *
 * Events:
 *   `rebalance:triggered` — a rebalance pass was kicked off
 *      payload: { reason: RebalanceReason }
 *   `rebalance:completed` — a rebalance pass finished (best-effort; the
 *      underlying policy emits its own `rebalance:evaluated` for granular
 *      results, which this manager re-emits unchanged)
 *      payload: { reason: RebalanceReason, durationMs: number }
 *   `ownership:gained` — the local node became owner of a resource
 *      payload: OwnershipChangePayload
 *   `ownership:lost`   — the local node was the owner and now is not
 *      payload: OwnershipChangePayload
 *
 * The manager also re-emits the underlying policies' events untouched
 * (`rebalance:scheduled`, `rebalance:evaluated`, `rebalance:transferred`,
 * `rebalance:skipped`, `rebalance:failed`, `reclaim:*`) so callers get a
 * single subscription point.
 */
export class RebalanceManager extends EventEmitter implements LifecycleAware {
  private readonly router: ResourceRouter;
  private readonly cluster: ClusterManager;
  private readonly autoRebalanceIntervalMs: number;
  private readonly resourceRegistry: ResourceRegistry | null;
  private readonly topologyManager: ResourceTopologyManager | null;
  private readonly metrics: MetricsRegistry | null;

  private readonly rebalancePolicy: RebalancePolicy;
  private readonly autoReclaimPolicy: AutoReclaimPolicy;
  /** True when the manager owns the lifecycle of the policies (and must stop them). */
  private readonly ownsPolicies: boolean;

  private started = false;
  private intervalTimer: NodeJS.Timeout | null = null;

  /**
   * Cache of `resourceId -> ownerNodeId` used to compute ownership deltas
   * when `resource:migrated` fires. Populated lazily — we treat the first
   * observation of a resource as a baseline (no event fires) UNLESS the
   * baseline already shows local ownership transition.
   */
  private readonly ownerCache = new Map<string, string>();

  // Bound handlers stored as members so start/stop can add/remove the same
  // function reference. Mirrors the pattern used by ClusterTopologyManager
  // (audit fix H1) and AutoReclaimPolicy.
  private readonly _onMemberJoined: () => void;
  private readonly _onMemberLeft: () => void;
  private readonly _onTopologyRecommendation: () => void;
  private readonly _onResourceMigrated: (
    resource: ResourceMetadata
  ) => void;
  private readonly _onResourceCreated: (
    resource: ResourceMetadata
  ) => void;
  // Router-event handlers — direct alternative when the consumer doesn't wire a
  // separate ResourceRegistry. Cover the same `_handleOwnership` cache logic.
  private readonly _onRouterClaimed: (handle: { resourceId: string; ownerNodeId: string; metadata?: Record<string, unknown> }) => void;
  private readonly _onRouterTransferred: (handle: { resourceId: string; ownerNodeId: string; metadata?: Record<string, unknown> }) => void;
  private readonly _onRouterReleased: (handle: { resourceId: string; ownerNodeId: string }) => void;

  // Re-emit forwarders (one per source-event so refs stay stable).
  private readonly _forwarders: Array<{
    source: EventEmitter;
    event: string;
    handler: (...args: unknown[]) => void;
  }> = [];

  constructor(
    router: ResourceRouter,
    cluster: ClusterManager,
    config?: RebalanceManagerConfig
  ) {
    super();
    this.router = router;
    this.cluster = cluster;
    this.autoRebalanceIntervalMs = config?.autoRebalanceIntervalMs ?? 30_000;
    this.resourceRegistry = config?.resourceRegistry ?? null;
    this.topologyManager = config?.topologyManager ?? null;
    this.metrics = config?.metrics ?? null;

    if (config?.policies?.rebalance !== undefined) {
      this.rebalancePolicy = config.policies.rebalance;
    } else {
      this.rebalancePolicy = new RebalancePolicy(
        router,
        config?.rebalancePolicy
      );
    }
    if (config?.policies?.autoReclaim !== undefined) {
      this.autoReclaimPolicy = config.policies.autoReclaim;
    } else {
      this.autoReclaimPolicy = new AutoReclaimPolicy(
        router,
        config?.autoReclaimPolicy
      );
    }
    this.ownsPolicies = config?.policies === undefined;

    this._onMemberJoined = () => {
      void this.rebalanceNow('member-joined');
    };
    this._onMemberLeft = () => {
      // AutoReclaimPolicy already re-claims orphans via resource:orphaned.
      // We additionally trigger a rebalance pass to redistribute load.
      void this.rebalanceNow('member-left');
    };
    this._onTopologyRecommendation = () => {
      void this.rebalanceNow('topology-recommendation');
    };
    this._onResourceMigrated = (resource: ResourceMetadata) =>
      this._handleResourceMigrated(resource);
    // resource:created flows through the same handler so AutoReclaim's
    // claim-based reclaim path (CREATE on the new owner) fires
    // ownership:gained on first observation. The cache compares
    // previousOwnerId === null vs new === local, which is exactly the
    // "we just took ownership of this orphan" case websocket-gateway
    // hydrates presence on.
    this._onResourceCreated = (resource: ResourceMetadata) =>
      this._handleResourceMigrated(resource);

    // Router-event handlers. Adapt {resourceId, ownerNodeId} into the same
    // ownership-cache flow. resource:claimed and resource:transferred are
    // ownership-creating / ownership-changing; resource:released drops cache
    // entries so a future re-claim is treated as first-observation.
    this._onRouterClaimed = (handle) => {
      this._handleOwnership(
        handle.resourceId,
        handle.ownerNodeId,
        ((handle.metadata as { resourceType?: string } | undefined)?.resourceType) ?? 'resource',
      );
    };
    this._onRouterTransferred = (handle) => {
      this._handleOwnership(
        handle.resourceId,
        handle.ownerNodeId,
        ((handle.metadata as { resourceType?: string } | undefined)?.resourceType) ?? 'resource',
      );
    };
    this._onRouterReleased = (handle) => {
      this.ownerCache.delete(handle.resourceId);
    };
  }

  isStarted(): boolean {
    return this.started;
  }

  async start(options?: RebalanceManagerStartOptions): Promise<void> {
    if (this.started) return;
    this.started = true;

    // Optional ownership seeding (M11). When requested, pre-populate the
    // owner cache from the wired source BEFORE any subscriptions fire so
    // the first observed migration has an accurate `previousOwnerId`.
    // Trade-off: O(n) start-up cost where n = registry size; default
    // `false` preserves the historical lazy-build behaviour.
    if (options?.seedOwnership === true) {
      this._seedOwnerCache();
    }

    // Bring the underlying policies up first so they are ready to handle the
    // events we trigger below. If an external caller supplied them, we trust
    // they have managed (or will manage) their own lifecycle.
    if (this.ownsPolicies) {
      await this.rebalancePolicy.start();
      await this.autoReclaimPolicy.start();
    }

    // Wire up forwarders so subscribers to RebalanceManager get the policies'
    // events without having to subscribe to each policy directly.
    this._forwardEvents(this.rebalancePolicy, [
      'rebalance:scheduled',
      'rebalance:evaluated',
      'rebalance:transferred',
      'rebalance:skipped',
      'rebalance:failed',
    ]);
    this._forwardEvents(this.autoReclaimPolicy, [
      'reclaim:attempted',
      'reclaim:skipped',
      'reclaim:succeeded',
      'reclaim:failed',
    ]);

    // Membership-change triggers.
    this.cluster.on('member-joined', this._onMemberJoined);
    this.cluster.on('member-left', this._onMemberLeft);

    // Topology-recommendation trigger (optional).
    if (this.topologyManager !== null) {
      this.topologyManager.on(
        'topology:optimization-recommendations',
        this._onTopologyRecommendation
      );
    }

    // Ownership-delta events from ResourceRegistry (optional).
    if (this.resourceRegistry !== null) {
      this.resourceRegistry.on(
        'resource:migrated',
        this._onResourceMigrated
      );
      this.resourceRegistry.on(
        'resource:created',
        this._onResourceCreated
      );
    }

    // Direct router subscription — covers the common case where the consumer
    // does not wire a separate ResourceRegistry. Idempotent with the
    // ResourceRegistry path above; the cache compare in _handleOwnership
    // ensures only one ownership:* event fires per genuine transition.
    this.router.on('resource:claimed', this._onRouterClaimed);
    this.router.on('resource:transferred', this._onRouterTransferred);
    this.router.on('resource:released', this._onRouterReleased);

    // Periodic timer.
    if (this.autoRebalanceIntervalMs > 0) {
      this.intervalTimer = setInterval(() => {
        void this.rebalanceNow('interval');
      }, this.autoRebalanceIntervalMs);
      this.intervalTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    if (this.intervalTimer !== null) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }

    this.cluster.off('member-joined', this._onMemberJoined);
    this.cluster.off('member-left', this._onMemberLeft);

    if (this.topologyManager !== null) {
      this.topologyManager.off(
        'topology:optimization-recommendations',
        this._onTopologyRecommendation
      );
    }

    if (this.resourceRegistry !== null) {
      this.resourceRegistry.off(
        'resource:migrated',
        this._onResourceMigrated
      );
      this.resourceRegistry.off(
        'resource:created',
        this._onResourceCreated
      );
    }

    this.router.off('resource:claimed', this._onRouterClaimed);
    this.router.off('resource:transferred', this._onRouterTransferred);
    this.router.off('resource:released', this._onRouterReleased);

    // Tear down forwarders.
    for (const f of this._forwarders) {
      f.source.off(f.event, f.handler);
    }
    this._forwarders.length = 0;

    if (this.ownsPolicies) {
      await this.rebalancePolicy.stop();
      await this.autoReclaimPolicy.stop();
    }

    this.ownerCache.clear();
  }

  /**
   * Trigger a rebalance pass synchronously (the underlying RebalancePolicy
   * still applies its own jitter / dampening / threshold gates, so this is
   * a "request" rather than a guaranteed transfer).
   *
   * Returns once the manager has dispatched the trigger; it does NOT wait
   * for the underlying policy's evaluation to complete. Subscribe to
   * `rebalance:evaluated` (re-emitted from the policy) for completion
   * signal.
   *
   * @param reason — for observability. Defaults to 'manual'.
   */
  async rebalanceNow(reason: RebalanceReason = 'manual'): Promise<void> {
    if (!this.started) return;
    const startedAt = Date.now();
    this.emit('rebalance:triggered', { reason });
    this.metrics?.counter('rebalance.triggered.count', { reason }).inc();

    // The underlying RebalancePolicy is event-driven via its trigger config,
    // but it does not expose a public "run now" entry point. To request an
    // immediate evaluation we synthesize the same internal scheduling path
    // by emitting on the cluster the policy is already subscribed to is too
    // brittle (depends on the policy's configured trigger), so instead we
    // call the documented internal entry point directly.
    //
    // RebalancePolicy._scheduleRebalance is private, but the public lifecycle
    // semantics intentionally allow callers (this manager is the canonical
    // one) to drive an out-of-band evaluation. We invoke it through a
    // bracket-access cast.
    //
    // (The corresponding ResourceRouter.cluster access in
    // RebalancePolicy._getCluster has been replaced with the public
    // ResourceRouter.getCluster() getter — see M8 in the 2026-04-27 audit.)
    const internal = this.rebalancePolicy as unknown as {
      _scheduleRebalance?: () => void;
    };
    if (typeof internal._scheduleRebalance === 'function') {
      internal._scheduleRebalance();
    }

    const durationMs = Date.now() - startedAt;
    this.emit('rebalance:completed', {
      reason,
      durationMs,
    });
    this.metrics?.histogram('rebalance.duration_ms', { reason }).observe(durationMs);
  }

  /**
   * Expose the underlying rebalance policy for advanced callers (tests,
   * direct event subscription). Treat as read-only.
   */
  getRebalancePolicy(): RebalancePolicy {
    return this.rebalancePolicy;
  }

  /**
   * Expose the underlying auto-reclaim policy for advanced callers.
   */
  getAutoReclaimPolicy(): AutoReclaimPolicy {
    return this.autoReclaimPolicy;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Walk the wired source and pre-populate `ownerCache` with the current
   * ownership picture. Prefers `ResourceRegistry.getAllResources()` when a
   * `resourceRegistry` was supplied (the higher-level resource view);
   * otherwise falls back to `ResourceRouter.getAllResources()` (every
   * router-known handle, regardless of resource-type metadata).
   *
   * Equivalent to the ownership view produced by `cluster.snapshot()` —
   * both ultimately read `registry.getAllKnownEntities()`.
   */
  private _seedOwnerCache(): void {
    if (this.resourceRegistry !== null) {
      for (const resource of this.resourceRegistry.getAllResources()) {
        if (resource.nodeId) {
          this.ownerCache.set(resource.resourceId, resource.nodeId);
        }
      }
      return;
    }
    for (const handle of this.router.getAllResources()) {
      if (handle.ownerNodeId) {
        this.ownerCache.set(handle.resourceId, handle.ownerNodeId);
      }
    }
  }

  private _forwardEvents(source: EventEmitter, events: string[]): void {
    for (const event of events) {
      const handler = (...args: unknown[]) => {
        this.emit(event, ...args);
      };
      source.on(event, handler);
      this._forwarders.push({ source, event, handler });
    }
  }

  /**
   * Handle a `resource:migrated` event from ResourceRegistry. Compares the
   * new owner against the previously-cached owner; emits ownership:gained /
   * ownership:lost when the local node crosses the ownership boundary.
   *
   * If we have no cached owner (first observation), we prime the cache and
   * fire ownership:gained when the new owner is local — this catches the
   * "we became owner via migration before we'd seen the resource" case.
   * No event fires for first-observation remote ownership; that's not an
   * ownership transition from our perspective.
   */
  private _handleResourceMigrated(resource: ResourceMetadata): void {
    this._handleOwnership(resource.resourceId, resource.nodeId, resource.resourceType);
  }

  private _handleOwnership(
    resourceId: string,
    newOwnerId: string,
    resourceType: string,
  ): void {
    const localNodeId = this.router.nodeId;
    const previousOwnerId = this.ownerCache.get(resourceId) ?? null;

    // Update cache before emitting so re-entrant handlers see consistent state.
    this.ownerCache.set(resourceId, newOwnerId);

    // No-op: same owner (defensive — registry should not emit migrated for
    // identity transfers, but we don't trust upstream to guarantee that).
    if (previousOwnerId === newOwnerId) return;

    const payload: OwnershipChangePayload = {
      resourceId,
      resourceType,
      newOwnerId,
      previousOwnerId,
      timestamp: Date.now(),
    };

    if (newOwnerId === localNodeId && previousOwnerId !== localNodeId) {
      this.emit('ownership:gained', payload);
      return;
    }
    if (previousOwnerId === localNodeId && newOwnerId !== localNodeId) {
      this.emit('ownership:lost', payload);
      return;
    }
    // Otherwise: a remote-to-remote transition — not our concern here.
  }
}
