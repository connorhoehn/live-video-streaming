/**
 * MultiRaftCoordinator — hosts N independent Raft groups on a single
 * cluster node (F2a).
 *
 * Each group owns its own {@link RaftNode}, {@link RaftLog},
 * {@link RaftPersistentStateStore}, and (optional) {@link RaftSnapshotManager}.
 * Storage is isolated under `{rootDataDir}/groups/{groupId}/`. The
 * lifecycle of every per-group resource is bound to the coordinator:
 * `destroyGroup()` stops the node, closes its stores, and removes the
 * subdirectory.
 *
 * RPC multiplexing — every Raft RPC ultimately needs a `groupId` field
 * so the receiving router can dispatch the message to the right
 * {@link RaftNode}. That work is owned by phase F2b. F2a's contribution
 * here is the construction surface and lifecycle: stamps a `groupId`
 * onto every {@link RaftNode}, threads per-group config through, and
 * exposes a typed {@link RaftGroup} facade for callers.
 *
 * Wire-format compatibility: the coordinator does NOT bump
 * {@code LIBRARY_WIRE_VERSION} (F2b's job) and does NOT introduce new
 * pubsub topics — it reuses the existing {@link RaftRpcRouter}.
 */

import fs from 'fs/promises';
import path from 'path';
import { EventEmitter } from 'eventemitter3';

import { RaftNode } from '../node/RaftNode';
import { RaftLog } from '../log/RaftLog';
import { RaftPersistentStateStore } from '../state/RaftPersistentStateStore';
import { RaftSnapshotManager } from '../snapshot/RaftSnapshotManager';
import type { RaftRpcRouter } from '../rpc/RaftRpcRouter';
import type { RaftConfig } from '../types';
import type { IRaftStateMachine } from '../state/IRaftStateMachine';
import type { Transport } from '../../../transport/Transport';
import type { ClusterManager } from '../../ClusterManager';
import type { ZoneTopology } from '../../topology/ZoneTopology';

import { RaftGroup } from './RaftGroup';

/**
 * Configuration for the {@link MultiRaftCoordinator}.
 */
export interface MultiRaftCoordinatorOptions {
  /**
   * Default {@link RaftConfig} applied to every group that does not
   * override it via {@link MultiRaftCoordinator.createGroup}'s
   * `config` partial. The `dataDir` field on this default is IGNORED
   * for per-group storage — the coordinator derives a fresh
   * `{rootDataDir}/groups/{groupId}/` path for each group instead.
   */
  defaultRaftConfig: RaftConfig;
  /**
   * Optional {@link ZoneTopology} for multi-AZ replication policies.
   * When provided, each group's {@link RaftNode} receives the same
   * topology reference; per-peer cadence/batching is then driven by
   * `defaultRaftConfig.replication` (or the per-group override).
   */
  zoneTopology?: ZoneTopology;
  /**
   * Root data directory. Per-group state lives under
   * `{dataDir}/groups/{groupId}/`. Created lazily on
   * {@link createGroup}; destroyed on {@link destroyGroup}.
   */
  dataDir: string;
}

/**
 * Coordinator-level events. Per-group events are surfaced on the
 * {@link RaftGroup} returned from {@link createGroup}.
 */
export interface MultiRaftCoordinatorEvents {
  'group-created': [{ groupId: string }];
  'group-destroyed': [{ groupId: string }];
  /**
   * Fired when ANY hosted group's leader changes. Useful for cluster
   * dashboards / metrics that don't care which specific group changed.
   */
  'group-leader-changed': [
    { groupId: string; leaderId: string | null; term: number },
  ];
}

/**
 * Options for {@link MultiRaftCoordinator.createGroup}.
 */
export interface CreateGroupOptions<TCommand, TResult> {
  /** Stable identifier for the new group. Must be unique. */
  groupId: string;
  /**
   * Initial cluster membership for the group. Forms the Raft
   * configured-members list and seeds the state machine's
   * {@link IRaftStateMachine.clusterConfig}.
   */
  members: string[];
  /**
   * The user-supplied state machine implementation. The coordinator
   * does not construct or own this; callers create the instance and
   * hand it in. After {@link destroyGroup}, the state machine
   * reference can be discarded by the caller.
   */
  stateMachine: IRaftStateMachine<TCommand, TResult>;
  /**
   * Per-group {@link RaftConfig} overrides. Merged on top of the
   * coordinator's `defaultRaftConfig`. The per-group `dataDir` is
   * always replaced with the coordinator-derived path; explicit values
   * here are ignored to preserve storage isolation.
   */
  config?: Partial<RaftConfig>;
  /**
   * Override the alive-members provider. Defaults to a function
   * returning `members` — adequate for tests but not for production
   * deployments where the coordinator's host {@link ClusterManager}
   * supplies the live view.
   */
  getAliveMembers?: () => string[];
}

/**
 * Hosts multiple independent Raft groups on a single node.
 *
 * Lifecycle: the coordinator must be `start()`ed before any
 * {@link createGroup} call returns a usable group. `stop()` tears down
 * every still-registered group in deterministic order (insertion).
 */
export class MultiRaftCoordinator extends EventEmitter<MultiRaftCoordinatorEvents> {
  private readonly groups = new Map<string, RaftGroup<unknown, unknown>>();
  private isRunning = false;

