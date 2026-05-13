/**
 * rpc-types — groupId default fallback (F2b).
 *
 * Verifies the wire-format invariant for multi-Raft demultiplex:
 *  - Receiving an RPC payload with no `groupId` field resolves to 'default'.
 *  - An explicit `groupId` round-trips through encode/decode unchanged.
 *  - The optional field doesn't break any of the existing runtime type
 *    guards (a payload without groupId is still recognized as valid).
 */

import {
  DEFAULT_RAFT_GROUP_ID,
  resolveGroupId,
  isRequestVoteRequest,
  isRequestVoteResponse,
  isPreVoteRequest,
  isPreVoteResponse,
  isAppendEntriesRequest,
  isAppendEntriesResponse,
  isInstallSnapshotRequest,
  isInstallSnapshotResponse,
  isClientWriteRequest,
  isClientWriteResponse,
  isClientReadRequest,
  isClientReadResponse,
} from '../../../../src/cluster/raft/rpc-types';
import type {
  RequestVoteRequest,
  RequestVoteResponse,
  PreVoteRequest,
  PreVoteResponse,
  AppendEntriesRequest,
  AppendEntriesResponse,
  InstallSnapshotRequest,
  InstallSnapshotResponse,
  ClientWriteRequest,
  ClientWriteResponse,
  ClientReadRequest,
  ClientReadResponse,
} from '../../../../src/cluster/raft/rpc-types';

// ---------------------------------------------------------------------------
// resolveGroupId() — the demultiplex helper
// ---------------------------------------------------------------------------

describe('rpc-types / resolveGroupId', () => {
  it('returns DEFAULT_RAFT_GROUP_ID for null/undefined payloads', () => {
    expect(resolveGroupId(null)).toBe(DEFAULT_RAFT_GROUP_ID);
    expect(resolveGroupId(undefined)).toBe(DEFAULT_RAFT_GROUP_ID);
  });

  it('returns DEFAULT_RAFT_GROUP_ID when payload is not an object', () => {
    expect(resolveGroupId(42)).toBe(DEFAULT_RAFT_GROUP_ID);
    expect(resolveGroupId('string')).toBe(DEFAULT_RAFT_GROUP_ID);
    expect(resolveGroupId([])).toBe(DEFAULT_RAFT_GROUP_ID);
  });

  it('returns DEFAULT_RAFT_GROUP_ID when groupId is missing', () => {
    expect(resolveGroupId({})).toBe(DEFAULT_RAFT_GROUP_ID);
    expect(resolveGroupId({ term: 1, candidateId: 'x' })).toBe(DEFAULT_RAFT_GROUP_ID);
  });

  it('returns DEFAULT_RAFT_GROUP_ID when groupId is an empty string', () => {
    expect(resolveGroupId({ groupId: '' })).toBe(DEFAULT_RAFT_GROUP_ID);
  });

  it('returns DEFAULT_RAFT_GROUP_ID when groupId is not a string', () => {
    expect(resolveGroupId({ groupId: 42 })).toBe(DEFAULT_RAFT_GROUP_ID);
    expect(resolveGroupId({ groupId: null })).toBe(DEFAULT_RAFT_GROUP_ID);
    expect(resolveGroupId({ groupId: { nested: 'x' } })).toBe(DEFAULT_RAFT_GROUP_ID);
  });

  it('returns the explicit groupId when present and non-empty', () => {
    expect(resolveGroupId({ groupId: 'a' })).toBe('a');
    expect(resolveGroupId({ groupId: 'room-42' })).toBe('room-42');
    expect(resolveGroupId({ groupId: DEFAULT_RAFT_GROUP_ID })).toBe(DEFAULT_RAFT_GROUP_ID);
  });

  it('DEFAULT_RAFT_GROUP_ID is the literal "default"', () => {
    expect(DEFAULT_RAFT_GROUP_ID).toBe('default');
  });
});

// ---------------------------------------------------------------------------
// JSON round-trip preserves groupId across encode/decode
// ---------------------------------------------------------------------------

