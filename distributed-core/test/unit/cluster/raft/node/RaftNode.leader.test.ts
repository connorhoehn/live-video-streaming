/**
 * RaftNode — leader behaviour tests.
 *
 * Focuses on:
 *   - Sending heartbeats periodically
 *   - Proposing entries and resolving on commit
 *   - Rejecting proposals with NotLeaderError when not leader
 *   - Stepping down on higher term
 *   - Rejecting all pending proposals on step down
 *   - proposeWithDedup deduplicates requests
 *   - readIndex confirms leadership
 */

import { RaftNode } from '../../../../../src/cluster/raft/node/RaftNode';
import { NotLeaderError, LeadershipLostError, RaftTimeoutError } from '../../../../../src/cluster/raft/errors';
import type { RaftConfig, RaftLogEntry } from '../../../../../src/cluster/raft/types';
import type { IRaftLog } from '../../../../../src/cluster/raft/log/RaftLog';
import type { RaftPersistentStateStore } from '../../../../../src/cluster/raft/state/RaftPersistentStateStore';
import { RaftStateMachine } from '../../../../../src/cluster/raft/state/RaftStateMachine';
import type { RaftRpcRouter } from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';

// ---------------------------------------------------------------------------
// Mock factories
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
    truncateBefore: jest.fn().mockResolvedValue(undefined),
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

function defaultConfig(): RaftConfig {
  return {
    timerConfig: {
      electionTimeoutMinMs: 150,
      electionTimeoutMaxMs: 300,
      heartbeatIntervalMs: 50,
    },
    snapshotThreshold: 10_000,
    maxBatchSize: 100,
    preVoteEnabled: false,
    leaseReadEnabled: false,
    dataDir: '/tmp/test-raft',
    maxClockDriftMs: 50,
    staleReadsAllowed: false,
    proposalTimeoutMs: 5_000,
  };
}

// ---------------------------------------------------------------------------
// Helper: create a RaftNode and promote it to leader
// ---------------------------------------------------------------------------

async function createLeaderNode(): Promise<{
  node: RaftNode;
  mockLog: jest.Mocked<IRaftLog>;
  mockStateStore: jest.Mocked<RaftPersistentStateStore>;
  mockRpcRouter: jest.Mocked<RaftRpcRouter>;
  stateMachine: RaftStateMachine;
  aliveMembers: string[];
  registeredHandlers: Record<string, ((req: any, from: string) => Promise<any>) | undefined>;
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

  // Peers grant votes.
  mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: true });
  // AppendEntries succeeds with matching term.
  mockRpcRouter.appendEntries.mockImplementation(async (_targetId, req) => ({
    term: req.term,
    success: true,
    matchIndex: req.entries.length > 0
      ? req.entries[req.entries.length - 1].index
      : req.prevLogIndex,
  }));

  const node = new RaftNode(
    'node-1',
    defaultConfig(),
    mockLog,
    mockStateStore,
    stateMachine,
    mockRpcRouter,
    () => aliveMembers,
  );

  await node.start();

  // Trigger election timeout to become candidate then leader.
  jest.advanceTimersByTime(350);
  await jest.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  // Flush any remaining microtasks.
  await jest.advanceTimersByTimeAsync(0);

  return { node, mockLog, mockStateStore, mockRpcRouter, stateMachine, aliveMembers, registeredHandlers };
}

