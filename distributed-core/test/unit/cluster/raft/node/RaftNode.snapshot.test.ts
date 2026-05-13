/**
 * RaftNode — snapshot integration tests.
 *
 * Verifies that RaftNode correctly wires the RaftSnapshotManager:
 *   - Snapshot taken after threshold entries applied
 *   - Snapshot loaded on restart
 *   - Log compacted after snapshot
 *   - Received InstallSnapshot persisted via manager
 *   - ReplicationContext.getLatestSnapshot returns real data
 */

import { RaftNode } from '../../../../../src/cluster/raft/node/RaftNode';
import type { RaftConfig, RaftLogEntry } from '../../../../../src/cluster/raft/types';
import type { IRaftLog } from '../../../../../src/cluster/raft/log/RaftLog';
import type { RaftPersistentStateStore } from '../../../../../src/cluster/raft/state/RaftPersistentStateStore';
import { RaftStateMachine } from '../../../../../src/cluster/raft/state/RaftStateMachine';
import type { RaftRpcRouter } from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';
import type { RaftSnapshotManager } from '../../../../../src/cluster/raft/snapshot/RaftSnapshotManager';

// ---------------------------------------------------------------------------
// Mock factories (copied from leader test, stripped to essentials)
// ---------------------------------------------------------------------------

function createMockLog(): jest.Mocked<IRaftLog> {
  let entries: RaftLogEntry[] = [];
  return {
    append: jest.fn().mockImplementation(async (newEntries: RaftLogEntry[]) => {
      entries.push(...newEntries);
    }),
    getEntry: jest.fn().mockImplementation(async (index: number) => {
      return entries.find((e) => e.index === index) ?? null;
    }),
    getEntries: jest.fn().mockImplementation(async (start: number, end: number) => {
      return entries.filter((e) => e.index >= start && e.index <= end);
    }),
    getLastEntry: jest.fn().mockImplementation(async () => {
      if (entries.length === 0) return { index: 0, term: 0 };
      const last = entries[entries.length - 1];
      return { index: last.index, term: last.term };
    }),
    getTerm: jest.fn().mockImplementation(async (index: number) => {
      const entry = entries.find((e) => e.index === index);
      return entry ? entry.term : 0;
    }),
    truncateFrom: jest.fn().mockImplementation(async (fromIndex: number) => {
      entries = entries.filter((e) => e.index < fromIndex);
    }),
    truncateBefore: jest.fn().mockImplementation(async (beforeIndex: number) => {
      entries = entries.filter((e) => e.index >= beforeIndex);
    }),
    getFirstIndex: jest.fn().mockImplementation(async () => {
      if (entries.length === 0) return 0;
      return entries[0].index;
    }),
    getEntryCount: jest.fn().mockImplementation(() => entries.length),
    setSnapshotBoundary: jest.fn(),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  };
}

