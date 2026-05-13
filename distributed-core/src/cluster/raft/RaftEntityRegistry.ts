import { randomUUID } from 'crypto';
import { EventEmitter } from 'eventemitter3';
import type {
  EntityRegistry,
  EntityRecord,
  EntityUpdate,
  EntitySnapshot,
  EntityWriteOptions,
} from '../entity/types';
import type { RaftCommand } from './types';
import {
  NotLeaderError,
  NoHealthyNodeInZoneError,
  ZoneTopologyMissingError,
  NotFreshEnoughError,
} from './errors';
import type { ZoneTopology } from '../topology/ZoneTopology';
import { BoundedStalenessReadProtocol } from './read/BoundedStalenessReadProtocol';
import {
  EntityAlreadyExistsError,
  EntityNotFoundError,
  NotOwnedByNodeError,
} from '../../common/errors';

/**
 * Minimal interface for the Raft state machine as consumed by
 * RaftEntityRegistry. Decouples the registry from the concrete
 * RaftStateMachine implementation so both can be built in parallel.
 */
export interface RaftStateMachineFacade {
  getEntity(entityId: string): EntityRecord | null;
  getEntityHost(entityId: string): string | null;
  getAllKnownEntities(): EntityRecord[];
  getLocalEntities(): EntityRecord[];
  getEntitiesByNode(nodeId: string): EntityRecord[];
  getEntitiesByPrefix(prefix: string): EntityRecord[];
  exportSnapshot(): EntitySnapshot;
  importSnapshot(snapshot: {
    lastIncludedIndex: number;
    lastIncludedTerm: number;
    state: EntitySnapshot;
    clusterConfig: { members: string[] };
    sessions: Record<string, unknown>;
  }): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
}

/**
 * Minimal interface for the RaftNode as consumed by RaftEntityRegistry.
 * Decouples the registry from the concrete RaftNode implementation.
 */
export interface RaftNodeFacade {
  start(): Promise<void>;
  stop(): Promise<void>;
  propose(command: RaftCommand, deadline?: number): Promise<{ index: number; result: unknown }>;
  proposeWithDedup(
    sessionId: string,
    sequenceNumber: number,
    command: RaftCommand,
  ): Promise<{ index: number; result: unknown }>;
  readIndex(): Promise<number>;
  isLeader(): boolean;
  getLeaderId(): string | null;
  getStateMachine(): RaftStateMachineFacade;
  // P5: bounded-staleness read accessors. Optional on the facade so legacy
  // RaftNodeFacade consumers don't break; readLocal() throws cleanly when
  // these are not available.
  getLastLeaderHeartbeatAtMs?(): number;
  getLastKnownLeaderCommit?(): number;
  getLastApplied?(): number;
}

/**
 * Options for {@link RaftEntityRegistry.readLocal} — the bounded-staleness
 * follower-read API (P5).
 */
export interface BoundedStalenessReadOptions {
  /**
   * Maximum staleness window. The local follower will refuse to serve
   * the read if its most recent leader heartbeat is older than this
   * many milliseconds.
   *
   * IMPORTANT: this is NOT a linearizability bound. It is a wall-clock
   * staleness contract. The read may return state that is up to
   * `maxStalenessMs` old.
   */
  maxStalenessMs: number;
  /**
   * On staleness violation, fall back to a linearizable leader read.
   * Defaults to `true`. Set `false` to receive a {@link NotFreshEnoughError}
   * instead of paying the leader round-trip — useful for callers that
   * prefer to surface a cached value or fail fast.
   */
  fallbackToLeader?: boolean;
}

/**
 * Optional RPC router for forwarding writes from followers to the leader.
 */
export interface RaftRpcRouter {
  forwardWrite(
    leaderId: string,
    req: {
      sessionId: string;
      sequenceNumber: number;
      update: EntityUpdate;
    },
  ): Promise<{
    success: boolean;
    errorCode?: string;
    leaderId?: string | null;
    error?: string;
  }>;
}

/**
 * RaftEntityRegistry -- EntityRegistry implementation backed by Raft consensus.
 *
 * Write operations are proposed through the Raft log to ensure linearizable
 * consensus across the cluster. Read operations are served directly from the
 * local state machine (which is kept in sync via Raft log replication).
 *
 * When this node is not the leader, write operations are forwarded to the
 * current leader via the optional `rpcRouter`. If no router is provided,
 * writes on a follower throw `NotLeaderError`.
 *
 * `applyRemoteUpdate()` routes updates through the Raft log (used by
 * DistributedLock's fencing-token sidecar). `getUpdatesAfter()` returns
 * empty — the replicated log is the source of truth for sync.
 *
 * **Read consistency:** Sync read methods (`getEntity()`, etc.) always read
 * from the local state machine. On a follower this is eventually consistent
 * — the write path (all writes go through Raft) provides strong consistency.
 * The `staleReadsAllowed` config is plumbed for future use by an async
 * linearizable read API.
 */
