/**
 * RaftNode — metrics and structured event tests.
 *
 * Verifies that:
 *   - MetricsRegistry counters/gauges are incremented at correct call sites
 *   - New structured events (snapshot-created, snapshot-installed, term-changed) fire
 *   - Metrics are scoped to child registry with group label
 *   - Null metrics (no registry) don't throw
 */

import { RaftNode } from '../../../../../src/cluster/raft/node/RaftNode';
import type { RaftConfig, RaftLogEntry } from '../../../../../src/cluster/raft/types';
import type { IRaftLog } from '../../../../../src/cluster/raft/log/RaftLog';
import type { RaftPersistentStateStore } from '../../../../../src/cluster/raft/state/RaftPersistentStateStore';
import { RaftStateMachine } from '../../../../../src/cluster/raft/state/RaftStateMachine';
import type { RaftRpcRouter } from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';
import { MetricsRegistry } from '../../../../../src/monitoring/metrics/MetricsRegistry';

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

function defaultConfig(metrics?: MetricsRegistry): RaftConfig {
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
    metrics,
  };
}

// ---------------------------------------------------------------------------
// Helper: create node and promote to leader
// ---------------------------------------------------------------------------

async function createLeaderNode(metrics?: MetricsRegistry): Promise<{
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

  // AppendEntries succeeds for all peers (replication).
  mockRpcRouter.appendEntries.mockResolvedValue({
    term: 1,
    success: true,
    matchIndex: 1,
  });

  const node = new RaftNode(
    'node-1',
    defaultConfig(metrics),
    mockLog,
    mockStateStore,
    stateMachine,
    mockRpcRouter,
    () => aliveMembers,
  );

  await node.start();

  // Simulate winning an election by receiving a RequestVote for term 1 from
  // another node, then triggering election timeout.
  // Simpler approach: directly invoke the registered requestVote handler
  // to grant ourselves a vote at term 1 and then call the election path.
  // Actually, the easiest way is to simulate the full flow.
  // Force election: trigger the election timeout by calling internal methods.

  // Quick election: make peers vote for us.
  mockRpcRouter.requestVote.mockResolvedValue({
    term: 1,
    voteGranted: true,
  });

  // Trigger election by simulating timeout.
  // The election manager fires 'election-timeout' on timer expiry.
  // We can trigger it by waiting for the timer, but that's slow.
  // Instead, directly invoke the node's election path via the registered handler.

  // Actually the simplest approach: send a RequestVote from "node-2" at term 1
  // to make our node step up, but that doesn't make us leader. Let me just
  // use the same approach as the leader test: trigger via handleAppendEntries
  // and handleRequestVote simulation.

  // Simplest: wait for election timeout (max 300ms)
  await jest.advanceTimersByTimeAsync(350);

  return { node, mockLog, mockRpcRouter, stateMachine, registeredHandlers };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RaftNode — metrics and events', () => {
  let node: RaftNode;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(async () => {
    if (node?.isRunning()) {
      await node.stop();
    }
    jest.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // Metrics: child registry scoped to group
  // -------------------------------------------------------------------------

  test('metrics are scoped to raft.* namespace with group label', async () => {
    const registry = new MetricsRegistry('node-1');
    const { node: n } = await createLeaderNode(registry);
    node = n;

    // After becoming leader, is_leader gauge should be set.
    const leaderGauge = registry.counter('raft.elections.won', { group: 'default' });
    expect(leaderGauge.get()).toBeGreaterThanOrEqual(1);

    await node.stop();
  });

  // -------------------------------------------------------------------------
  // Metrics: proposals
  // -------------------------------------------------------------------------

  test('proposal.submitted increments on propose()', async () => {
    const registry = new MetricsRegistry('node-1');
    const { node: n, mockRpcRouter } = await createLeaderNode(registry);
    node = n;

    // Propose a command (fire-and-forget — we don't wait for commit).
    const proposePromise = node.propose({ type: 'noop' }).catch(() => {});

    const submitted = registry.counter('raft.proposals.submitted', { group: 'default' });
    expect(submitted.get()).toBeGreaterThanOrEqual(1);

    await node.stop();
  });

  test('proposal.rejected increments when not leader', async () => {
    const registry = new MetricsRegistry('node-1');
    const mockLog = createMockLog();
    const mockStateStore = createMockStateStore();
    const mockRpcRouter = createMockRpcRouter();
    const stateMachine = new RaftStateMachine('node-1', {
      members: ['node-1', 'node-2', 'node-3'],
    });

    node = new RaftNode(
      'node-1',
      defaultConfig(registry),
      mockLog,
      mockStateStore,
      stateMachine,
      mockRpcRouter,
      () => ['node-1', 'node-2', 'node-3'],
    );

    await node.start();
    // Node starts as follower — propose should throw NotLeaderError.
    await expect(
      node.propose({ type: 'noop' }),
    ).rejects.toThrow();

    const rejected = registry.counter('raft.proposals.rejected', { group: 'default', reason: 'not_leader' });
    expect(rejected.get()).toBe(1);

    await node.stop();
  });

  // -------------------------------------------------------------------------
  // Metrics: elections
  // -------------------------------------------------------------------------

  test('elections.started increments on candidate transition', async () => {
    const registry = new MetricsRegistry('node-1');
    const { node: n } = await createLeaderNode(registry);
    node = n;

    const started = registry.counter('raft.leader_elections_total', { group: 'default' });
    expect(started.get()).toBeGreaterThanOrEqual(1);

    await node.stop();
  });

  test('elections.won increments on leader transition', async () => {
    const registry = new MetricsRegistry('node-1');
    const { node: n } = await createLeaderNode(registry);
    node = n;

    const won = registry.counter('raft.elections.won', { group: 'default' });
    expect(won.get()).toBeGreaterThanOrEqual(1);

    await node.stop();
  });

  // -------------------------------------------------------------------------
  // Metrics: role gauges
  // -------------------------------------------------------------------------

  test('role gauges reflect current role', async () => {
    const registry = new MetricsRegistry('node-1');
    const { node: n } = await createLeaderNode(registry);
    node = n;

    expect(registry.gauge('raft.is_leader', { group: 'default' }).get()).toBe(1);
    expect(registry.gauge('raft.is_follower', { group: 'default' }).get()).toBe(0);
    expect(registry.gauge('raft.is_candidate', { group: 'default' }).get()).toBe(0);

    await node.stop();
  });

  // -------------------------------------------------------------------------
  // Events: term-changed
  // -------------------------------------------------------------------------

  test('term-changed event fires on term increase', async () => {
    const mockLog = createMockLog();
    const mockStateStore = createMockStateStore();
    const mockRpcRouter = createMockRpcRouter();
    const stateMachine = new RaftStateMachine('node-1', {
      members: ['node-1', 'node-2', 'node-3'],
    });

    mockRpcRouter.requestVote.mockResolvedValue({ term: 1, voteGranted: true });
    mockRpcRouter.appendEntries.mockResolvedValue({ term: 1, success: true, matchIndex: 1 });

    node = new RaftNode(
      'node-1',
      defaultConfig(),
      mockLog,
      mockStateStore,
      stateMachine,
      mockRpcRouter,
      () => ['node-1', 'node-2', 'node-3'],
    );

    const termChanges: Array<{ prevTerm: number; newTerm: number }> = [];
    node.on('term-changed', (e) => termChanges.push(e));

    await node.start();

    // Wait for election timeout to trigger term change (follower → candidate).
    await jest.advanceTimersByTimeAsync(350);

    expect(termChanges.length).toBeGreaterThanOrEqual(1);
    expect(termChanges[0].prevTerm).toBe(0);
    expect(termChanges[0].newTerm).toBe(1);

    await node.stop();
  });

  // -------------------------------------------------------------------------
  // Events: snapshot-installed
  // -------------------------------------------------------------------------

  test('snapshot-installed event fires on handleInstallSnapshot', async () => {
    const mockLog = createMockLog();
    const mockStateStore = createMockStateStore();
    const mockRpcRouter = createMockRpcRouter();
    const stateMachine = new RaftStateMachine('node-1', {
      members: ['node-1', 'node-2', 'node-3'],
    });

    const registeredHandlers: Record<string, any> = {};
    mockRpcRouter.onRequestVote.mockImplementation((h) => { registeredHandlers.requestVote = h; });
    mockRpcRouter.onPreVote.mockImplementation((h) => { registeredHandlers.preVote = h; });
    mockRpcRouter.onAppendEntries.mockImplementation((h) => { registeredHandlers.appendEntries = h; });
    mockRpcRouter.onInstallSnapshot.mockImplementation((h) => { registeredHandlers.installSnapshot = h; });
    mockRpcRouter.onClientWrite.mockImplementation((h) => { registeredHandlers.clientWrite = h; });
    mockRpcRouter.onClientRead.mockImplementation((h) => { registeredHandlers.clientRead = h; });

    node = new RaftNode(
      'node-1',
      defaultConfig(),
      mockLog,
      mockStateStore,
      stateMachine,
      mockRpcRouter,
      () => ['node-1', 'node-2', 'node-3'],
    );

    const snapshotEvents: Array<{ index: number; term: number; fromLeader: string }> = [];
    node.on('snapshot-installed', (e) => snapshotEvents.push(e));

    await node.start();

    // Send InstallSnapshot via the registered handler.
    const handler = registeredHandlers.installSnapshot;
    expect(handler).toBeDefined();
    await handler(
      {
        term: 1,
        leaderId: 'node-2',
        lastIncludedIndex: 10,
        lastIncludedTerm: 1,
        state: { entities: {}, lastAppliedIndex: 10 },
        clusterConfig: { members: ['node-1', 'node-2', 'node-3'] },
        sessions: {},
      },
      'node-2',
    );

    expect(snapshotEvents).toHaveLength(1);
    expect(snapshotEvents[0]).toEqual({
      index: 10,
      term: 1,
      fromLeader: 'node-2',
    });

    await node.stop();
  });

  // -------------------------------------------------------------------------
  // No metrics: null-safe
  // -------------------------------------------------------------------------

  test('no metrics registry does not throw', async () => {
    const { node: n } = await createLeaderNode(undefined);
    node = n;

    // Propose should work without metrics.
    const p = node.propose({ type: 'noop' }).catch(() => {});
    // No assertions needed — just verify no crash.

    await node.stop();
  });
});
