import { EventEmitter } from 'events';
import { LeaderElection, LeaderElectionConfig } from './LeaderElection';
import { DistributedLock } from './DistributedLock';
import { ResourceRouter } from '../../routing/ResourceRouter';
import { RouteTarget } from '../../routing/types';
import { LifecycleAware } from '../../common/LifecycleAware';
import { StaleLeaderError } from '../../common/errors';
import { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';

export interface ClusterLeaderElectionConfig extends LeaderElectionConfig {
  /**
   * Optional metrics registry. When provided, the election emits:
   *   - `leader_election.elected.count{group}` — counter, on each `elected`.
   *   - `leader_election.deposed.count{group}` — counter, on each `deposed`.
   * Mirrors the optional-registry pattern from FailureDetector.
   */
  metrics?: MetricsRegistry;
  /**
   * Whether this election manages the lifecycle of the `ResourceRouter`
   * passed to its constructor.
   *
   * - `true` (default): `start()` calls `router.start()` and `stop()` calls
   *   `router.stop()`. Correct when the caller constructs a dedicated router
   *   for this election.
   * - `false`: `start()`/`stop()` leave the router alone. Required when the
   *   router is shared across multiple elections or with other primitives —
   *   e.g. every election produced by `Cluster.election(groupId)` shares the
   *   facade's router. Without this, the first election to `stop()` tears the
   *   router down under its siblings, who keep running with a dead router and
   *   silently lose their leases on shutdown.
   *
   * Mirrors `DistributedSession`'s `ownsRouter` convention.
   */
  ownsRouter?: boolean;
}

export class ClusterLeaderElection extends EventEmitter implements LifecycleAware {
  private readonly groupId: string;
  private readonly nodeId: string;
  private readonly lock: DistributedLock;
  private readonly router: ResourceRouter;
  private readonly _election: LeaderElection;
  private readonly _ownsRouter: boolean;
  private readonly _metrics: MetricsRegistry | null;
  private _started = false;

  constructor(
    groupId: string,
    nodeId: string,
    lock: DistributedLock,
    router: ResourceRouter,
    config?: ClusterLeaderElectionConfig
  ) {
    super();
    this.groupId = groupId;
    this.nodeId = nodeId;
    this.lock = lock;
    this.router = router;
    this._ownsRouter = config?.ownsRouter ?? true;
    this._metrics = config?.metrics ?? null;
    this._election = new LeaderElection(groupId, nodeId, lock, config);

    this._election.on('elected', () => {
      this.router.claim(`election:${this.groupId}`, { metadata: { nodeId: this.nodeId } }).catch((_err: unknown) => {
        // Best-effort: route registration after election win — leader
        // functionality works without it; routing queries will miss
        // the leader until the next successful claim.
      });
      this._metrics?.counter('leader_election.elected.count', { group: this.groupId }).inc();
      this.emit('elected');
      this.emit('leader-changed', this.nodeId);
    });

    this._election.on('deposed', () => {
      this.router.release(`election:${this.groupId}`).catch((_err: unknown) => {
        // Best-effort: route release after deposition — stale route
        // entry will be overwritten by the next leader's claim.
      });
      this._metrics?.counter('leader_election.deposed.count', { group: this.groupId }).inc();
      this.emit('deposed');
      this.emit('leader-changed', null);
    });
  }

  isStarted(): boolean {
    return this._started;
  }

  async start(): Promise<void> {
    if (this._started) return;
    this._started = true;
    if (this._ownsRouter) {
      await this.router.start();
    }
    await this._election.start();
  }

  async stop(): Promise<void> {
    if (!this._started) return;
    this._started = false;
    await this._election.stop();
    // Always release this election's namespaced claim — the router may be
    // shared with siblings and cannot itself release per-election state.
    await this.router.release(`election:${this.groupId}`).catch((_err: unknown) => {
      // Best-effort: route release during shutdown — the router may
      // already be stopping; stale entry expires naturally.
    });
    if (this._ownsRouter) {
      await this.router.stop();
    }
  }

  isLeader(): boolean {
    return this._election.isLeader();
  }

  async getLeaderRoute(): Promise<RouteTarget | null> {
    return this.router.route(`election:${this.groupId}`);
  }

  getLeaderId(): string | null {
    return this._election.getLeaderId();
  }

  /**
   * Fencing token of the currently-held lease, treated as the leader's
   * epoch. Strictly monotonic per group across the lifetime of the cluster
   * (subject to the persistence guarantees of the underlying registry).
   *
   * Throws if this node is not leader.
   */
  currentEpoch(): bigint {
    return this._election.currentEpoch();
  }

  /**
   * Run leader-only work `fn`, passing the current `epoch`. After `fn`
   * resolves, re-read the underlying lock's fencing token and throw
   * `StaleLeaderError` if it has changed (i.e., the lease was lost and
   * re-acquired — possibly by another node — while `fn` was running). The
   * caller must abort any side-effects in that case.
   *
   * Note: `guard` does NOT cancel `fn` mid-flight. It checks at the boundary.
   * For long-running side-effects, use the epoch-as-fencing-token directly
   * with a downstream acceptance gate (see `LockHandle.fencingToken`).
   */
  async guard<T>(fn: (epoch: bigint) => Promise<T>): Promise<T> {
    const heldEpoch = this.currentEpoch();
    const result = await fn(heldEpoch);

    // Re-check after `fn` completes. The leader's currently-held handle (if
    // any) is the local source of truth: if its token differs from the one
    // we captured at entry, our lease was lost (and possibly re-acquired by
    // someone else) during execution.
    const stillHeld = this._election.getCurrentHandle();
    if (stillHeld === null) {
      throw new StaleLeaderError(this.groupId, heldEpoch, null);
    }
    if (stillHeld.fencingToken !== heldEpoch) {
      throw new StaleLeaderError(this.groupId, heldEpoch, stillHeld.fencingToken);
    }
    // Belt-and-braces: also check the registry-side fencing token.
    // If a remote node took over and bumped the counter while our local
    // renewal cycle hasn't yet noticed, the registry token will be larger.
    const registryToken = this.lock.getCurrentFencingToken(`election:${this.groupId}`);
    if (registryToken > heldEpoch) {
      throw new StaleLeaderError(this.groupId, heldEpoch, registryToken);
    }
    return result;
  }
}