export class RaftEntityRegistry extends EventEmitter implements EntityRegistry {
  private readonly sessionId: string;
  private sequenceNumber = 0;
  private isRunning = false;

  /** Event listeners registered on the state machine for cleanup on stop(). */
  private readonly smListeners = new Map<string, (record: EntityRecord) => void>();

  /**
   * Optional ZoneTopology reference. Required to call {@link transferToZone}.
   * Can be wired post-construction via {@link setZoneTopology}.
   */
  private zoneTopology: ZoneTopology | null = null;

  /** Bounded-staleness read protocol (P5) — stateless, instantiated once. */
  private readonly _boundedReadProtocol = new BoundedStalenessReadProtocol();

  constructor(
    private readonly nodeId: string,
    private readonly raftNode: RaftNodeFacade,
    private readonly rpcRouter?: RaftRpcRouter,
    private readonly staleReadsAllowed = false,
    zoneTopology?: ZoneTopology,
  ) {
    super();
    this.sessionId = randomUUID();
    this.zoneTopology = zoneTopology ?? null;
  }

  /**
   * Wire a ZoneTopology after construction. Useful for tests / harnesses
   * where the registry and topology are built independently.
   */
  setZoneTopology(topology: ZoneTopology): void {
    this.zoneTopology = topology;
  }

  // ---------------------------------------------------------------------------
  // Write operations
  // ---------------------------------------------------------------------------

  async proposeEntity(
    entityId: string,
    metadata?: Record<string, unknown>,
    options?: EntityWriteOptions,
  ): Promise<EntityRecord> {
    // Pre-check: fast-fail if the entity already exists locally.
    const existing = this.raftNode.getStateMachine().getEntity(entityId);
    if (existing) {
      throw new EntityAlreadyExistsError(entityId, existing.ownerNodeId);
    }

    const now = Date.now();
    const update: EntityUpdate = {
      entityId,
      ownerNodeId: this.nodeId,
      version: 0, // Will be set to log index by state machine
      timestamp: now,
      operation: 'CREATE',
      metadata,
      expiresAt: options?.ttlMs ? now + options.ttlMs : undefined,
    };

    await this.proposeUpdate(update);

    // After forwarding to the leader, the local state machine may not have
    // applied the entry yet (Raft replication is async). Poll briefly.
    const record = await this.waitForEntity(entityId, 2000);
    if (!record) {
      throw new Error(`Entity ${entityId} not found after proposal`);
    }
    return record;
  }

  async releaseEntity(entityId: string): Promise<void> {
    const existing = this.raftNode.getStateMachine().getEntity(entityId);
    if (!existing) return; // Idempotent: releasing a non-existent entity is a no-op

    if (existing.ownerNodeId !== this.nodeId) {
      throw new NotOwnedByNodeError(entityId, this.nodeId);
    }

    const update: EntityUpdate = {
      entityId,
      ownerNodeId: this.nodeId,
      version: 0,
      timestamp: Date.now(),
      operation: 'DELETE',
    };
    await this.proposeUpdate(update);
  }

  async updateEntity(
    entityId: string,
    metadata: Record<string, unknown>,
    options?: EntityWriteOptions,
  ): Promise<EntityRecord> {
    const existing = this.raftNode.getStateMachine().getEntity(entityId);
    if (!existing) {
      throw new EntityNotFoundError(entityId);
    }
    if (existing.ownerNodeId !== this.nodeId) {
      throw new NotOwnedByNodeError(entityId, this.nodeId);
    }

    const now = Date.now();
    const update: EntityUpdate = {
      entityId,
      ownerNodeId: this.nodeId,
      version: 0,
      timestamp: now,
      operation: 'UPDATE',
      metadata,
      expiresAt: options?.ttlMs ? now + options.ttlMs : undefined,
    };
    await this.proposeUpdate(update);

    const record = await this.waitForEntity(entityId, 2000);
    if (!record) {
      throw new EntityNotFoundError(entityId);
    }
    return record;
  }

  async transferEntity(entityId: string, targetNodeId: string): Promise<EntityRecord> {
    const existing = this.raftNode.getStateMachine().getEntity(entityId);
    if (!existing) {
      throw new EntityNotFoundError(entityId);
    }
    if (existing.ownerNodeId !== this.nodeId) {
      throw new NotOwnedByNodeError(entityId, this.nodeId);
    }

    const update: EntityUpdate = {
      entityId,
      ownerNodeId: targetNodeId,
      version: 0,
      timestamp: Date.now(),
      operation: 'TRANSFER',
      metadata: existing.metadata,
    };
    await this.proposeUpdate(update);

    const record = await this.waitForEntity(entityId, 2000);
    if (!record) {
      throw new EntityNotFoundError(entityId);
    }
    return record;
  }

