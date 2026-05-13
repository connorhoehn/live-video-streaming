import {
  isRequestVoteRequest,
  isAppendEntriesRequest,
  isInstallSnapshotRequest,
  isRequestVoteResponse,
  isPreVoteRequest,
  isPreVoteResponse,
  isAppendEntriesResponse,
  isInstallSnapshotResponse,
  isClientWriteRequest,
  isClientWriteResponse,
  isClientReadRequest,
  isClientReadResponse,
  RAFT_TOPICS,
} from '../../../../src/cluster/raft/rpc-types';

import {
  DEFAULT_RAFT_CONFIG,
  DEFAULT_RAFT_TIMER_CONFIG,
} from '../../../../src/cluster/raft/types';

import {
  NotLeaderError,
  LeadershipLostError,
  RaftTimeoutError,
  RaftSnapshotError,
  DuplicateRequestError,
  NoHealthyNodeInZoneError,
  ZoneTopologyMissingError,
  NotFreshEnoughError,
} from '../../../../src/cluster/raft/errors';

import { CoreError } from '../../../../src/common/errors';

// ---------------------------------------------------------------------------
// Runtime type guards
// ---------------------------------------------------------------------------

describe('Raft RPC type guards', () => {
  // --- RequestVoteRequest ---
  describe('isRequestVoteRequest', () => {
    test('accepts a valid RequestVoteRequest', () => {
      expect(isRequestVoteRequest({
        term: 1,
        candidateId: 'node-1',
        lastLogIndex: 5,
        lastLogTerm: 1,
      })).toBe(true);
    });

    test('rejects null', () => {
      expect(isRequestVoteRequest(null)).toBe(false);
    });

    test('rejects an array', () => {
      expect(isRequestVoteRequest([1, 2, 3])).toBe(false);
    });

    test('rejects when term is missing', () => {
      expect(isRequestVoteRequest({
        candidateId: 'node-1',
        lastLogIndex: 5,
        lastLogTerm: 1,
      })).toBe(false);
    });

    test('rejects when candidateId is a number', () => {
      expect(isRequestVoteRequest({
        term: 1,
        candidateId: 42,
        lastLogIndex: 5,
        lastLogTerm: 1,
      })).toBe(false);
    });

    test('rejects when lastLogIndex is missing', () => {
      expect(isRequestVoteRequest({
        term: 1,
        candidateId: 'node-1',
        lastLogTerm: 1,
      })).toBe(false);
    });

    test('rejects a string', () => {
      expect(isRequestVoteRequest('not an object')).toBe(false);
    });

    test('rejects undefined', () => {
      expect(isRequestVoteRequest(undefined)).toBe(false);
    });
  });

  // --- RequestVoteResponse ---
  describe('isRequestVoteResponse', () => {
    test('accepts a valid response', () => {
      expect(isRequestVoteResponse({ term: 2, voteGranted: true })).toBe(true);
    });

    test('rejects when voteGranted is a string', () => {
      expect(isRequestVoteResponse({ term: 2, voteGranted: 'yes' })).toBe(false);
    });
  });

  // --- PreVote ---
  describe('isPreVoteRequest / isPreVoteResponse', () => {
    test('accepts a valid PreVoteRequest', () => {
      expect(isPreVoteRequest({
        term: 3,
        candidateId: 'node-2',
        lastLogIndex: 10,
        lastLogTerm: 2,
      })).toBe(true);
    });

    test('rejects PreVoteRequest missing candidateId', () => {
      expect(isPreVoteRequest({
        term: 3,
        lastLogIndex: 10,
        lastLogTerm: 2,
      })).toBe(false);
    });

    test('accepts a valid PreVoteResponse', () => {
      expect(isPreVoteResponse({ term: 3, voteGranted: false })).toBe(true);
    });
  });

  // --- AppendEntriesRequest ---
  describe('isAppendEntriesRequest', () => {
    const validEntry = {
      index: 1,
      term: 1,
      command: { type: 'noop' },
    };

    test('accepts a valid AppendEntriesRequest with entries', () => {
      expect(isAppendEntriesRequest({
        term: 1,
        leaderId: 'leader-1',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [validEntry],
        leaderCommit: 0,
      })).toBe(true);
    });

    test('accepts a heartbeat (empty entries)', () => {
      expect(isAppendEntriesRequest({
        term: 1,
        leaderId: 'leader-1',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      })).toBe(true);
    });

    test('rejects when entries is not an array', () => {
      expect(isAppendEntriesRequest({
        term: 1,
        leaderId: 'leader-1',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: 'not-array',
        leaderCommit: 0,
      })).toBe(false);
    });

    test('rejects when an entry has invalid command type', () => {
      expect(isAppendEntriesRequest({
        term: 1,
        leaderId: 'leader-1',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [{ index: 1, term: 1, command: { type: 'invalid' } }],
        leaderCommit: 0,
      })).toBe(false);
    });

    test('rejects when leaderId is missing', () => {
      expect(isAppendEntriesRequest({
        term: 1,
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
        leaderCommit: 0,
      })).toBe(false);
    });

    test('rejects when leaderCommit is missing', () => {
      expect(isAppendEntriesRequest({
        term: 1,
        leaderId: 'leader-1',
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [],
      })).toBe(false);
    });

    test('rejects null', () => {
      expect(isAppendEntriesRequest(null)).toBe(false);
    });

    test('accepts entity-update command type', () => {
      expect(isAppendEntriesRequest({
        term: 2,
        leaderId: 'leader-1',
        prevLogIndex: 1,
        prevLogTerm: 1,
        entries: [{
          index: 2,
          term: 2,
          command: {
            type: 'entity-update',
            update: { entityId: 'e1', version: 1, timestamp: 100, operation: 'CREATE' },
          },
        }],
        leaderCommit: 1,
      })).toBe(true);
    });

    test('accepts config-change command type', () => {
      expect(isAppendEntriesRequest({
        term: 2,
        leaderId: 'leader-1',
        prevLogIndex: 1,
        prevLogTerm: 1,
        entries: [{
          index: 2,
          term: 2,
          command: { type: 'config-change', config: { members: ['a', 'b'] } },
        }],
        leaderCommit: 1,
      })).toBe(true);
    });
  });

  // --- AppendEntriesResponse ---
  describe('isAppendEntriesResponse', () => {
    test('accepts a valid response', () => {
      expect(isAppendEntriesResponse({ term: 1, success: true, matchIndex: 5 })).toBe(true);
    });

    test('accepts a response with optional conflict fields', () => {
      expect(isAppendEntriesResponse({
        term: 1,
        success: false,
        matchIndex: 0,
        conflictIndex: 3,
        conflictTerm: 1,
      })).toBe(true);
    });

    test('rejects when matchIndex is missing', () => {
      expect(isAppendEntriesResponse({ term: 1, success: true })).toBe(false);
    });
  });

  // --- InstallSnapshotRequest ---
  describe('isInstallSnapshotRequest', () => {
    const validRequest = {
      term: 3,
      leaderId: 'leader-1',
      lastIncludedIndex: 100,
      lastIncludedTerm: 2,
      state: {
        timestamp: Date.now(),
        version: 50,
        entities: {},
        nodeId: 'leader-1',
      },
      clusterConfig: { members: ['node-1', 'node-2', 'node-3'] },
      sessions: {
        's1': { sessionId: 's1', lastSequenceNumber: 10, lastResponse: null },
      },
    };

    test('accepts a valid InstallSnapshotRequest', () => {
      expect(isInstallSnapshotRequest(validRequest)).toBe(true);
    });

    test('accepts with empty sessions', () => {
      expect(isInstallSnapshotRequest({ ...validRequest, sessions: {} })).toBe(true);
    });

    test('accepts with jointMembers in clusterConfig', () => {
      expect(isInstallSnapshotRequest({
        ...validRequest,
        clusterConfig: { members: ['a', 'b'], jointMembers: ['c', 'd'] },
      })).toBe(true);
    });

    test('rejects when state is missing', () => {
      const { state, ...rest } = validRequest;
      expect(isInstallSnapshotRequest(rest)).toBe(false);
    });

    test('rejects when clusterConfig.members is not an array', () => {
      expect(isInstallSnapshotRequest({
        ...validRequest,
        clusterConfig: { members: 'not-array' },
      })).toBe(false);
    });

    test('rejects when sessions has invalid session shape', () => {
      expect(isInstallSnapshotRequest({
        ...validRequest,
        sessions: { 's1': { sessionId: 123, lastSequenceNumber: 10 } },
      })).toBe(false);
    });

    test('rejects when term is not a number', () => {
      expect(isInstallSnapshotRequest({
        ...validRequest,
        term: 'three',
      })).toBe(false);
    });

    test('rejects null', () => {
      expect(isInstallSnapshotRequest(null)).toBe(false);
    });

    test('rejects when state.nodeId is missing', () => {
      expect(isInstallSnapshotRequest({
        ...validRequest,
        state: { timestamp: 1, version: 1, entities: {} },
      })).toBe(false);
    });
  });

  // --- InstallSnapshotResponse ---
  describe('isInstallSnapshotResponse', () => {
    test('accepts a valid response', () => {
      expect(isInstallSnapshotResponse({ term: 3 })).toBe(true);
    });

    test('rejects when term is missing', () => {
      expect(isInstallSnapshotResponse({})).toBe(false);
    });
  });

  // --- Client RPCs ---
  describe('isClientWriteRequest', () => {
    test('accepts a valid write request', () => {
      expect(isClientWriteRequest({
        sessionId: 'sess-1',
        sequenceNumber: 1,
        update: { entityId: 'e1', version: 1, timestamp: 100, operation: 'CREATE' },
      })).toBe(true);
    });

    test('rejects when update is not an object', () => {
      expect(isClientWriteRequest({
        sessionId: 'sess-1',
        sequenceNumber: 1,
        update: 'not-object',
      })).toBe(false);
    });
  });

  describe('isClientWriteResponse', () => {
    test('accepts a valid response', () => {
      expect(isClientWriteResponse({ success: true })).toBe(true);
    });

    test('accepts a response with optional fields', () => {
      expect(isClientWriteResponse({
        success: false,
        leaderId: 'leader-1',
        error: 'not leader',
        errorCode: 'raft-not-leader',
      })).toBe(true);
    });

    test('rejects when success is missing', () => {
      expect(isClientWriteResponse({ leaderId: 'leader-1' })).toBe(false);
    });
  });

  describe('isClientReadRequest', () => {
    test('accepts a valid read request', () => {
      expect(isClientReadRequest({ entityId: 'e1' })).toBe(true);
    });

    test('rejects when entityId is a number', () => {
      expect(isClientReadRequest({ entityId: 42 })).toBe(false);
    });
  });

  describe('isClientReadResponse', () => {
    test('accepts a valid response', () => {
      expect(isClientReadResponse({ success: true, record: null })).toBe(true);
    });

    test('rejects when success is missing', () => {
      expect(isClientReadResponse({ record: null })).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// RAFT_TOPICS
// ---------------------------------------------------------------------------

describe('RAFT_TOPICS', () => {
  test('has the correct topic strings', () => {
    expect(RAFT_TOPICS.REQUEST_VOTE).toBe('raft.request-vote');
    expect(RAFT_TOPICS.PRE_VOTE).toBe('raft.pre-vote');
    expect(RAFT_TOPICS.APPEND_ENTRIES).toBe('raft.append-entries');
    expect(RAFT_TOPICS.INSTALL_SNAPSHOT).toBe('raft.install-snapshot');
    expect(RAFT_TOPICS.CLIENT_WRITE).toBe('raft.client-write');
    expect(RAFT_TOPICS.CLIENT_READ).toBe('raft.client-read');
  });

  test('has exactly 6 topics', () => {
    expect(Object.keys(RAFT_TOPICS)).toHaveLength(6);
  });
});

// ---------------------------------------------------------------------------
// DEFAULT_RAFT_CONFIG
// ---------------------------------------------------------------------------

describe('DEFAULT_RAFT_CONFIG', () => {
  test('has the expected timer defaults', () => {
    expect(DEFAULT_RAFT_TIMER_CONFIG.electionTimeoutMinMs).toBe(150);
    expect(DEFAULT_RAFT_TIMER_CONFIG.electionTimeoutMaxMs).toBe(300);
    expect(DEFAULT_RAFT_TIMER_CONFIG.heartbeatIntervalMs).toBe(50);
  });

  test('has the expected top-level defaults', () => {
    expect(DEFAULT_RAFT_CONFIG.snapshotThreshold).toBe(10000);
    expect(DEFAULT_RAFT_CONFIG.maxBatchSize).toBe(100);
    expect(DEFAULT_RAFT_CONFIG.preVoteEnabled).toBe(true);
    expect(DEFAULT_RAFT_CONFIG.leaseReadEnabled).toBe(true);
    expect(DEFAULT_RAFT_CONFIG.maxClockDriftMs).toBe(50);
    expect(DEFAULT_RAFT_CONFIG.staleReadsAllowed).toBe(false);
    expect(DEFAULT_RAFT_CONFIG.proposalTimeoutMs).toBe(5000);
  });

  test('embeds the timer config', () => {
    expect(DEFAULT_RAFT_CONFIG.timerConfig).toEqual(DEFAULT_RAFT_TIMER_CONFIG);
  });

  test('does not include dataDir', () => {
    expect((DEFAULT_RAFT_CONFIG as any).dataDir).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Raft errors
// ---------------------------------------------------------------------------

describe('Raft errors', () => {
  test('NotLeaderError with known leader', () => {
    const err = new NotLeaderError('leader-1');
    expect(err).toBeInstanceOf(CoreError);
    expect(err.code).toBe('raft-not-leader');
    expect(err.leaderId).toBe('leader-1');
    expect(err.message).toContain('leader-1');
  });

  test('NotLeaderError with unknown leader', () => {
    const err = new NotLeaderError(null);
    expect(err.code).toBe('raft-not-leader');
    expect(err.leaderId).toBeNull();
    expect(err.message).toContain('unknown');
  });

  test('LeadershipLostError', () => {
    const err = new LeadershipLostError();
    expect(err).toBeInstanceOf(CoreError);
    expect(err.code).toBe('raft-leadership-lost');
  });

  test('RaftTimeoutError', () => {
    const err = new RaftTimeoutError('proposal', 5000);
    expect(err).toBeInstanceOf(CoreError);
    expect(err.code).toBe('raft-timeout');
    expect(err.operation).toBe('proposal');
    expect(err.ms).toBe(5000);
    expect(err.message).toContain('5000');
  });

  test('RaftSnapshotError', () => {
    const err = new RaftSnapshotError('disk full');
    expect(err).toBeInstanceOf(CoreError);
    expect(err.code).toBe('raft-snapshot');
    expect(err.detail).toBe('disk full');
    expect(err.message).toContain('disk full');
  });

  test('DuplicateRequestError', () => {
    const err = new DuplicateRequestError('sess-1', 42);
    expect(err).toBeInstanceOf(CoreError);
    expect(err.code).toBe('raft-duplicate');
    expect(err.sessionId).toBe('sess-1');
    expect(err.sequenceNumber).toBe(42);
    expect(err.message).toContain('sess-1');
    expect(err.message).toContain('42');
  });

  test('NoHealthyNodeInZoneError', () => {
    const err = new NoHealthyNodeInZoneError('user:42', 'us-west-2');
    expect(err).toBeInstanceOf(CoreError);
    expect(err.code).toBe('raft-no-healthy-node-in-zone');
    expect(err.name).toBe('NoHealthyNodeInZoneError');
    expect(err.entityId).toBe('user:42');
    expect(err.targetZone).toBe('us-west-2');
    expect(err.message).toContain('user:42');
    expect(err.message).toContain('us-west-2');
  });

  test('ZoneTopologyMissingError', () => {
    const err = new ZoneTopologyMissingError('transferToZone');
    expect(err).toBeInstanceOf(CoreError);
    expect(err.code).toBe('raft-zone-topology-missing');
    expect(err.name).toBe('ZoneTopologyMissingError');
    expect(err.api).toBe('transferToZone');
    expect(err.message).toContain('transferToZone');
    expect(err.message).toContain('ZoneTopology');
  });

  test('NotFreshEnoughError', () => {
    const err = new NotFreshEnoughError(8000, 5000, 'replica is 8s behind');
    expect(err).toBeInstanceOf(CoreError);
    expect(err.code).toBe('raft-not-fresh-enough');
    expect(err.name).toBe('NotFreshEnoughError');
    expect(err.ageMs).toBe(8000);
    expect(err.maxStalenessMs).toBe(5000);
    expect(err.reason).toBe('replica is 8s behind');
    expect(err.message).toContain('replica is 8s behind');
  });
});
