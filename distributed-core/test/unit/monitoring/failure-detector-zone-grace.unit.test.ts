/**
 * Unit tests for FailureDetector zone-aware circuit breaker (P2).
 *
 * Verifies that when N peers in the same zone go SUSPECT within a small
 * window, the SUSPECT->DEAD transition is suppressed for that zone for
 * the configured grace period — preventing spurious member-left storms
 * during AZ blips.
 */

import { FailureDetector } from '../../../src/monitoring/FailureDetector';
import { MembershipTable } from '../../../src/cluster/membership/MembershipTable';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import type { ZoneTopology } from '../../../src/cluster/topology/ZoneTopology';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Harness {
  detector: FailureDetector;
  membership: MembershipTable;
  cleanup: () => Promise<void>;
}

/**
 * Structural ZoneTopology stub.
 */
function buildTopology(
  zoneOf: Record<string, string>,
  multiAz = true,
): ZoneTopology {
  return {
    isMultiAz: () => multiAz,
    getLocalZone: () => 'az-a',
    getZoneFor: (id: string) => zoneOf[id] ?? null,
    getAllZones: () => ['az-a', 'az-b', 'az-c'],
    getMinZonesForQuorum: () => 2,
  } as unknown as ZoneTopology;
}

function makeHarness(opts: {
  zoneTopology?: ZoneTopology;
  zoneFailureTrigger?: number;
  zoneFailureWindowMs?: number;
  zoneFailureGraceMs?: number;
}): Harness {
  const localId = 'local';
  const localNode = { id: localId, address: '127.0.0.1', port: 9000 };
  const transport = new InMemoryAdapter(localNode);
  const membership = new MembershipTable(localId);

  const detector = new FailureDetector(
    localId,
    localNode,
    transport,
    membership,
    {
      heartbeatInterval: 60_000,
      failureTimeout: 1_000,
      deadTimeout: 5_000,
      pingTimeout: 60_000,
      maxMissedHeartbeats: 3,
      maxMissedPings: 2,
      enableActiveProbing: false,
      enableLogging: false,
      // Tight knobs for the test — small numeric defaults
      ...(opts.zoneFailureTrigger !== undefined && { zoneFailureTrigger: opts.zoneFailureTrigger }),
      ...(opts.zoneFailureWindowMs !== undefined && { zoneFailureWindowMs: opts.zoneFailureWindowMs }),
      ...(opts.zoneFailureGraceMs !== undefined && { zoneFailureGraceMs: opts.zoneFailureGraceMs }),
    },
    undefined, // metrics
    opts.zoneTopology,
  );

  return {
    detector,
    membership,
    cleanup: async () => {
      await detector.stop();
    },
  };
}

function addAgedMember(harness: Harness, nodeId: string, agedMs: number): void {
  const now = Date.now();
  harness.membership.addMember({
    id: nodeId,
    status: 'ALIVE',
    lastSeen: now,
    version: 1,
    metadata: { address: '127.0.0.1', port: 9100 },
  });
  (harness.detector as any).lastSeenTimestamps.set(nodeId, now - agedMs);
  (harness.detector as any).missedHeartbeats.set(nodeId, 0);
  (harness.detector as any).missedPings.set(nodeId, 0);
}

