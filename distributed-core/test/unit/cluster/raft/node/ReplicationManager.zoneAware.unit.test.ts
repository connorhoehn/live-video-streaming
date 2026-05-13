/**
 * Unit tests for ReplicationManager zone-aware replication (P4a).
 *
 * Verifies that with a ZoneTopology + ZoneReplicationPolicy wired,
 * cross-zone peers receive larger AppendEntries batches and slower
 * heartbeat cadences than intra-zone peers. CheckQuorum semantics
 * are preserved.
 */

import {
  ReplicationManager,
  ReplicationContext,
  ZoneTopologyLike,
} from '../../../../../src/cluster/raft/node/ReplicationManager';
import type { ZoneReplicationPolicy } from '../../../../../src/cluster/raft/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildTopology(zoneOf: Record<string, string>, localZone = 'az-a'): ZoneTopologyLike {
  return {
    getLocalZone: () => localZone,
    getZoneFor: (id: string) => zoneOf[id] ?? null,
  };
}

function makeMockContext(overrides?: Partial<ReplicationContext>): ReplicationContext {
  return {
    nodeId: 'leader',
    getCurrentTerm: () => 2,
    getMembers: () => ['p1', 'p2', 'p3'],
    getLogEntry: jest.fn().mockResolvedValue({ index: 1, term: 1, command: { type: 'noop' } }),
    getLogEntries: jest.fn().mockResolvedValue([]),
    getLogTerm: jest.fn().mockResolvedValue(1),
    getLastLogIndex: () => 10,
    getFirstLogIndex: () => 1,
    getCommitIndex: () => 5,
    sendAppendEntries: jest
      .fn()
      .mockResolvedValue({ term: 2, success: true, matchIndex: 10 }),
    sendInstallSnapshot: jest.fn().mockResolvedValue({ term: 2 }),
    getLatestSnapshot: jest.fn().mockResolvedValue(null),
    ...overrides,
  };
}

const POLICY: ZoneReplicationPolicy = {
  intraZoneHeartbeatMs: 50,
  crossZoneHeartbeatMs: 200,
  intraZoneBatchSize: 10,
  crossZoneBatchSize: 100,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ReplicationManager — zone-aware (P4a)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('without zone policy (uniform mode unchanged)', () => {
    it('uses maxBatchSize for all peers', async () => {
      const mgr = new ReplicationManager(50, 25);
      const ctx = makeMockContext({
        getLastLogIndex: () => 100,
      });
      mgr.initializeForLeadership(['p1', 'p2'], 0);

      await mgr.replicateToPeer('p1', ctx);
      // batch end = nextIndex + maxBatchSize - 1 = 1 + 25 - 1 = 25
      expect(ctx.getLogEntries).toHaveBeenCalledWith(1, 25);

      mgr.stop();
    });
  });

  describe('with zone policy + topology', () => {
    it('intra-zone peer uses intraZoneBatchSize', async () => {
      const topology = buildTopology({ p1: 'az-a', p2: 'az-b' });
      const mgr = new ReplicationManager(50, 25, Number.POSITIVE_INFINITY, topology, POLICY);
      const ctx = makeMockContext({ getLastLogIndex: () => 100 });
      mgr.initializeForLeadership(['p1', 'p2'], 0);

      await mgr.replicateToPeer('p1', ctx);
      // p1 is intra-zone (az-a == localZone) → intraZoneBatchSize = 10
      // batch end = 1 + 10 - 1 = 10
      expect(ctx.getLogEntries).toHaveBeenCalledWith(1, 10);

      mgr.stop();
    });

    it('cross-zone peer uses crossZoneBatchSize', async () => {
      const topology = buildTopology({ p1: 'az-a', p2: 'az-b' });
      const mgr = new ReplicationManager(50, 25, Number.POSITIVE_INFINITY, topology, POLICY);
      const ctx = makeMockContext({ getLastLogIndex: () => 200 });
      mgr.initializeForLeadership(['p1', 'p2'], 0);

      await mgr.replicateToPeer('p2', ctx);
      // p2 is cross-zone (az-b != az-a) → crossZoneBatchSize = 100
      // batch end = 1 + 100 - 1 = 100
      expect(ctx.getLogEntries).toHaveBeenCalledWith(1, 100);

      mgr.stop();
    });

    it('peer with unknown zone falls back to intra-zone batch (safe default)', async () => {
      const topology = buildTopology({ p1: 'az-a' }); // p2/p3 unknown
      const mgr = new ReplicationManager(50, 25, Number.POSITIVE_INFINITY, topology, POLICY);
      const ctx = makeMockContext({ getLastLogIndex: () => 200 });
      mgr.initializeForLeadership(['p1', 'p2'], 0);

      await mgr.replicateToPeer('p2', ctx);
      // Unknown zone → treated as intra → intraZoneBatchSize = 10
      expect(ctx.getLogEntries).toHaveBeenCalledWith(1, 10);

      mgr.stop();
    });
  });

  describe('replicateToAll cross-zone throttle', () => {
    it('replicates to intra-zone peer every tick, but throttles cross-zone peer', async () => {
      const topology = buildTopology({ p1: 'az-a', p2: 'az-b' });
      const mgr = new ReplicationManager(50, 10, Number.POSITIVE_INFINITY, topology, POLICY);
      const ctx = makeMockContext({ getMembers: () => ['p1', 'p2'] });
      mgr.initializeForLeadership(['p1', 'p2'], 0);

      // First call: both p1 (intra, 50ms cadence) and p2 (cross, 200ms cadence)
      // are due (no prior attempts) → both contacted.
      await mgr.replicateToAll(ctx);
      const callsAfterFirst = (ctx.sendAppendEntries as jest.Mock).mock.calls.length;
      expect(callsAfterFirst).toBe(2);

      // 60ms later (a typical heartbeat-interval gap): p1 due (60 > 50),
      // p2 NOT due (60 < 200).
      await jest.advanceTimersByTimeAsync(60);
      await mgr.replicateToAll(ctx);
      const callsAfterSecond = (ctx.sendAppendEntries as jest.Mock).mock.calls.length;
      // One additional call (just p1) — p2 is throttled.
      expect(callsAfterSecond - callsAfterFirst).toBe(1);

      mgr.stop();
    });
  });

  describe('CheckQuorum still fires correctly with zone policy', () => {
    it('emits quorum-lost when no peer responds within staleMs', async () => {
      const topology = buildTopology({ p1: 'az-a', p2: 'az-b', p3: 'az-c' });
      const mgr = new ReplicationManager(20, 10, /* staleMs */ 50, topology, POLICY);
      const ctx = makeMockContext({
        getMembers: () => ['p1', 'p2', 'p3'],
        sendAppendEntries: jest
          .fn()
          .mockImplementation(() => new Promise(() => {})), // never resolves
      });

      mgr.initializeForLeadership(['p1', 'p2', 'p3'], 0);

      const events: string[] = [];
      mgr.on('quorum-lost', () => events.push('quorum-lost'));

      mgr.startHeartbeats(ctx);
      // Wait past staleMs — initial grace expires; no peer has responded.
      await jest.advanceTimersByTimeAsync(80);
      mgr.stopHeartbeats();

      expect(events.length).toBeGreaterThan(0);

      mgr.stop();
    });
  });
});
