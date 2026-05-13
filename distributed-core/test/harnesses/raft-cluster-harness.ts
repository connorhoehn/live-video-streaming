/**
 * RaftClusterHarness — spins up N in-process Raft nodes connected via
 * InMemoryAdapter. Each node runs a full stack:
 *   Transport → ClusterManager → PeerMessaging → RaftLog → RaftNode → RaftEntityRegistry
 *
 * Usage:
 *   const harness = new RaftClusterHarness(3);
 *   await harness.start();
 *   const leader = await harness.waitForLeader();
 *   // ... test ...
 *   await harness.stop();
 */

import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { InMemoryAdapter } from '../../src/transport/adapters/InMemoryAdapter';
import { Transport } from '../../src/transport/Transport';
import { ClusterManager } from '../../src/cluster/ClusterManager';
import { BootstrapConfig, TopologyConfig } from '../../src/config/BootstrapConfig';
import { ZoneTopology } from '../../src/cluster/topology/ZoneTopology';
import { PeerMessaging } from '../../src/messaging/peer/PeerMessaging';

import { RaftLog } from '../../src/cluster/raft/log/RaftLog';
import { RaftPersistentStateStore } from '../../src/cluster/raft/state/RaftPersistentStateStore';
import { RaftStateMachine } from '../../src/cluster/raft/state/RaftStateMachine';
import { EntityStateMachine } from '../../src/cluster/raft/state/EntityStateMachine';
import { RaftRpcRouter } from '../../src/cluster/raft/rpc/RaftRpcRouter';
import { RaftSnapshotManager } from '../../src/cluster/raft/snapshot/RaftSnapshotManager';
import { RaftNode } from '../../src/cluster/raft/node/RaftNode';
import { RaftEntityRegistry } from '../../src/cluster/raft/RaftEntityRegistry';
import { DistributedLock } from '../../src/cluster/locks/DistributedLock';
import { MultiRaftCoordinator } from '../../src/cluster/raft/multi/MultiRaftCoordinator';
import type { RaftGroup } from '../../src/cluster/raft/multi/RaftGroup';
import type { RaftConfig, RaftNodeRole } from '../../src/cluster/raft/types';
import { DEFAULT_RAFT_CONFIG } from '../../src/cluster/raft/types';

export interface RaftTestNode {
  id: string;
  transport: Transport;
  clusterManager: ClusterManager;
  peer: PeerMessaging;
  raftLog: RaftLog;
  stateStore: RaftPersistentStateStore;
  stateMachine: RaftStateMachine;
  rpcRouter: RaftRpcRouter;
  snapshotManager: RaftSnapshotManager;
  raftNode: RaftNode;
  registry: RaftEntityRegistry;
  lock: DistributedLock;
  dataDir: string;
  /** Configured zone for this node (P1 multi-AZ). Undefined for single-AZ. */
  zone?: string;
  /**
   * ZoneTopology service for this node. Always present when the
   * harness is constructed with a `topology` option; undefined for
   * default single-AZ harnesses.
   */
  zoneTopology?: ZoneTopology;
  /**
   * Per-group accessor map populated when the harness is started with
   * a `multiGroup` option. The `'default'` key always maps to the
   * primary `raftNode`; additional keys correspond to extra groups
   * created via `multiGroup.groups` (as `RaftGroup` instances).
   * Present in both single-Raft and multi-Raft mode.
   */
  groups?: Map<string, RaftNode | RaftGroup>;
  /**
   * MultiRaftCoordinator for this node. Only present when the harness
   * was constructed with a `multiGroup` option.
   */
  coordinator?: MultiRaftCoordinator;
}

/**
 * Topology layout for {@link RaftClusterHarness}. Two equivalent forms
 * are accepted:
 *
 *   - Per-node mapping: `{ 0: 'az-a', 1: 'az-a', 2: 'az-b' }`
 *   - Per-zone bucket:  `{ 'az-a': [0, 1], 'az-b': [2] }`
 *
 * The per-zone form is convenient for 3+3+3 layouts:
 *   `{ 'az-a': [0,1,2], 'az-b': [3,4,5], 'az-c': [6,7,8] }`
 */
export type HarnessTopologyLayout =
  | Record<number, string>
  | Record<string, number[]>;