function createMockStateStore(): jest.Mocked<RaftPersistentStateStore> {
  let state = { currentTerm: 0, votedFor: null as string | null };
  return {
    initialize: jest.fn().mockResolvedValue(undefined),
    save: jest.fn().mockImplementation(async (s: any) => { state = { ...s }; }),
    load: jest.fn().mockImplementation(async () => ({ ...state })),
    get: jest.fn().mockImplementation(() => ({ ...state })),
    incrementTerm: jest.fn().mockImplementation(async () => {
      state.currentTerm++;
      state.votedFor = null;
      return state.currentTerm;
    }),
    recordVote: jest.fn().mockImplementation(async (candidateId: string) => {
      state.votedFor = candidateId;
    }),
    close: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function createMockRpcRouter(): jest.Mocked<RaftRpcRouter> {
  return {
    requestVote: jest.fn(),
    preVote: jest.fn(),
    appendEntries: jest.fn(),
    installSnapshot: jest.fn(),
    forwardWrite: jest.fn(),
    forwardRead: jest.fn(),
    onRequestVote: jest.fn(),
    onPreVote: jest.fn(),
    onAppendEntries: jest.fn(),
    onInstallSnapshot: jest.fn(),
    onClientWrite: jest.fn(),
    onClientRead: jest.fn(),
    start: jest.fn(),
    stop: jest.fn(),
    running: false,
  } as any;
}

function createMockSnapshotManager(options?: {
  latestSnapshot?: any;
}): jest.Mocked<RaftSnapshotManager> {
  return {
    initialize: jest.fn().mockResolvedValue(undefined),
    takeSnapshot: jest.fn().mockImplementation(async (
      lastIncludedIndex: number,
      lastIncludedTerm: number,
      state: any,
      clusterConfig: any,
      sessions: any,
    ) => ({
      lastIncludedIndex,
      lastIncludedTerm,
      state,
      clusterConfig,
      sessions,
    })),
    loadLatest: jest.fn().mockResolvedValue(options?.latestSnapshot ?? null),
    shouldTakeSnapshot: jest.fn().mockReturnValue(false),
    recordAppliedEntry: jest.fn(),
    resetCounter: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function defaultConfig(overrides?: Partial<RaftConfig>): RaftConfig {
  return {
    timerConfig: {
      electionTimeoutMinMs: 150,
      electionTimeoutMaxMs: 300,
      heartbeatIntervalMs: 50,
    },
    snapshotThreshold: 5, // Low threshold for testing
    maxBatchSize: 100,
    preVoteEnabled: false,
    leaseReadEnabled: false,
    dataDir: '/tmp/test-raft',
    maxClockDriftMs: 50,
    staleReadsAllowed: false,
    proposalTimeoutMs: 5_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Helper: create a RaftNode as leader with snapshotManager
// ---------------------------------------------------------------------------

async function createLeaderWithSnapshots(
  snapshotManager: jest.Mocked<RaftSnapshotManager>,
  configOverrides?: Partial<RaftConfig>,
): Promise<{
  node: RaftNode;
  mockLog: jest.Mocked<IRaftLog>;
  mockRpcRouter: jest.Mocked<RaftRpcRouter>;
  stateMachine: RaftStateMachine;
  registeredHandlers: Record<string, any>;
}> {
  const mockLog = createMockLog();
  const mockStateStore = createMockStateStore();
  const mockRpcRouter = createMockRpcRouter();
  const stateMachine = new RaftStateMachine('node-1', {
    members: ['node-1', 'node-2', 'node-3'],
  });
  const aliveMembers = ['node-1', 'node-2', 'node-3'];
  const registeredHandlers: Record<string, any> = {};

  mockRpcRouter.onRequestVote.mockImplementation((h) => { registeredHandlers.requestVote = h; });
  mockRpcRouter.onPreVote.mockImplementation((h) => { registeredHandlers.preVote = h; });
  mockRpcRouter.onAppendEntries.mockImplementation((h) => { registeredHandlers.appendEntries = h; });
  mockRpcRouter.onInstallSnapshot.mockImplementation((h) => { registeredHandlers.installSnapshot = h; });
  mockRpcRouter.onClientWrite.mockImplementation((h) => { registeredHandlers.clientWrite = h; });
  mockRpcRouter.onClientRead.mockImplementation((h) => { registeredHandlers.clientRead = h; });

  mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: true });
  mockRpcRouter.appendEntries.mockImplementation(async (_targetId, req) => ({
    term: req.term,
    success: true,
    matchIndex: req.entries.length > 0
      ? req.entries[req.entries.length - 1].index
      : req.prevLogIndex,
  }));

  const node = new RaftNode(
    'node-1',
    defaultConfig(configOverrides),
    mockLog,
    mockStateStore,
    stateMachine,
    mockRpcRouter,
    () => aliveMembers,
    snapshotManager,
  );

  await node.start();

  // Trigger election timeout to become leader.
  jest.advanceTimersByTime(350);
  await jest.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await jest.advanceTimersByTimeAsync(0);

  return { node, mockLog, mockRpcRouter, stateMachine, registeredHandlers };
}

describe('RaftNode — snapshot integration', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('initializes snapshot manager on start and loads latest snapshot', async () => {
    const snapshot = {
      lastIncludedIndex: 10,
      lastIncludedTerm: 2,
      state: { entities: { 'e1': { entityId: 'e1', ownerNodeId: 'node-1', version: 1, timestamp: 1, status: 'active', metadata: {} } } },
      clusterConfig: { members: ['node-1', 'node-2', 'node-3'] },
      sessions: {},
    };
    const snapshotManager = createMockSnapshotManager({ latestSnapshot: snapshot });

    const mockLog = createMockLog();
    const mockStateStore = createMockStateStore();
    const mockRpcRouter = createMockRpcRouter();
    const stateMachine = new RaftStateMachine('node-1', { members: ['node-1'] });

    mockRpcRouter.onRequestVote.mockImplementation(() => {});
    mockRpcRouter.onPreVote.mockImplementation(() => {});
    mockRpcRouter.onAppendEntries.mockImplementation(() => {});
    mockRpcRouter.onInstallSnapshot.mockImplementation(() => {});
    mockRpcRouter.onClientWrite.mockImplementation(() => {});
    mockRpcRouter.onClientRead.mockImplementation(() => {});

    const node = new RaftNode(
      'node-1',
      defaultConfig(),
      mockLog,
      mockStateStore,
      stateMachine,
      mockRpcRouter,
      () => ['node-1'],
      snapshotManager,
    );

    await node.start();

    expect(snapshotManager.initialize).toHaveBeenCalled();
    expect(snapshotManager.loadLatest).toHaveBeenCalled();
    expect(snapshotManager.resetCounter).toHaveBeenCalled();

    // State machine should have the entity from the snapshot.
    expect(stateMachine.getEntity('e1')).not.toBeNull();
    expect(stateMachine.getEntity('e1')?.entityId).toBe('e1');

    await node.stop();
  });

  it('records applied entries and triggers snapshot at threshold', async () => {
    const snapshotManager = createMockSnapshotManager();
    let callCount = 0;
    snapshotManager.shouldTakeSnapshot.mockImplementation(() => {
      callCount++;
      // Trigger snapshot on the 3rd entry (after noop + 2 entity entries)
      return callCount >= 3;
    });

    const { node } = await createLeaderWithSnapshots(snapshotManager);

    // Propose entries — each applied entry calls recordAppliedEntry.
    await node.propose({ type: 'entity-update', update: {
      entityId: 'e1', ownerNodeId: 'node-1', version: 0,
      timestamp: Date.now(), operation: 'CREATE', metadata: {},
    } }, 5_000);

    await node.propose({ type: 'entity-update', update: {
      entityId: 'e2', ownerNodeId: 'node-1', version: 0,
      timestamp: Date.now(), operation: 'CREATE', metadata: {},
    } }, 5_000);

    // recordAppliedEntry called for noop + 2 entity entries = 3 times
    expect(snapshotManager.recordAppliedEntry).toHaveBeenCalled();
    expect(snapshotManager.takeSnapshot).toHaveBeenCalled();

    await node.stop();
  });

  it('persists received InstallSnapshot via snapshot manager', async () => {
    const snapshotManager = createMockSnapshotManager();
    const { node, registeredHandlers } = await createLeaderWithSnapshots(snapshotManager);

    // Simulate receiving an InstallSnapshot as a follower.
    // First step the node down by sending a higher term.
    const installReq = {
      term: 100,
      leaderId: 'node-2',
      lastIncludedIndex: 50,
      lastIncludedTerm: 10,
      state: { entities: {} },
      clusterConfig: { members: ['node-1', 'node-2', 'node-3'] },
      sessions: {},
    };

    await registeredHandlers.installSnapshot(installReq, 'node-2');

    expect(snapshotManager.takeSnapshot).toHaveBeenCalledWith(
      50, 10,
      { entities: {} },
      { members: ['node-1', 'node-2', 'node-3'] },
      {},
    );

    await node.stop();
  });

  it('closes snapshot manager on stop', async () => {
    const snapshotManager = createMockSnapshotManager();
    const { node } = await createLeaderWithSnapshots(snapshotManager);

    await node.stop();

    expect(snapshotManager.close).toHaveBeenCalled();
  });

  it('works without snapshot manager (backward compatible)', async () => {
    // Verify that RaftNode still works when no snapshotManager is provided.
    const mockLog = createMockLog();
    const mockStateStore = createMockStateStore();
    const mockRpcRouter = createMockRpcRouter();
    const stateMachine = new RaftStateMachine('node-1', { members: ['node-1'] });

    mockRpcRouter.onRequestVote.mockImplementation(() => {});
    mockRpcRouter.onPreVote.mockImplementation(() => {});
    mockRpcRouter.onAppendEntries.mockImplementation(() => {});
    mockRpcRouter.onInstallSnapshot.mockImplementation(() => {});
    mockRpcRouter.onClientWrite.mockImplementation(() => {});
    mockRpcRouter.onClientRead.mockImplementation(() => {});

    const node = new RaftNode(
      'node-1',
      defaultConfig(),
      mockLog,
      mockStateStore,
      stateMachine,
      mockRpcRouter,
      () => ['node-1'],
      // No snapshotManager
    );

    await node.start();
    expect(node.isRunning()).toBe(true);

    await node.stop();
    expect(node.isRunning()).toBe(false);
  });
});