describe('rpc-types / JSON round-trip preserves groupId', () => {
  function roundTrip<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  it('RequestVoteRequest', () => {
    const req: RequestVoteRequest = {
      groupId: 'group-A',
      term: 5,
      candidateId: 'node-1',
      lastLogIndex: 12,
      lastLogTerm: 4,
    };
    const out = roundTrip(req);
    expect(out.groupId).toBe('group-A');
    expect(resolveGroupId(out)).toBe('group-A');
  });

  it('AppendEntriesRequest', () => {
    const req: AppendEntriesRequest = {
      groupId: 'shard-7',
      term: 3,
      leaderId: 'node-2',
      prevLogIndex: 9,
      prevLogTerm: 2,
      entries: [],
      leaderCommit: 8,
    };
    const out = roundTrip(req);
    expect(out.groupId).toBe('shard-7');
    expect(resolveGroupId(out)).toBe('shard-7');
  });

  it('InstallSnapshotRequest', () => {
    const req: InstallSnapshotRequest = {
      groupId: 'snap-grp',
      term: 3,
      leaderId: 'node-1',
      lastIncludedIndex: 100,
      lastIncludedTerm: 2,
      state: { timestamp: 1, version: 1, entities: {}, nodeId: 'node-1' },
      clusterConfig: { members: ['node-1', 'node-2'] },
      sessions: {},
    };
    const out = roundTrip(req);
    expect(out.groupId).toBe('snap-grp');
  });

  it('ClientWriteRequest / ClientReadRequest', () => {
    const cw: ClientWriteRequest = {
      groupId: 'client-X',
      sessionId: 'sess-1',
      sequenceNumber: 1,
      update: {
        entityId: 'e-1',
        ownerNodeId: 'node-1',
        version: 1,
        timestamp: Date.now(),
        metadata: { key: 'k', value: 1 },
      } as any,
    };
    const cr: ClientReadRequest = { groupId: 'client-Y', entityId: 'e-1' };
    expect(resolveGroupId(roundTrip(cw))).toBe('client-X');
    expect(resolveGroupId(roundTrip(cr))).toBe('client-Y');
  });

  it('responses also preserve groupId', () => {
    const rvResp: RequestVoteResponse = { groupId: 'g', term: 1, voteGranted: true };
    const aeResp: AppendEntriesResponse = { groupId: 'g', term: 1, success: true, matchIndex: 5 };
    const isResp: InstallSnapshotResponse = { groupId: 'g', term: 1 };
    const cwResp: ClientWriteResponse = { groupId: 'g', success: true };
    const crResp: ClientReadResponse = { groupId: 'g', success: true, record: null };
    const pvResp: PreVoteResponse = { groupId: 'g', term: 1, voteGranted: true };

    expect(roundTrip(rvResp).groupId).toBe('g');
    expect(roundTrip(aeResp).groupId).toBe('g');
    expect(roundTrip(isResp).groupId).toBe('g');
    expect(roundTrip(cwResp).groupId).toBe('g');
    expect(roundTrip(crResp).groupId).toBe('g');
    expect(roundTrip(pvResp).groupId).toBe('g');
  });

  it('omitting groupId on encode means missing on decode (default-on-resolve)', () => {
    const req: RequestVoteRequest = {
      term: 5,
      candidateId: 'node-1',
      lastLogIndex: 12,
      lastLogTerm: 4,
    };
    const out = roundTrip(req);
    expect(out.groupId).toBeUndefined();
    expect(resolveGroupId(out)).toBe(DEFAULT_RAFT_GROUP_ID);
  });
});

// ---------------------------------------------------------------------------
// Type guards still recognize valid payloads with or without groupId
// ---------------------------------------------------------------------------

describe('rpc-types / type guards tolerate optional groupId', () => {
  it('isRequestVoteRequest accepts payloads with and without groupId', () => {
    const without: RequestVoteRequest = {
      term: 1, candidateId: 'a', lastLogIndex: 0, lastLogTerm: 0,
    };
    const withGid: RequestVoteRequest = { ...without, groupId: 'g' };
    expect(isRequestVoteRequest(without)).toBe(true);
    expect(isRequestVoteRequest(withGid)).toBe(true);
  });

  it('isPreVoteRequest accepts payloads with and without groupId', () => {
    const base: PreVoteRequest = {
      term: 1, candidateId: 'a', lastLogIndex: 0, lastLogTerm: 0,
    };
    expect(isPreVoteRequest(base)).toBe(true);
    expect(isPreVoteRequest({ ...base, groupId: 'g' })).toBe(true);
  });

  it('isAppendEntriesRequest accepts payloads with and without groupId', () => {
    const base: AppendEntriesRequest = {
      term: 1, leaderId: 'a', prevLogIndex: 0, prevLogTerm: 0,
      entries: [], leaderCommit: 0,
    };
    expect(isAppendEntriesRequest(base)).toBe(true);
    expect(isAppendEntriesRequest({ ...base, groupId: 'g' })).toBe(true);
  });

  it('isInstallSnapshotRequest accepts payloads with and without groupId', () => {
    const base: InstallSnapshotRequest = {
      term: 1, leaderId: 'a', lastIncludedIndex: 0, lastIncludedTerm: 0,
      state: { timestamp: 1, version: 1, entities: {}, nodeId: 'n' },
      clusterConfig: { members: ['n'] },
      sessions: {},
    };
    expect(isInstallSnapshotRequest(base)).toBe(true);
    expect(isInstallSnapshotRequest({ ...base, groupId: 'g' })).toBe(true);
  });

  it('isClientWriteRequest accepts payloads with and without groupId', () => {
    const base: ClientWriteRequest = {
      sessionId: 's', sequenceNumber: 0, update: {} as any,
    };
    expect(isClientWriteRequest(base)).toBe(true);
    expect(isClientWriteRequest({ ...base, groupId: 'g' })).toBe(true);
  });

  it('isClientReadRequest accepts payloads with and without groupId', () => {
    const base: ClientReadRequest = { entityId: 'e' };
    expect(isClientReadRequest(base)).toBe(true);
    expect(isClientReadRequest({ ...base, groupId: 'g' })).toBe(true);
  });

  it('all response guards tolerate optional groupId', () => {
    expect(isRequestVoteResponse({ term: 1, voteGranted: true })).toBe(true);
    expect(isRequestVoteResponse({ term: 1, voteGranted: true, groupId: 'g' })).toBe(true);

    expect(isPreVoteResponse({ term: 1, voteGranted: true })).toBe(true);
    expect(isPreVoteResponse({ term: 1, voteGranted: true, groupId: 'g' })).toBe(true);

    expect(isAppendEntriesResponse({ term: 1, success: true, matchIndex: 0 })).toBe(true);
    expect(isAppendEntriesResponse({ term: 1, success: true, matchIndex: 0, groupId: 'g' })).toBe(true);

    expect(isInstallSnapshotResponse({ term: 1 })).toBe(true);
    expect(isInstallSnapshotResponse({ term: 1, groupId: 'g' })).toBe(true);

    expect(isClientWriteResponse({ success: true })).toBe(true);
    expect(isClientWriteResponse({ success: true, groupId: 'g' })).toBe(true);

    expect(isClientReadResponse({ success: true })).toBe(true);
    expect(isClientReadResponse({ success: true, groupId: 'g' })).toBe(true);
  });
});