export interface RaftClusterHarnessOptions {
  /** Override Raft config (merged with defaults). */
  raftConfig?: Partial<RaftConfig>;
  /** Raft election timeout min (default: 100ms for fast tests). */
  electionTimeoutMinMs?: number;
  /** Raft election timeout max (default: 200ms for fast tests). */
  electionTimeoutMaxMs?: number;
  /** Raft heartbeat interval (default: 30ms for fast tests). */
  heartbeatIntervalMs?: number;
  /** Cluster gossip interval (default: 20ms for fast tests). */
  gossipIntervalMs?: number;
  /**
   * Multi-AZ topology layout. When provided, each node's
   * `BootstrapConfig.topology` is configured with `mode: 'multi-az'`,
   * its `localZone` is set per layout, and `expectedZones` is the
   * union of zones in the layout. A `ZoneTopology` is wired into
   * each `RaftTestNode`.
   *
   * When omitted, harness behavior is unchanged (single-AZ default).
   */
  topology?: HarnessTopologyLayout;
  /**
   * Multi-Raft groups configuration (F2c). When provided, the harness
   * additionally instantiates a `MultiRaftCoordinator` per node and
   * creates the listed groups; each group is accessible via
   * {@link RaftClusterHarness.getGroup} on a per-node basis.
   *
   * `'default'` is reserved for the implicit single-Raft path used by
   * `RaftEntityRegistry` and is created automatically; do NOT list it
   * here. Group IDs must be unique.
   *
   * **Status:** This option requires the F2a/F2b deliverables
   * (`MultiRaftCoordinator`, multiplexed `RaftRpcRouter`). When those
   * have not yet shipped, supplying `multiGroup` throws at start().
   * The default (omitted) path is fully backwards-compatible.
   */
  multiGroup?: {
    /** List of additional Raft groups to create on each node. */
    groups: Array<{
      groupId: string;
      /** Optional per-group RaftConfig override (merged with defaults). */
      config?: Partial<RaftConfig>;
    }>;
  };
  /**
   * Per-node signer factory for RPC signing tests. When provided,
   * each node's {@link RaftRpcRouter} is constructed with a fresh
   * signer returned by `signerFactory(nodeId)` — overriding any
   * shared signer in `raftConfig.signer`.
   *
   * Use a `KeyManager` (or `RotatingKeyManager`) per node to exercise
   * the realistic cross-node verification path: each node signs with
   * its own private key, and verifiers use the public key embedded
   * in the inbound RPC's `signedBy` field.
   *
   * Backwards-compat: omit this option to retain the existing shared-
   * signer behavior driven by `raftConfig.signer`.
   */
  signerFactory?: (nodeId: string) =>
    | import('../../src/cluster/raft/rpc/RaftRpcRouter').RaftRpcSigner
    | undefined;
}

export class RaftClusterHarness {
  readonly nodes: RaftTestNode[] = [];
  private tmpDir: string = '';
  private stopped = false;
  private readonly size: number;
  private readonly opts: RaftClusterHarnessOptions;

