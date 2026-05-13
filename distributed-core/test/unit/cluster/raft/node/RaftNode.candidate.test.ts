/**
 * RaftNode — candidate behaviour tests.
 *
 * Focuses on:
 *   - Starting election on timeout
 *   - Winning election with majority → becomes leader
 *   - Losing election → stays candidate
 *   - Stepping down on AppendEntries with current term
 *   - Stepping down on higher term
 */

import { RaftNode } from '../../../../../src/cluster/raft/node/RaftNode';
import type { RaftConfig, RaftLogEntry } from '../../../../../src/cluster/raft/types';
import type { IRaftLog } from '../../../../../src/cluster/raft/log/RaftLog';
import type { RaftPersistentStateStore } from '../../../../../src/cluster/raft/state/RaftPersistentStateStore';
import { RaftStateMachine } from '../../../../../src/cluster/raft/state/RaftStateMachine';
import type { RaftRpcRouter } from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';

// ---------------------------------------------------------------------------
// Mock factories (same as follower tests)
// ---------------------------------------------------------------------------

function createMockLog(): jest.Mocked<IRaftLog> {
  return {
    append: jest.fn().mockResolvedValue(undefined),
    getEntry: jest.fn().mockResolvedValue(null),
    getEntries: jest.fn().mockResolvedValue([]),
    getLastEntry: jest.fn().mockResolvedValue({ index: 0, term: 0 }),
    getTerm: jest.fn().mockResolvedValue(0),
    truncateFrom: jest.fn().mockResolvedValue(undefined),
    truncateBefore: jest.fn().mockResolvedValue(undefined),
    getFirstIndex: jest.fn().mockResolvedValue(0),
    getEntryCount: jest.fn().mockReturnValue(0),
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

describe('RaftNode — candidate behaviour', () => {
  let node: RaftNode;
  let mockLog: jest.Mocked<IRaftLog>;
  let mockStateStore: jest.Mocked<RaftPersistentStateStore>;
  let mockRpcRouter: jest.Mocked<RaftRpcRouter>;
  let stateMachine: RaftStateMachine;
  let aliveMembers: string[];
  let registeredHandlers: Record<string, ((req: any, from: string) => Promise<any>) | undefined>;

  beforeEach(async () => {
    jest.useFakeTimers();

    mockLog = createMockLog();
    mockStateStore = createMockStateStore();
    mockRpcRouter = createMockRpcRouter();
    stateMachine = new RaftStateMachine('node-1', { members: ['node-1', 'node-2', 'node-3'] });
    aliveMembers = ['node-1', 'node-2', 'node-3'];
    registeredHandlers = {};

    mockRpcRouter.onRequestVote.mockImplementation((h) => { registeredHandlers.requestVote = h; });
    mockRpcRouter.onPreVote.mockImplementation((h) => { registeredHandlers.preVote = h; });
    mockRpcRouter.onAppendEntries.mockImplementation((h) => { registeredHandlers.appendEntries = h; });
    mockRpcRouter.onInstallSnapshot.mockImplementation((h) => { registeredHandlers.installSnapshot = h; });
    mockRpcRouter.onClientWrite.mockImplementation((h) => { registeredHandlers.clientWrite = h; });
    mockRpcRouter.onClientRead.mockImplementation((h) => { registeredHandlers.clientRead = h; });

    // Default: peers grant votes.
    mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: true });
    // Default: appendEntries succeeds (for leader heartbeats).
    mockRpcRouter.appendEntries.mockResolvedValue({ term: 1, success: true, matchIndex: 0 });

    node = new RaftNode(
      'node-1',
      defaultConfig(),
      mockLog,
      mockStateStore,
      stateMachine,
      mockRpcRouter,
      () => aliveMembers,
    );

    await node.start();
  });

  afterEach(async () => {
    await node.stop();
    jest.useRealTimers();
  });

  it('starts election on election timeout', async () => {
    expect(node.getRole()).toBe('follower');

    // Advance time past the max election timeout to trigger an election.
    jest.advanceTimersByTime(350);

    // Allow the async election to complete.
    await jest.advanceTimersByTimeAsync(0);
    // Flush microtasks.
    await Promise.resolve();

    // The node should have requested votes from peers.
    expect(mockRpcRouter.requestVote).toHaveBeenCalled();
  });

  it('wins election with majority and becomes leader', async () => {
    // Peers grant votes.
    mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: true });

    // Trigger the election timeout.
    jest.advanceTimersByTime(350);
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    // Node should be leader after winning the election.
    expect(node.getRole()).toBe('leader');
    expect(node.getLeaderId()).toBe('node-1');
    expect(node.getCurrentTerm()).toBe(1);
  });

  it('appends noop entry on becoming leader', async () => {
    mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: true });

    jest.advanceTimersByTime(350);
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    // The log should have had a noop entry appended.
    expect(mockLog.append).toHaveBeenCalled();
    const appendCalls = mockLog.append.mock.calls;
    const lastAppend = appendCalls[appendCalls.length - 1][0];
    expect(lastAppend).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: { type: 'noop' },
          term: 1,
        }),
      ]),
    );
  });

  it('stays candidate when election loses (no majority)', async () => {
    // Peers deny votes.
    mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: false });

    jest.advanceTimersByTime(350);
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    // Node should still be candidate (not leader, not follower).
    expect(node.getRole()).toBe('candidate');
  });

  it('steps down on AppendEntries with current or higher term', async () => {
    // First trigger election to become candidate.
    mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: false });
    jest.advanceTimersByTime(350);
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(node.getRole()).toBe('candidate');

    // Now send an AppendEntries with the candidate's term — another node won.
    await registeredHandlers.appendEntries!(
      {
        term: 1,
        leaderId: 'node-2',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      },
      'node-2',
    );

    expect(node.getRole()).toBe('follower');
    expect(node.getLeaderId()).toBe('node-2');
  });

  it('steps down on higher term from RequestVote response', async () => {
    // During election, a peer reports a higher term.
    mockRpcRouter.requestVote.mockResolvedValue({ term: 10, voteGranted: false });

    jest.advanceTimersByTime(350);
    await jest.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    // The node should step down to follower with the higher term.
    expect(node.getRole()).toBe('follower');
    expect(node.getCurrentTerm()).toBe(10);
  });
});
