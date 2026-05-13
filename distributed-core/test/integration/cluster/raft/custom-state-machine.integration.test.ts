/**
 * Integration test for F1: a 3-node Raft cluster running a *custom*
 * state machine (`CounterStateMachine`) instead of the default
 * `EntityStateMachine`. Proves end-to-end that a user can plug in their
 * own typed apply logic and have Raft replicate it correctly.
 */

import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { InMemoryAdapter } from '../../../../src/transport/adapters/InMemoryAdapter';
import { Transport } from '../../../../src/transport/Transport';
import { ClusterManager } from '../../../../src/cluster/ClusterManager';
import { BootstrapConfig } from '../../../../src/config/BootstrapConfig';
import { PeerMessaging } from '../../../../src/messaging/peer/PeerMessaging';

import { RaftLog } from '../../../../src/cluster/raft/log/RaftLog';
import { RaftPersistentStateStore } from '../../../../src/cluster/raft/state/RaftPersistentStateStore';
import { RaftStateMachineBase } from '../../../../src/cluster/raft/state/RaftStateMachineBase';
import { RaftRpcRouter } from '../../../../src/cluster/raft/rpc/RaftRpcRouter';
import { RaftSnapshotManager } from '../../../../src/cluster/raft/snapshot/RaftSnapshotManager';
import { RaftNode } from '../../../../src/cluster/raft/node/RaftNode';
import type {
  RaftConfig,
  RaftLogEntry,
  RaftClusterConfig,
} from '../../../../src/cluster/raft/types';
import { DEFAULT_RAFT_CONFIG } from '../../../../src/cluster/raft/types';

// ---------------------------------------------------------------------------
// Custom state machine: a simple monotonic counter.
// ---------------------------------------------------------------------------
type CounterCmd =
  | { type: 'increment'; delta: number }
  | { type: 'reset' };

interface CounterState {
  value: number;
}

class CounterStateMachine extends RaftStateMachineBase<CounterCmd, number> {
  private value = 0;

  protected applyCommand(
    command: CounterCmd,
    _entry: RaftLogEntry<CounterCmd>,
  ): number {
    if (command.type === 'increment') {
      this.value += command.delta;
    } else if (command.type === 'reset') {
      this.value = 0;
    }
    return this.value;
  }

  protected exportUserState(): CounterState {
    return { value: this.value };
  }

  protected importUserState(state: unknown): void {
    this.value = (state as CounterState).value;
  }

  getValue(): number {
    return this.value;
  }
}