  constructor(size: number, opts?: RaftClusterHarnessOptions) {
    this.size = size;
    this.opts = opts ?? {};
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    // Create a temp directory for all node data.
    this.tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'raft-test-'));

    const nodeIds = Array.from({ length: this.size }, (_, i) => `raft-node-${i}`);
    const electionMin = this.opts.electionTimeoutMinMs ?? 100;
    const electionMax = this.opts.electionTimeoutMaxMs ?? 200;
    const heartbeatMs = this.opts.heartbeatIntervalMs ?? 30;
    const gossipMs = this.opts.gossipIntervalMs ?? 20;

    // Resolve topology layout (P1 multi-AZ harness extension).
    const indexToZone = this.resolveTopologyLayout(this.opts.topology, this.size);
    const expectedZones = indexToZone
      ? Array.from(new Set(Object.values(indexToZone)))
      : undefined;

    // 1. Create all transports + cluster managers.
    for (let i = 0; i < this.size; i++) {
      const id = nodeIds[i];
      const dataDir = path.join(this.tmpDir, id);
      await fs.mkdir(dataDir, { recursive: true });

      const adapter = new InMemoryAdapter({ id, address: '127.0.0.1', port: 4000 + i });
      const transport: Transport = adapter;

      const seedNodes = i === 0 ? [] : [nodeIds[0]];

      let topologyConfig: TopologyConfig | undefined;
      let zoneForNode: string | undefined;
      if (indexToZone && expectedZones) {
        zoneForNode = indexToZone[i];
        topologyConfig = {
          mode: 'multi-az',
          localZone: zoneForNode,
          expectedZones,
        };
      }

      const bootstrapConfig = new BootstrapConfig(
        seedNodes,
        500,        // joinTimeout
        gossipMs,   // gossipInterval
        false,      // logging
        {
          heartbeatInterval: 20,
          failureTimeout: 200,
          deadTimeout: 400,
        },
        {},         // keyManager
        {},         // lifecycle
        {},         // seedHealth
        topologyConfig,
      );

      const clusterManager = new ClusterManager(id, transport, bootstrapConfig);
      const peer = new PeerMessaging(id, transport, clusterManager, {
        defaultTimeoutMs: 2000,
      });
      const zoneTopology = topologyConfig
        ? new ZoneTopology(id, topologyConfig, clusterManager)
        : undefined;

      const raftCfg: RaftConfig = {
        ...DEFAULT_RAFT_CONFIG,
        dataDir,
        timerConfig: {
          electionTimeoutMinMs: electionMin,
          electionTimeoutMaxMs: electionMax,
          heartbeatIntervalMs: heartbeatMs,
        },
        proposalTimeoutMs: 5000,
        snapshotThreshold: 10000,
        ...this.opts.raftConfig,
      };

      const raftLog = new RaftLog(dataDir);
      const stateStore = new RaftPersistentStateStore(dataDir);
      const stateMachine = new RaftStateMachine(id, { members: nodeIds });
      // Per-node signerFactory wins over raftCfg.signer when both are
      // present; this lets tests exercise cross-node verification with
      // each node holding its own private key.
      const perNodeSigner = this.opts.signerFactory?.(id);
      const rpcRouter = new RaftRpcRouter(peer, id, {
        signer: perNodeSigner ?? raftCfg.signer,
        metrics: raftCfg.metrics,
      });
      const snapshotManager = new RaftSnapshotManager(dataDir, raftCfg.snapshotThreshold);

      // getAliveMembers callback reads from the cluster manager.
      const getAliveMembers = (): string[] => {
        const members: string[] = [];
        for (const [memberId, info] of clusterManager.getMembership()) {
          if (memberId !== id && String((info as any).status) !== 'DEAD') {
            members.push(memberId);
          }
        }
        return members;
      };

      const raftNode = new RaftNode(id, raftCfg, raftLog, stateStore, stateMachine, rpcRouter, getAliveMembers, snapshotManager);
      const registry = new RaftEntityRegistry(id, raftNode, rpcRouter);
      const lock = new DistributedLock({ registry, localNodeId: id });

      const groups = new Map<string, RaftNode | RaftGroup>();
      groups.set('default', raftNode);

      this.nodes.push({
        id,
        transport,
        clusterManager,
        peer,
        raftLog,
        stateStore,
        stateMachine,
        rpcRouter,
        snapshotManager,
        raftNode,
        registry,
        lock,
        dataDir,
        zone: zoneForNode,
        zoneTopology,
        groups,
      });
    }

    // 2. Start everything in order: transport → cluster → peer → raft → registry → lock
    for (const node of this.nodes) {
      await node.transport.start();
    }
    for (const node of this.nodes) {
      await node.clusterManager.start();
    }

    // Wait for cluster to converge (all nodes see each other).
    await this.waitForClusterConvergence(5000);

    for (const node of this.nodes) {
      node.peer.start();
    }
    for (const node of this.nodes) {
      await node.raftNode.start();
    }
    for (const node of this.nodes) {
      await node.registry.start();
    }
    for (const node of this.nodes) {
      await node.lock.start();
    }

    // 3. Multi-Raft groups (F2). When multiGroup is configured, create a
    //    MultiRaftCoordinator per node, start it, and create each requested
    //    group with an EntityStateMachine. Each group is stored in
    //    node.groups alongside the 'default' entry.
    if (this.opts.multiGroup && this.opts.multiGroup.groups.length > 0) {
      for (const node of this.nodes) {
        const raftCfg: RaftConfig = {
          ...DEFAULT_RAFT_CONFIG,
          dataDir: node.dataDir,
          timerConfig: {
            electionTimeoutMinMs: this.opts.electionTimeoutMinMs ?? 100,
            electionTimeoutMaxMs: this.opts.electionTimeoutMaxMs ?? 200,
            heartbeatIntervalMs: this.opts.heartbeatIntervalMs ?? 30,
          },
          proposalTimeoutMs: 5000,
          snapshotThreshold: 10000,
          ...this.opts.raftConfig,
        };

        const coordinator = new MultiRaftCoordinator(
          node.id,
          node.transport,
          node.clusterManager,
          node.rpcRouter,
          {
            defaultRaftConfig: raftCfg,
            zoneTopology: node.zoneTopology,
            dataDir: node.dataDir,
          },
        );
        await coordinator.start();
        node.coordinator = coordinator;

        for (const groupDef of this.opts.multiGroup.groups) {
          const sm = new EntityStateMachine(node.id, { members: nodeIds });

          const getAliveMembers = (): string[] => {
            const members: string[] = [];
            for (const [memberId, info] of node.clusterManager.getMembership()) {
              if (memberId !== node.id && String((info as any).status) !== 'DEAD') {
                members.push(memberId);
              }
            }
            return members;
          };

          const group = await coordinator.createGroup({
            groupId: groupDef.groupId,
            members: nodeIds,
            stateMachine: sm,
            config: groupDef.config,
            getAliveMembers,
          });

          node.groups!.set(groupDef.groupId, group);
        }
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    // Reverse order.
    for (const node of [...this.nodes].reverse()) {
      try { if (node.coordinator) await node.coordinator.stop(); } catch {}
      try { await node.lock.stop(); } catch {}
      try { await node.registry.stop(); } catch {}
      try { await node.raftNode.stop(); } catch {}
      try { node.peer.stop(); } catch {}
      try { node.zoneTopology?.dispose(); } catch {}
      try { await node.clusterManager.stop(); } catch {}
      try { await node.transport.stop(); } catch {}
    }

    InMemoryAdapter.clearPartitions();
    InMemoryAdapter.clearDelays();
    InMemoryAdapter.clearRegistry();

    // Clean up temp directory.
    try {
      await fs.rm(this.tmpDir, { recursive: true, force: true });
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // Node operations
  // ---------------------------------------------------------------------------

  getNode(index: number): RaftTestNode {
    return this.nodes[index];
  }

  /**
   * Retrieve a per-node Raft group by ID. In single-Raft mode the only
   * valid groupId is `'default'`, which returns the node's primary
   * `RaftNode`. In multi-Raft mode (when the harness was constructed
   * with the `multiGroup` option), additional group IDs are accepted
   * and returns a `RaftGroup` instance.
   *
   * Returns null when the group is not present on the requested node.
   */
  getGroup(nodeIndex: number, groupId: string = 'default'): RaftNode | RaftGroup | null {
    const node = this.nodes[nodeIndex];
    if (!node || !node.groups) return null;
    return node.groups.get(groupId) ?? null;
  }

  /**
   * Wait for a leader to be elected for a specific multi-raft group.
   * Returns the `RaftGroup` instance on the leader node and the leader's
   * harness index.
   */
  async waitForGroupLeader(
    groupId: string,
    timeoutMs = 10000,
  ): Promise<{ group: RaftGroup; nodeIndex: number }> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      for (let i = 0; i < this.nodes.length; i++) {
        const entry = this.nodes[i].groups?.get(groupId);
        if (entry && 'groupId' in entry && (entry as RaftGroup).isLeader()) {
          return { group: entry as RaftGroup, nodeIndex: i };
        }
      }
      await sleep(20);
    }
    throw new Error(`No leader elected for group '${groupId}' within ${timeoutMs}ms`);
  }

  /**
   * Wait for all specified groups to each have a leader (not necessarily
   * the same node). Returns a map from groupId → { group, nodeIndex }.
   */
  async waitForAllGroupLeaders(
    groupIds: string[],
    timeoutMs = 15000,
  ): Promise<Map<string, { group: RaftGroup; nodeIndex: number }>> {
    const result = new Map<string, { group: RaftGroup; nodeIndex: number }>();
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      for (const gid of groupIds) {
        if (result.has(gid)) continue;
        for (let i = 0; i < this.nodes.length; i++) {
          const entry = this.nodes[i].groups?.get(gid);
          if (entry && 'groupId' in entry && (entry as RaftGroup).isLeader()) {
            result.set(gid, { group: entry as RaftGroup, nodeIndex: i });
            break;
          }
        }
      }
      if (result.size === groupIds.length) return result;
      await sleep(20);
    }
    const missing = groupIds.filter((g) => !result.has(g));
    throw new Error(
      `Leaders not elected for groups [${missing.join(', ')}] within ${timeoutMs}ms`,
    );
  }

  /** Kill a node (stop it without clean shutdown semantics). */
  async killNode(index: number): Promise<void> {
    const node = this.nodes[index];
    try { if (node.coordinator) await node.coordinator.stop(); } catch {}
    try { await node.lock.stop(); } catch {}
    try { await node.registry.stop(); } catch {}
    try { await node.raftNode.stop(); } catch {}
    try { node.peer.stop(); } catch {}
    // Leave transport + clusterManager running so other nodes detect the failure.
  }

  /** Restart a previously killed node. */
  async restartNode(index: number): Promise<void> {
    const node = this.nodes[index];
    const nodeIds = this.nodes.map((n) => n.id);
    node.peer.start();
    await node.raftNode.start();
    await node.registry.start();
    await node.lock.start();

    // Restart multi-raft groups if the harness was configured with multiGroup.
    if (this.opts.multiGroup && this.opts.multiGroup.groups.length > 0) {
      const raftCfg: RaftConfig = {
        ...DEFAULT_RAFT_CONFIG,
        dataDir: node.dataDir,
        timerConfig: {
          electionTimeoutMinMs: this.opts.electionTimeoutMinMs ?? 100,
          electionTimeoutMaxMs: this.opts.electionTimeoutMaxMs ?? 200,
          heartbeatIntervalMs: this.opts.heartbeatIntervalMs ?? 30,
        },
        proposalTimeoutMs: 5000,
        snapshotThreshold: 10000,
        ...this.opts.raftConfig,
      };

      const coordinator = new MultiRaftCoordinator(
        node.id,
        node.transport,
        node.clusterManager,
        node.rpcRouter,
        {
          defaultRaftConfig: raftCfg,
          zoneTopology: node.zoneTopology,
          dataDir: node.dataDir,
        },
      );
      await coordinator.start();
      node.coordinator = coordinator;

      for (const groupDef of this.opts.multiGroup.groups) {
        const sm = new EntityStateMachine(node.id, { members: nodeIds });

        const getAliveMembers = (): string[] => {
          const members: string[] = [];
          for (const [memberId, info] of node.clusterManager.getMembership()) {
            if (memberId !== node.id && String((info as any).status) !== 'DEAD') {
              members.push(memberId);
            }
          }
          return members;
        };

        const group = await coordinator.createGroup({
          groupId: groupDef.groupId,
          members: nodeIds,
          stateMachine: sm,
          config: groupDef.config,
          getAliveMembers,
        });

        node.groups!.set(groupDef.groupId, group);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Query helpers
  // ---------------------------------------------------------------------------

  /** Find the current leader. Returns null if no leader. */
  getLeader(): RaftTestNode | null {
    for (const node of this.nodes) {
      if (node.raftNode.isRunning() && node.raftNode.isLeader()) {
        return node;
      }
    }
    return null;
  }

  /** Get all follower nodes. */
  getFollowers(): RaftTestNode[] {
    return this.nodes.filter(
      (n) => n.raftNode.isRunning() && n.raftNode.getRole() === 'follower',
    );
  }

  /** Wait for a leader to be elected. */
  async waitForLeader(timeoutMs = 10000): Promise<RaftTestNode> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const leader = this.getLeader();
      if (leader) return leader;
      await sleep(20);
    }
    throw new Error(`No leader elected within ${timeoutMs}ms`);
  }

  /**
   * Wait for a leader whose index is NOT in `excluded`.
   *
   * Useful after partitioning a leader: `waitForLeader` would race the
   * partitioned-leader's CheckQuorum step-down (~one election timeout)
   * and might return the still-stale old leader. This helper waits for
   * a *different* node to take leadership.
   */
  async waitForLeaderExcluding(
    excluded: number[],
    timeoutMs = 10000,
  ): Promise<RaftTestNode> {
    const excludedSet = new Set(excluded);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      for (let i = 0; i < this.nodes.length; i++) {
        if (excludedSet.has(i)) continue;
        const node = this.nodes[i];
        if (node.raftNode.isRunning() && node.raftNode.isLeader()) {
          return node;
        }
      }
      await sleep(20);
    }
    throw new Error(
      `No leader elected (excluding ${[...excludedSet].join(',')}) within ${timeoutMs}ms`,
    );
  }

  /** Wait until all running nodes agree on the same leader. */
  async waitForConsensus(timeoutMs = 10000): Promise<RaftTestNode> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const runningNodes = this.nodes.filter((n) => n.raftNode.isRunning());
      const leaders = runningNodes.filter((n) => n.raftNode.isLeader());
      if (leaders.length === 1) {
        const leaderId = leaders[0].id;
        const allAgree = runningNodes.every(
          (n) => n.raftNode.getLeaderId() === leaderId || n.raftNode.isLeader(),
        );
        if (allAgree) return leaders[0];
      }
      await sleep(20);
    }
    throw new Error(`Cluster did not reach consensus within ${timeoutMs}ms`);
  }

  /** Wait until a specific entity is visible on a node's state machine. */
  async waitForEntity(
    nodeIndex: number,
    entityId: string,
    timeoutMs = 5000,
  ): Promise<void> {
    const node = this.nodes[nodeIndex];
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const entity = node.raftNode.getStateMachine().getEntity(entityId);
      if (entity) return;
      await sleep(10);
    }
    throw new Error(`Entity ${entityId} not visible on node ${nodeIndex} within ${timeoutMs}ms`);
  }

  // ---------------------------------------------------------------------------
  // Network partition / delay helpers
  // ---------------------------------------------------------------------------

  /**
   * Create a symmetric partition: nodes in `isolated` cannot communicate
   * with nodes NOT in `isolated`. All other pairs remain connected.
   * Call `healPartitions()` to restore full connectivity.
   */
  partition(isolated: number[]): void {
    const isolatedIds = new Set(isolated.map(i => this.nodes[i].id));
    const otherIds = this.nodes.map(n => n.id).filter(id => !isolatedIds.has(id));
    for (const iso of isolatedIds) {
      for (const other of otherIds) {
        InMemoryAdapter.addPartition(iso, other);
      }
    }
  }

  /** Remove all active partitions. */
  healPartitions(): void {
    InMemoryAdapter.clearPartitions();
  }

  /** Add a one-way message delay between two nodes (by harness index). */
  addDelay(fromIndex: number, toIndex: number, ms: number): void {
    InMemoryAdapter.addDelay(this.nodes[fromIndex].id, this.nodes[toIndex].id, ms);
  }

  /** Clear all message delays. */
  clearDelays(): void {
    InMemoryAdapter.clearDelays();
  }

  /**
   * Normalize the topology layout into a `Record<number, string>`
   * mapping node-index → zone. Accepts either form documented on
   * {@link HarnessTopologyLayout}. Returns undefined when no layout
   * was provided (single-AZ default).
   */
  private resolveTopologyLayout(
    layout: HarnessTopologyLayout | undefined,
    size: number,
  ): Record<number, string> | undefined {
    if (!layout) return undefined;

    const keys = Object.keys(layout);
    if (keys.length === 0) {
      throw new Error('RaftClusterHarness topology layout cannot be empty');
    }

    // Detect form by inspecting values.
    const firstValue = (layout as Record<string, unknown>)[keys[0]];
    const result: Record<number, string> = {};

    if (Array.isArray(firstValue)) {
      // Per-zone bucket form: { 'az-a': [0,1,2], ... }
      const perZone = layout as Record<string, number[]>;
      for (const [zone, indices] of Object.entries(perZone)) {
        for (const idx of indices) {
          if (idx < 0 || idx >= size) {
            throw new Error(
              `RaftClusterHarness topology references out-of-range index ${idx} (size=${size})`,
            );
          }
          if (result[idx] !== undefined) {
            throw new Error(
              `RaftClusterHarness topology assigns node ${idx} to multiple zones (${result[idx]} and ${zone})`,
            );
          }
          result[idx] = zone;
        }
      }
    } else {
      // Per-node mapping form: { 0: 'az-a', 1: 'az-a', 2: 'az-b' }
      const perNode = layout as Record<number, string>;
      for (const [idxStr, zone] of Object.entries(perNode)) {
        const idx = Number(idxStr);
        if (!Number.isInteger(idx) || idx < 0 || idx >= size) {
          throw new Error(
            `RaftClusterHarness topology has invalid index '${idxStr}' (size=${size})`,
          );
        }
        result[idx] = zone;
      }
    }

    // Every node must have a zone.
    for (let i = 0; i < size; i++) {
      if (result[i] === undefined) {
        throw new Error(
          `RaftClusterHarness topology missing zone for node index ${i}`,
        );
      }
    }
    return result;
  }

  /** Wait for cluster managers to see all nodes. */
  private async waitForClusterConvergence(timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      let allConverged = true;
      for (const node of this.nodes) {
        const memberCount = node.clusterManager.getMembership().size;
        if (memberCount < this.size) {
          allConverged = false;
          break;
        }
      }
      if (allConverged) return;
      await sleep(20);
    }
    // Don't throw — some tests may work without full convergence.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
