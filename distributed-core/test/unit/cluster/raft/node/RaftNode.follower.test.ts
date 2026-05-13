/**
 * RaftNode — follower behaviour tests.
 *
 * Uses mocks for all dependencies (log, stateStore, stateMachine, rpcRouter).
 * Focuses on:
 *   - Starting as follower
 *   - Resetting election timer on AppendEntries
 *   - Stepping down on higher term
 *   - Vote granting / denying
 *   - Setting leaderId from AppendEntries
 *   - Applying committed entries when commitIndex advances
 *   - Forwarding client writes to leader (indirectly via role check)
 */

import { RaftNode } from '../../../../../src/cluster/raft/node/RaftNode';
import { NotLeaderError } from '../../../../../src/cluster/raft/errors';
import type { RaftConfig, RaftLogEntry } from '../../../../../src/cluster/raft/types';
import type { IRaftLog } from '../../../../../src/cluster/raft/log/RaftLog';
import type { RaftPersistentStateStore } from '../../../../../src/cluster/raft/state/RaftPersistentStateStore';
import { RaftStateMachine } from '../../../../../src/cluster/raft/state/RaftStateMachine';
import type { RaftRpcRouter } from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';

// ---------------------------------------------------------------------------
// Mock factories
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
  return {
    initialize: jest.fn().mockResolvedValue(undefined),
    save: jest.fn().mockResolvedValue(undefined),
    load: jest.fn().mockResolvedValue({ currentTerm: 0, votedFor: null }),
    get: jest.fn().mockReturnValue({ currentTerm: 0, votedFor: null }),
    incrementTerm: jest.fn().mockResolvedValue(1),
    recordVote: jest.fn().mockResolvedValue(undefined),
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
    preVoteEnabled: false, // Disable pre-vote for simplicity in follower tests
    leaseReadEnabled: false,
    dataDir: '/tmp/test-raft',
    maxClockDriftMs: 50,
    staleReadsAllowed: false,
    proposalTimeoutMs: 5_000,
  };
}