  constructor(
    private readonly localNodeId: string,
    private readonly transport: Transport,
    private readonly cluster: ClusterManager,
    private readonly rpcRouter: RaftRpcRouter,
    private readonly options: MultiRaftCoordinatorOptions,
  ) {
    super();
    // Touch optional dependencies once to keep the parameters live —
    // future phases (F2b/F2c) will use them for transport-level
    // wiring and cluster-aware membership respectively.
    void this.transport;
    void this.cluster;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.isRunning) return;
    await fs.mkdir(this.options.dataDir, { recursive: true });
    await fs.mkdir(this.groupsRoot(), { recursive: true });
    this.isRunning = true;
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;

    // Destroy in insertion order. We capture ids first to avoid
    // mutating the map while iterating.
    const ids = [...this.groups.keys()];
    for (const id of ids) {
      try {
        await this.destroyGroup(id, { removeData: false });
      } catch {
        // Best-effort shutdown; surface failures via per-group events
        // when integrating with monitoring.
      }
    }
    this.groups.clear();
  }

  /** Returns true after {@link start} has been called and {@link stop} has not. */
  get running(): boolean {
    return this.isRunning;
  }

  // ---------------------------------------------------------------------------
  // Group management
  // ---------------------------------------------------------------------------

  async createGroup<TCommand, TResult>(
    opts: CreateGroupOptions<TCommand, TResult>,
  ): Promise<RaftGroup<TCommand, TResult>> {
    if (!this.isRunning) {
      throw new Error(
        'MultiRaftCoordinator.createGroup: coordinator not started',
      );
    }
    if (!opts.groupId || typeof opts.groupId !== 'string') {
      throw new Error(
        'MultiRaftCoordinator.createGroup: groupId is required',
      );
    }
    if (this.groups.has(opts.groupId)) {
      throw new Error(
        `MultiRaftCoordinator.createGroup: group '${opts.groupId}' already exists`,
      );
    }

    const dataDir = this.groupDir(opts.groupId);
    await fs.mkdir(dataDir, { recursive: true });

    // Resolve effective per-group RaftConfig. The dataDir is derived
    // from the coordinator's root, never from caller overrides — this
    // keeps storage isolation enforceable.
    const baseConfig = this.options.defaultRaftConfig;
    const config: RaftConfig = {
      ...baseConfig,
      ...(opts.config ?? {}),
      dataDir,
      groupId: opts.groupId,
    };

    const log = new RaftLog(dataDir);
    const stateStore = new RaftPersistentStateStore(dataDir);
    const snapshotManager = new RaftSnapshotManager(
      dataDir,
      config.snapshotThreshold,
    );

    const aliveMembers =
      opts.getAliveMembers ?? (() => [...opts.members]);

    const node = new RaftNode(
      this.localNodeId,
      config,
      log,
      stateStore,
      opts.stateMachine,
      this.rpcRouter,
      aliveMembers,
      snapshotManager,
      this.options.zoneTopology ?? null,
      opts.groupId,
    );

    // Bridge the per-group leader-change event onto the coordinator
    // so cluster-level observers see all transitions.
    node.on('leader-change', ({ leaderId, term }) => {
      this.emit('group-leader-changed', {
        groupId: opts.groupId,
        leaderId,
        term,
      });
    });

    await node.start();

    const group = new RaftGroup<TCommand, TResult>(
      opts.groupId,
      node,
      opts.stateMachine,
    );
    this.groups.set(opts.groupId, group as unknown as RaftGroup<unknown, unknown>);

    this.emit('group-created', { groupId: opts.groupId });
    return group;
  }

  /**
   * Stop and remove a group. The default behaviour deletes the
   * group's data directory; pass `{ removeData: false }` for shutdown
   * paths where storage should be preserved (e.g. a planned restart).
   */
  async destroyGroup(
    groupId: string,
    opts: { removeData?: boolean } = {},
  ): Promise<void> {
    const removeData = opts.removeData ?? true;
    const group = this.groups.get(groupId);
    if (!group) return;

    const node = group.getRaftNode();
    try {
      await node.stop();
    } catch {
      // RaftNode.stop is best-effort even on healthy paths; swallow
      // here so a failure on one group doesn't strand others during
      // coordinator shutdown.
    }

    this.groups.delete(groupId);

    if (removeData) {
      await fs
        .rm(this.groupDir(groupId), { recursive: true, force: true })
        .catch((_err: unknown) => {
          // Best-effort: group data directory removal — may already be
          // absent or locked; non-fatal.
        });
    }

    this.emit('group-destroyed', { groupId });
  }

  /**
   * Look up a group by id. Returns `null` when no group is
   * registered. The caller-supplied type parameters are NOT validated
   * at runtime; passing the wrong types yields an unsafe cast.
   */
  getGroup<TCommand = unknown, TResult = unknown>(
    groupId: string,
  ): RaftGroup<TCommand, TResult> | null {
    const group = this.groups.get(groupId);
    return (group as unknown as RaftGroup<TCommand, TResult>) ?? null;
  }

  /** Iterate every currently-registered group. */
  getAllGroups(): readonly RaftGroup<unknown, unknown>[] {
    return [...this.groups.values()];
  }

  /** Number of currently-registered groups. */
  getGroupCount(): number {
    return this.groups.size;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private groupsRoot(): string {
    return path.join(this.options.dataDir, 'groups');
  }

  private groupDir(groupId: string): string {
    return path.join(this.groupsRoot(), groupId);
  }
}