// ---------------------------------------------------------------------------
// Minimal 3-node cluster harness (counter-flavored).
// ---------------------------------------------------------------------------
interface CounterNode {
  id: string;
  transport: Transport;
  clusterManager: ClusterManager;
  peer: PeerMessaging;
  raftLog: RaftLog;
  stateStore: RaftPersistentStateStore;
  stateMachine: CounterStateMachine;
  rpcRouter: RaftRpcRouter;
  snapshotManager: RaftSnapshotManager;
  raftNode: RaftNode;
  dataDir: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function buildCluster(size: number, tmpDir: string): Promise<CounterNode[]> {
  const nodeIds = Array.from({ length: size }, (_, i) => `counter-node-${i}`);
  const initialConfig: RaftClusterConfig = { members: nodeIds };
  const nodes: CounterNode[] = [];

  for (let i = 0; i < size; i++) {
    const id = nodeIds[i];
    const dataDir = path.join(tmpDir, id);
    await fs.mkdir(dataDir, { recursive: true });

    const adapter = new InMemoryAdapter({
      id,
      address: '127.0.0.1',
      port: 5000 + i,
    });
    const transport: Transport = adapter;

    const seedNodes = i === 0 ? [] : [nodeIds[0]];
    const bootstrapConfig = new BootstrapConfig(
      seedNodes,
      500,
      20,
      false,
      { heartbeatInterval: 20, failureTimeout: 200, deadTimeout: 400 },
      {},
      {},
      {},
    );

    const clusterManager = new ClusterManager(id, transport, bootstrapConfig);
    const peer = new PeerMessaging(id, transport, clusterManager, {
      defaultTimeoutMs: 2000,
    });

    const raftCfg: RaftConfig = {
      ...DEFAULT_RAFT_CONFIG,
      dataDir,
      timerConfig: {
        electionTimeoutMinMs: 100,
        electionTimeoutMaxMs: 200,
        heartbeatIntervalMs: 30,
      },
      proposalTimeoutMs: 5000,
      snapshotThreshold: 10000,
    };

    const raftLog = new RaftLog(dataDir);
    const stateStore = new RaftPersistentStateStore(dataDir);
    const stateMachine = new CounterStateMachine(initialConfig);
    const rpcRouter = new RaftRpcRouter(peer, id);
    const snapshotManager = new RaftSnapshotManager(
      dataDir,
      raftCfg.snapshotThreshold,
    );

    const getAliveMembers = (): string[] => {
      const members: string[] = [];
      for (const [memberId, info] of clusterManager.getMembership()) {
        if (memberId !== id && String((info as { status: string }).status) !== 'DEAD') {
          members.push(memberId);
        }
      }
      return members;
    };

    const raftNode = new RaftNode(
      id,
      raftCfg,
      raftLog,
      stateStore,
      stateMachine,
      rpcRouter,
      getAliveMembers,
      snapshotManager,
    );

    nodes.push({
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
      dataDir,
    });
  }

  // Start in order.
  for (const n of nodes) await n.transport.start();
  for (const n of nodes) await n.clusterManager.start();

  // Wait for cluster convergence (best-effort).
  const convergeDeadline = Date.now() + 5000;
  while (Date.now() < convergeDeadline) {
    if (nodes.every((n) => n.clusterManager.getMembership().size >= size)) break;
    await sleep(20);
  }

  for (const n of nodes) n.peer.start();
  for (const n of nodes) await n.raftNode.start();

  return nodes;
}

async function tearDown(nodes: CounterNode[], tmpDir: string): Promise<void> {
  for (const n of [...nodes].reverse()) {
    try {
      await n.raftNode.stop();
    } catch {
      /* noop */
    }
    try {
      n.peer.stop();
    } catch {
      /* noop */
    }
    try {
      await n.clusterManager.stop();
    } catch {
      /* noop */
    }
    try {
      await n.transport.stop();
    } catch {
      /* noop */
    }
  }
  InMemoryAdapter.clearPartitions();
  InMemoryAdapter.clearDelays();
  InMemoryAdapter.clearRegistry();
  try {
    await fs.rm(tmpDir, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

async function waitForLeader(
  nodes: CounterNode[],
  timeoutMs = 10000,
): Promise<CounterNode> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const n of nodes) {
      if (n.raftNode.isRunning() && n.raftNode.isLeader()) return n;
    }
    await sleep(20);
  }
  throw new Error(`No leader elected within ${timeoutMs}ms`);
}

async function waitForCounter(
  nodes: CounterNode[],
  expected: number,
  timeoutMs = 10000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (nodes.every((n) => n.stateMachine.getValue() === expected)) return;
    await sleep(20);
  }
  const seen = nodes.map((n) => `${n.id}=${n.stateMachine.getValue()}`).join(', ');
  throw new Error(
    `Counter did not converge to ${expected} within ${timeoutMs}ms; saw ${seen}`,
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('Custom state machine integration (CounterStateMachine)', () => {
  jest.setTimeout(30_000);

  let tmpDir: string;
  let nodes: CounterNode[] = [];

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'counter-raft-'));
    nodes = await buildCluster(3, tmpDir);
  });

  afterAll(async () => {
    await tearDown(nodes, tmpDir);
  });

  it('elects a leader and replicates 100 increments to all 3 nodes', async () => {
    const leader = await waitForLeader(nodes);

    // Propose 100 increments through the leader. Each adds 1 to the counter.
    for (let i = 0; i < 100; i++) {
      await leader.raftNode.propose({ type: 'increment', delta: 1 } as never);
    }

    // Counter should converge to 100 across all three nodes.
    await waitForCounter(nodes, 100);

    for (const n of nodes) {
      expect(n.stateMachine.getValue()).toBe(100);
      expect(n.stateMachine.lastAppliedIndex).toBeGreaterThanOrEqual(100);
    }
  });
});