describe('RaftNode — leader behaviour', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('becomes leader after winning election', async () => {
    const { node } = await createLeaderNode();
    expect(node.getRole()).toBe('leader');
    expect(node.getLeaderId()).toBe('node-1');
    expect(node.getCurrentTerm()).toBe(1);
    await node.stop();
  });

  it('sends heartbeats periodically', async () => {
    const { node, mockRpcRouter } = await createLeaderNode();

    // Clear call counts from election/noop replication.
    mockRpcRouter.appendEntries.mockClear();

    // Advance time by one heartbeat interval.
    jest.advanceTimersByTime(50);
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    // Should have sent heartbeats to the 2 peers.
    expect(mockRpcRouter.appendEntries).toHaveBeenCalled();
    await node.stop();
  });

  it('proposes entries and resolves on commit', async () => {
    const { node, mockRpcRouter } = await createLeaderNode();

    // Peers ack the append.
    mockRpcRouter.appendEntries.mockImplementation(async (_targetId, req) => ({
      term: req.term,
      success: true,
      matchIndex: req.entries.length > 0
        ? req.entries[req.entries.length - 1].index
        : req.prevLogIndex,
    }));

    const resultPromise = node.propose({ type: 'noop' });

    // Let the replication fire-and-forget run.
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    const result = await resultPromise;
    expect(result.index).toBeGreaterThan(0);
    await node.stop();
  });

  it('rejects proposals with NotLeaderError after stop', async () => {
    const { node } = await createLeaderNode();
    await node.stop();

    await expect(node.propose({ type: 'noop' })).rejects.toThrow(NotLeaderError);
  });

  it('steps down on higher term from AppendEntries', async () => {
    const { node, registeredHandlers } = await createLeaderNode();
    expect(node.getRole()).toBe('leader');

    // Receive AppendEntries with a higher term.
    await registeredHandlers.appendEntries!(
      {
        term: 10,
        leaderId: 'node-3',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      },
      'node-3',
    );

    expect(node.getRole()).toBe('follower');
    expect(node.getCurrentTerm()).toBe(10);
    expect(node.getLeaderId()).toBe('node-3');
    await node.stop();
  });

  it('rejects all pending proposals on step down', async () => {
    const { node, mockRpcRouter, registeredHandlers } = await createLeaderNode();

    // Make appendEntries hang forever so the proposal stays pending.
    mockRpcRouter.appendEntries.mockImplementation(
      () => new Promise(() => { /* never resolves */ }),
    );

    const proposalPromise = node.propose({ type: 'noop' });

    // Give the replication a chance to be triggered.
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    // Step down by receiving a higher term.
    await registeredHandlers.appendEntries!(
      {
        term: 100,
        leaderId: 'node-3',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      },
      'node-3',
    );

    await expect(proposalPromise).rejects.toThrow(LeadershipLostError);
    await node.stop();
  });

  it('proposeWithDedup returns cached response for duplicate', async () => {
    const { node, mockRpcRouter } = await createLeaderNode();

    // Peers ack immediately.
    mockRpcRouter.appendEntries.mockImplementation(async (_targetId, req) => ({
      term: req.term,
      success: true,
      matchIndex: req.entries.length > 0
        ? req.entries[req.entries.length - 1].index
        : req.prevLogIndex,
    }));

    // First request goes through.
    const firstPromise = node.proposeWithDedup('client-1', 1, { type: 'noop' });
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    const firstResult = await firstPromise;
    expect(firstResult.index).toBeGreaterThan(0);

    // Duplicate request should return immediately with cached response.
    const dupResult = await node.proposeWithDedup('client-1', 1, { type: 'noop' });
    expect(dupResult.index).toBe(-1); // Sentinel for cached
    expect(dupResult.result).toBe(firstResult.result);

    await node.stop();
  });

  it('readIndex returns commitIndex when leadership confirmed', async () => {
    const { node, mockRpcRouter } = await createLeaderNode();

    // Peers respond to heartbeats.
    mockRpcRouter.appendEntries.mockResolvedValue({
      term: 1,
      success: true,
      matchIndex: 0,
    });

    const readIdx = await node.readIndex();
    // The commitIndex should be >= 0.
    expect(typeof readIdx).toBe('number');
    expect(readIdx).toBeGreaterThanOrEqual(0);
    await node.stop();
  });

  it('readIndex throws NotLeaderError when peers do not respond', async () => {
    const { node, mockRpcRouter } = await createLeaderNode();

    // All peers fail to respond.
    mockRpcRouter.appendEntries.mockRejectedValue(new Error('network error'));

    await expect(node.readIndex()).rejects.toThrow(NotLeaderError);
    await node.stop();
  });

  it('readIndex works in single-node cluster (always leader)', async () => {
    // Create a single-node cluster.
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
    mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: true });
    mockRpcRouter.appendEntries.mockResolvedValue({ term: 1, success: true, matchIndex: 0 });

    const node = new RaftNode(
      'node-1',
      defaultConfig(),
      mockLog,
      mockStateStore,
      stateMachine,
      mockRpcRouter,
      () => ['node-1'], // Only self
    );

    await node.start();

    // Trigger election — no peers means instant win.
    jest.advanceTimersByTime(350);
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(node.getRole()).toBe('leader');
    const readIdx = await node.readIndex();
    expect(typeof readIdx).toBe('number');

    await node.stop();
  });

  it('proposal rejects when leader cannot make progress (timeout or quorum-loss)', async () => {
    const { node, mockRpcRouter } = await createLeaderNode();

    // Make appendEntries hang forever so the entry is never committed AND
    // peers never respond — both paths should fail proposal eventually.
    mockRpcRouter.appendEntries.mockImplementation(
      () => new Promise(() => { /* never resolves */ }),
    );

    // With CheckQuorum, a leader that can't reach peers loses quorum within
    // the staleness window (electionTimeoutMaxMs) and steps down BEFORE the
    // 500ms proposal timeout would fire. Pending proposals are rejected with
    // LeadershipLostError. This is the correct behavior — clients learn
    // immediately that the write didn't make progress, instead of waiting
    // for an arbitrary deadline.
    const proposalPromise = node.propose({ type: 'noop' }, 500);
    const assertion = expect(proposalPromise).rejects.toThrow(LeadershipLostError);

    // Flush microtasks (append queue + replication fire-and-forget).
    await jest.advanceTimersByTimeAsync(0);

    // Advance past the CheckQuorum staleness window.
    jest.advanceTimersByTime(600);

    await assertion;
    await node.stop();
  });
});