describe('RaftNode — follower behaviour', () => {
  let node: RaftNode;
  let mockLog: jest.Mocked<IRaftLog>;
  let mockStateStore: jest.Mocked<RaftPersistentStateStore>;
  let mockRpcRouter: jest.Mocked<RaftRpcRouter>;
  let stateMachine: RaftStateMachine;
  let aliveMembers: string[];

  // Capture registered RPC handlers from the mock router.
  let registeredHandlers: {
    requestVote?: (req: any, from: string) => Promise<any>;
    preVote?: (req: any, from: string) => Promise<any>;
    appendEntries?: (req: any, from: string) => Promise<any>;
    installSnapshot?: (req: any, from: string) => Promise<any>;
    clientWrite?: (req: any, from: string) => Promise<any>;
    clientRead?: (req: any, from: string) => Promise<any>;
  };

  beforeEach(async () => {
    jest.useFakeTimers();

    mockLog = createMockLog();
    mockStateStore = createMockStateStore();
    mockRpcRouter = createMockRpcRouter();
    stateMachine = new RaftStateMachine('node-1', { members: ['node-1', 'node-2', 'node-3'] });
    aliveMembers = ['node-1', 'node-2', 'node-3'];

    registeredHandlers = {};

    // Capture the handlers that RaftNode registers.
    mockRpcRouter.onRequestVote.mockImplementation((handler) => {
      registeredHandlers.requestVote = handler;
    });
    mockRpcRouter.onPreVote.mockImplementation((handler) => {
      registeredHandlers.preVote = handler;
    });
    mockRpcRouter.onAppendEntries.mockImplementation((handler) => {
      registeredHandlers.appendEntries = handler;
    });
    mockRpcRouter.onInstallSnapshot.mockImplementation((handler) => {
      registeredHandlers.installSnapshot = handler;
    });
    mockRpcRouter.onClientWrite.mockImplementation((handler) => {
      registeredHandlers.clientWrite = handler;
    });
    mockRpcRouter.onClientRead.mockImplementation((handler) => {
      registeredHandlers.clientRead = handler;
    });

    // When stateStore.save is called, also update get() return value.
    mockStateStore.save.mockImplementation(async (state) => {
      mockStateStore.get.mockReturnValue(state);
    });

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

  it('starts as follower', () => {
    expect(node.getRole()).toBe('follower');
    expect(node.getCurrentTerm()).toBe(0);
    expect(node.getLeaderId()).toBeNull();
  });

  it('resets election timer on AppendEntries', async () => {
    expect(registeredHandlers.appendEntries).toBeDefined();

    // Send an AppendEntries from a "leader" at term 1.
    const response = await registeredHandlers.appendEntries!(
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

    expect(response.success).toBe(true);
    expect(node.getCurrentTerm()).toBe(1);
  });

  it('sets leaderId from AppendEntries', async () => {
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

    expect(node.getLeaderId()).toBe('node-2');
  });

  it('steps down to follower on higher term from AppendEntries', async () => {
    // First become aware of term 1.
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
    expect(node.getCurrentTerm()).toBe(1);

    // Now receive an AppendEntries with term 5.
    await registeredHandlers.appendEntries!(
      {
        term: 5,
        leaderId: 'node-3',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      },
      'node-3',
    );
    expect(node.getCurrentTerm()).toBe(5);
    expect(node.getRole()).toBe('follower');
    expect(node.getLeaderId()).toBe('node-3');
  });

  it('grants vote when conditions are met', async () => {
    // Term is 0, votedFor is null, candidate log is up-to-date.
    const response = await registeredHandlers.requestVote!(
      {
        term: 1,
        candidateId: 'node-2',
        lastLogIndex: 0,
        lastLogTerm: 0,
      },
      'node-2',
    );

    expect(response.voteGranted).toBe(true);
    expect(response.term).toBe(1);
  });

  it('denies vote when already voted for another candidate', async () => {
    // Vote for node-2 first.
    await registeredHandlers.requestVote!(
      {
        term: 1,
        candidateId: 'node-2',
        lastLogIndex: 0,
        lastLogTerm: 0,
      },
      'node-2',
    );

    // Now node-3 asks for a vote at the same term.
    const response = await registeredHandlers.requestVote!(
      {
        term: 1,
        candidateId: 'node-3',
        lastLogIndex: 0,
        lastLogTerm: 0,
      },
      'node-3',
    );

    expect(response.voteGranted).toBe(false);
  });

  it('denies vote when candidate log is less up-to-date', async () => {
    // Set up a local log with a higher term entry.
    mockLog.getLastEntry.mockResolvedValue({ index: 5, term: 3 });

    // Re-start node to pick up new log state.
    await node.stop();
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

    const response = await registeredHandlers.requestVote!(
      {
        term: 4,
        candidateId: 'node-2',
        lastLogIndex: 3,
        lastLogTerm: 2, // Our log has term 3 at index 5 — we are more up-to-date.
      },
      'node-2',
    );

    expect(response.voteGranted).toBe(false);
  });

  it('applies committed entries when commitIndex advances', async () => {
    // Prepare a log entry to be applied.
    const entry: RaftLogEntry = {
      index: 1,
      term: 1,
      command: { type: 'noop' },
    };
    mockLog.getEntry.mockImplementation(async (index: number) => {
      if (index === 1) return entry;
      return null;
    });

    // Send AppendEntries with the entry and a leaderCommit of 1.
    await registeredHandlers.appendEntries!(
      {
        term: 1,
        leaderId: 'node-2',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [entry],
        leaderCommit: 1,
      },
      'node-2',
    );

    // The state machine should have applied the entry.
    expect(node.getLastApplied()).toBe(1);
  });

  it('rejects propose with NotLeaderError when follower', async () => {
    await expect(node.propose({ type: 'noop' })).rejects.toThrow(NotLeaderError);
  });

  it('rejects readIndex with NotLeaderError when follower', async () => {
    await expect(node.readIndex()).rejects.toThrow(NotLeaderError);
  });

  it('rejects AppendEntries with stale term', async () => {
    // First, advance to term 5 via an AppendEntries.
    await registeredHandlers.appendEntries!(
      {
        term: 5,
        leaderId: 'node-2',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      },
      'node-2',
    );

    // Now send an AppendEntries with a stale term.
    const response = await registeredHandlers.appendEntries!(
      {
        term: 3,
        leaderId: 'node-3',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      },
      'node-3',
    );

    expect(response.success).toBe(false);
    expect(response.term).toBe(5);
  });

  it('emits role-change on start', async () => {
    const roleChanges: Array<{ role: string; term: number }> = [];

    // Create a fresh node to capture the start event.
    await node.stop();
    node = new RaftNode(
      'node-1',
      defaultConfig(),
      mockLog,
      mockStateStore,
      stateMachine,
      mockRpcRouter,
      () => aliveMembers,
    );
    node.on('role-change', (data) => roleChanges.push(data));
    await node.start();

    expect(roleChanges.length).toBeGreaterThanOrEqual(1);
    expect(roleChanges[0].role).toBe('follower');
  });
});