  /**
   * Transfer an owned entity to a healthy node in the target zone.
   *
   * Resolves the destination by querying {@link ZoneTopology}: picks a
   * node currently classified ALIVE in `targetZone` and delegates to
   * {@link transferEntity}. Throws {@link NoHealthyNodeInZoneError} when
   * no node in the zone is available, or {@link ZoneTopologyMissingError}
   * when no topology is wired.
   *
   * Multi-AZ-only convenience API. Single-AZ deployments should use
   * {@link transferEntity} directly.
   */
  async transferToZone(
    entityId: string,
    targetZone: string,
    options?: { excludeNodes?: readonly string[] },
  ): Promise<EntityRecord> {
    if (!this.zoneTopology) {
      throw new ZoneTopologyMissingError('transferToZone');
    }

    const exclude = new Set(options?.excludeNodes ?? []);
    // Prefer healthy zones — only pick from the target zone if it's
    // classified non-down. This avoids transferring into a zone whose
    // nodes have all been marked DEAD (the transfer would silently
    // never converge).
    const zoneState = this.zoneTopology.getZoneState(targetZone);
    if (zoneState === 'down') {
      throw new NoHealthyNodeInZoneError(entityId, targetZone);
    }

    const candidates = this.zoneTopology
      .getNodesInZone(targetZone)
      .filter((id) => !exclude.has(id) && id !== this.nodeId);

    if (candidates.length === 0) {
      throw new NoHealthyNodeInZoneError(entityId, targetZone);
    }

    // Deterministic pick (alphabetic) so repeated calls with identical
    // membership go to the same node — useful for idempotent retries.
    const target = [...candidates].sort()[0]!;
    return this.transferEntity(entityId, target);
  }

  /**
   * Bounded-staleness follower read (P5).
   *
   * IMPORTANT: This read is NOT linearizable. It serves the entity from
   * local state if the local follower has been in contact with the leader
   * within `opts.maxStalenessMs`. Otherwise it falls back to the leader
   * (default), or throws {@link NotFreshEnoughError} (when
   * `opts.fallbackToLeader: false`).
   *
   * Use this when:
   *   - You want low-latency reads from the closest follower
   *   - Your workload tolerates state up to `maxStalenessMs` old
   *
   * Use the existing read path (no opts) for linearizable reads.
   *
   * Single-AZ behavior: degenerates to leader-equivalent reads — when this
   * node IS the leader, the read is trivially fresh. When it's a follower
   * in a single-AZ deployment, the freshness check still applies.
   */
  async readLocal(
    entityId: string,
    opts: BoundedStalenessReadOptions,
  ): Promise<EntityRecord | null> {
    const fallbackToLeader = opts.fallbackToLeader ?? true;

    // Leader-as-reader fast path: leader is always fresh.
    if (this.raftNode.isLeader()) {
      return this.raftNode.getStateMachine().getEntity(entityId);
    }

    // Follower path: consult freshness checker.
    const accessor = this.raftNode;
    if (
      !accessor.getLastLeaderHeartbeatAtMs ||
      !accessor.getLastKnownLeaderCommit ||
      !accessor.getLastApplied
    ) {
      // Facade missing the new accessors — bounded reads aren't supported.
      // Fall back to leader read if allowed; otherwise throw.
      if (fallbackToLeader) {
        await this.raftNode.readIndex();
        return this.raftNode.getStateMachine().getEntity(entityId);
      }
      throw new NotFreshEnoughError(
        Number.POSITIVE_INFINITY,
        opts.maxStalenessMs,
        'RaftNode does not expose follower-read accessors (legacy facade)',
      );
    }

    const protocol = this._boundedReadProtocol;
    const decision = protocol.canServe(
      {
        isFollower: () => !this.raftNode.isLeader(),
        getLastLeaderHeartbeatAtMs: () => accessor.getLastLeaderHeartbeatAtMs!(),
        getLastKnownLeaderCommit: () => accessor.getLastKnownLeaderCommit!(),
        getLastApplied: () => accessor.getLastApplied!(),
      },
      opts.maxStalenessMs,
    );

    if (decision.fresh) {
      return this.raftNode.getStateMachine().getEntity(entityId);
    }

    // Not fresh enough — either fall back to leader or surface an error.
    if (!fallbackToLeader) {
      throw new NotFreshEnoughError(
        decision.ageMs,
        opts.maxStalenessMs,
        decision.reason,
      );
    }

    // Fall back to a linearizable leader read. This still requires the
    // leader to be reachable; if not, readIndex will reject and the
    // caller sees the underlying error.
    await this.raftNode.readIndex();
    return this.raftNode.getStateMachine().getEntity(entityId);
  }