function runFailureCheck(detector: FailureDetector): void {
  (detector as any).checkForFailures();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FailureDetector — zone grace circuit breaker', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('without ZoneTopology, behavior unchanged: peers transition DEAD normally', async () => {
    const h = makeHarness({}); // no zone topology
    try {
      addAgedMember(h, 'remote-1', 6_000); // > deadTimeout
      runFailureCheck(h.detector);
      expect(h.membership.getMember('remote-1')?.status).toBe('DEAD');
    } finally {
      await h.cleanup();
    }
  });

  it('single peer SUSPECT does NOT trigger grace', async () => {
    const topology = buildTopology({ 'a1': 'az-a' });
    const h = makeHarness({
      zoneTopology: topology,
      zoneFailureTrigger: 2,
      zoneFailureWindowMs: 1_000,
      zoneFailureGraceMs: 10_000,
    });
    try {
      addAgedMember(h, 'a1', 2_000); // SUSPECT (not yet DEAD)
      runFailureCheck(h.detector);
      expect(h.membership.getMember('a1')?.status).toBe('SUSPECT');

      // Now age past deadTimeout — without grace armed, it would transition DEAD.
      addAgedMember(h, 'a1', 6_000);
      runFailureCheck(h.detector);
      expect(h.membership.getMember('a1')?.status).toBe('DEAD');
    } finally {
      await h.cleanup();
    }
  });

  it('N peers in same zone arm grace window — DEAD suppressed', async () => {
    const topology = buildTopology({
      'b1': 'az-b',
      'b2': 'az-b',
    });
    const h = makeHarness({
      zoneTopology: topology,
      zoneFailureTrigger: 2,
      zoneFailureWindowMs: 1_000,
      zoneFailureGraceMs: 10_000,
    });
    try {
      // Both b1 and b2 go SUSPECT within the window.
      addAgedMember(h, 'b1', 2_000);
      addAgedMember(h, 'b2', 2_000);
      runFailureCheck(h.detector);
      expect(h.membership.getMember('b1')?.status).toBe('SUSPECT');
      expect(h.membership.getMember('b2')?.status).toBe('SUSPECT');

      // Now age both past deadTimeout — grace is armed, so DEAD is suppressed.
      addAgedMember(h, 'b1', 6_000);
      addAgedMember(h, 'b2', 6_000);
      runFailureCheck(h.detector);
      expect(h.membership.getMember('b1')?.status).not.toBe('DEAD');
      expect(h.membership.getMember('b2')?.status).not.toBe('DEAD');
    } finally {
      await h.cleanup();
    }
  });

  it('grace does NOT apply across zones', async () => {
    const topology = buildTopology({
      'a1': 'az-a',
      'b1': 'az-b',
    });
    const h = makeHarness({
      zoneTopology: topology,
      zoneFailureTrigger: 2,
      zoneFailureWindowMs: 1_000,
      zoneFailureGraceMs: 10_000,
    });
    try {
      // 1 SUSPECT in az-a + 1 in az-b — neither zone hits trigger.
      addAgedMember(h, 'a1', 2_000);
      addAgedMember(h, 'b1', 2_000);
      runFailureCheck(h.detector);

      // Both age past deadTimeout — no grace, both go DEAD.
      addAgedMember(h, 'a1', 6_000);
      addAgedMember(h, 'b1', 6_000);
      runFailureCheck(h.detector);
      expect(h.membership.getMember('a1')?.status).toBe('DEAD');
      expect(h.membership.getMember('b1')?.status).toBe('DEAD');
    } finally {
      await h.cleanup();
    }
  });

  it('after graceMs elapses, normal SUSPECT->DEAD transitions resume', async () => {
    const topology = buildTopology({
      'b1': 'az-b',
      'b2': 'az-b',
    });
    const h = makeHarness({
      zoneTopology: topology,
      zoneFailureTrigger: 2,
      zoneFailureWindowMs: 1_000,
      zoneFailureGraceMs: 100, // very short grace for the test
    });
    try {
      addAgedMember(h, 'b1', 2_000);
      addAgedMember(h, 'b2', 2_000);
      runFailureCheck(h.detector);

      // Wait past graceMs.
      await jest.advanceTimersByTimeAsync(150);

      // Re-stamp lastSeen and check — DEAD transition now allowed.
      addAgedMember(h, 'b1', 6_000);
      runFailureCheck(h.detector);
      expect(h.membership.getMember('b1')?.status).toBe('DEAD');
    } finally {
      await h.cleanup();
    }
  });

  it('single-AZ mode (isMultiAz=false) skips grace logic entirely', async () => {
    const topology = buildTopology({ 'b1': 'az-b', 'b2': 'az-b' }, /* multiAz */ false);
    const h = makeHarness({
      zoneTopology: topology,
      zoneFailureTrigger: 2,
      zoneFailureWindowMs: 1_000,
      zoneFailureGraceMs: 10_000,
    });
    try {
      addAgedMember(h, 'b1', 6_000);
      addAgedMember(h, 'b2', 6_000);
      runFailureCheck(h.detector);
      // Even though 2 peers in same zone hit threshold, single-AZ mode
      // skips the grace logic and they transition normally.
      expect(h.membership.getMember('b1')?.status).toBe('DEAD');
      expect(h.membership.getMember('b2')?.status).toBe('DEAD');
    } finally {
      await h.cleanup();
    }
  });
});