  // ---------------------------------------------------------------------------
  // Read operations (delegate directly to state machine)
  // ---------------------------------------------------------------------------

  getEntity(entityId: string): EntityRecord | null {
    return this.raftNode.getStateMachine().getEntity(entityId);
  }

  getEntityHost(entityId: string): string | null {
    return this.raftNode.getStateMachine().getEntityHost(entityId);
  }

  getAllKnownEntities(): EntityRecord[] {
    return this.raftNode.getStateMachine().getAllKnownEntities();
  }

  getLocalEntities(): EntityRecord[] {
    return this.raftNode.getStateMachine().getLocalEntities();
  }

  getEntitiesByNode(nodeId: string): EntityRecord[] {
    return this.raftNode.getStateMachine().getEntitiesByNode(nodeId);
  }

  getEntitiesByPrefix(prefix: string): EntityRecord[] {
    return this.raftNode.getStateMachine().getEntitiesByPrefix(prefix);
  }

  // ---------------------------------------------------------------------------
  // Sync stubs (Raft handles replication internally via the log)
  // ---------------------------------------------------------------------------

  async applyRemoteUpdate(update: EntityUpdate): Promise<boolean> {
    // In Raft mode, "remote updates" are still proposed through the Raft log
    // for consensus. This is used by DistributedLock's _bumpFencingToken which
    // writes __fence__ sidecar entities via applyRemoteUpdate.
    try {
      await this.proposeUpdate(update);
      return true;
    } catch {
      return false;
    }
  }

  getUpdatesAfter(_version: number): EntityUpdate[] {
    return []; // Log entries are the source of truth
  }

  hasSyncAdapter(): boolean {
    return true; // Raft IS the sync mechanism
  }

  // ---------------------------------------------------------------------------
  // Snapshotting
  // ---------------------------------------------------------------------------

  exportSnapshot(): EntitySnapshot {
    return this.raftNode.getStateMachine().exportSnapshot();
  }

  async importSnapshot(snapshot: EntitySnapshot): Promise<void> {
    this.raftNode.getStateMachine().importSnapshot({
      lastIncludedIndex: 0,
      lastIncludedTerm: 0,
      state: snapshot,
      clusterConfig: { members: [] },
      sessions: {},
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    this.isRunning = true;

    // Start the Raft node (election timers, log, RPC).
    await this.raftNode.start();

    // Forward entity events from state machine to registry listeners.
    const sm = this.raftNode.getStateMachine();
    const events = [
      'entity:created',
      'entity:updated',
      'entity:deleted',
      'entity:transferred',
    ] as const;

    for (const event of events) {
      const listener = (record: EntityRecord) => this.emit(event, record);
      this.smListeners.set(event, listener);
      sm.on(event, listener as (...args: unknown[]) => void);
    }
  }

  async stop(): Promise<void> {
    if (!this.isRunning && this.smListeners.size === 0) return; // idempotent
    this.isRunning = false;

    // Remove all forwarded listeners from the state machine.
    const sm = this.raftNode.getStateMachine();
    for (const [event, listener] of this.smListeners) {
      sm.off(event, listener as (...args: unknown[]) => void);
    }
    this.smListeners.clear();

    // Stop the Raft node (timers, RPC, log).
    await this.raftNode.stop();
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  /**
   * Poll for an entity to appear on the local state machine. Needed after
   * follower-forwarded writes where the leader commits but the follower's
   * state machine applies asynchronously via Raft replication.
   */
  private async waitForEntity(
    entityId: string,
    timeoutMs: number,
  ): Promise<EntityRecord | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const record = this.raftNode.getStateMachine().getEntity(entityId);
      if (record) return record;
      await new Promise((r) => setTimeout(r, 10));
    }
    return this.raftNode.getStateMachine().getEntity(entityId);
  }

  private async proposeUpdate(update: EntityUpdate): Promise<void> {
    const command: RaftCommand = { type: 'entity-update', update };
    const seq = ++this.sequenceNumber;

    if (this.raftNode.isLeader()) {
      await this.raftNode.proposeWithDedup(this.sessionId, seq, command);
    } else {
      // Forward to leader
      const leaderId = this.raftNode.getLeaderId();
      if (!leaderId) {
        throw new NotLeaderError(null);
      }
      if (!this.rpcRouter) {
        throw new NotLeaderError(leaderId);
      }

      const response = await this.rpcRouter.forwardWrite(leaderId, {
        sessionId: this.sessionId,
        sequenceNumber: seq,
        update,
      });

      if (!response.success) {
        if (response.errorCode === 'raft-not-leader') {
          throw new NotLeaderError(response.leaderId ?? null);
        }
        throw new Error(response.error ?? 'Write forwarding failed');
      }
    }
  }
}
