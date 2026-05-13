/**
 * Unit tests for BoundedStalenessReadProtocol (P5).
 *
 * Covers the freshness check with various combinations of
 * lastLeaderHeartbeatAtMs, maxStalenessMs, and lag estimates.
 */

import {
  BoundedStalenessReadProtocol,
  BoundedStalenessReadContext,
} from '../../../../../src/cluster/raft/read/BoundedStalenessReadProtocol';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildContext(overrides: Partial<{
  isFollower: boolean;
  lastLeaderHeartbeatAtMs: number;
  lastKnownLeaderCommit: number;
  lastApplied: number;
}>): BoundedStalenessReadContext {
  return {
    isFollower: () => overrides.isFollower ?? true,
    getLastLeaderHeartbeatAtMs: () => overrides.lastLeaderHeartbeatAtMs ?? 0,
    getLastKnownLeaderCommit: () => overrides.lastKnownLeaderCommit ?? 0,
    getLastApplied: () => overrides.lastApplied ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BoundedStalenessReadProtocol', () => {
  const protocol = new BoundedStalenessReadProtocol();
  const NOW = 10_000_000;

  describe('canServe', () => {
    it('returns fresh=true when heartbeat is recent and within bound', () => {
      const ctx = buildContext({
        lastLeaderHeartbeatAtMs: NOW - 50,
        lastKnownLeaderCommit: 100,
        lastApplied: 100,
      });
      const result = protocol.canServe(ctx, 100, NOW);
      expect(result.fresh).toBe(true);
      expect(result.ageMs).toBe(50);
      expect(result.lagEntries).toBe(0);
    });

    it('returns fresh=false when heartbeat is older than bound', () => {
      const ctx = buildContext({
        lastLeaderHeartbeatAtMs: NOW - 200,
        lastKnownLeaderCommit: 100,
        lastApplied: 100,
      });
      const result = protocol.canServe(ctx, 100, NOW);
      expect(result.fresh).toBe(false);
      expect(result.ageMs).toBe(200);
      expect(result.reason).toContain('exceeds bound');
    });

    it('returns fresh=false when no heartbeat ever received', () => {
      const ctx = buildContext({ lastLeaderHeartbeatAtMs: 0 });
      const result = protocol.canServe(ctx, 1000, NOW);
      expect(result.fresh).toBe(false);
      expect(result.reason).toContain('no leader heartbeat ever received');
    });

    it('returns fresh=false when maxStalenessMs is 0', () => {
      const ctx = buildContext({
        lastLeaderHeartbeatAtMs: NOW - 1, // very fresh, but bound is 0
      });
      const result = protocol.canServe(ctx, 0, NOW);
      expect(result.fresh).toBe(false);
      expect(result.reason).toContain('forced leader read');
    });

    it('returns fresh=false when maxStalenessMs is negative', () => {
      const ctx = buildContext({ lastLeaderHeartbeatAtMs: NOW - 1 });
      const result = protocol.canServe(ctx, -1, NOW);
      expect(result.fresh).toBe(false);
    });

    it('reports lagEntries based on commit-vs-applied gap', () => {
      const ctx = buildContext({
        lastLeaderHeartbeatAtMs: NOW - 50,
        lastKnownLeaderCommit: 200,
        lastApplied: 195,
      });
      const result = protocol.canServe(ctx, 100, NOW);
      expect(result.lagEntries).toBe(5);
      expect(result.fresh).toBe(true); // age-based check passes regardless
    });

    it('reports zero lagEntries when applied >= leaderCommit (rare race)', () => {
      const ctx = buildContext({
        lastLeaderHeartbeatAtMs: NOW - 50,
        lastKnownLeaderCommit: 100,
        lastApplied: 105,
      });
      const result = protocol.canServe(ctx, 100, NOW);
      expect(result.lagEntries).toBe(0);
    });

    it('uses Date.now() default when no `now` override is provided', () => {
      const ctx = buildContext({ lastLeaderHeartbeatAtMs: Date.now() - 10 });
      const result = protocol.canServe(ctx, 100);
      expect(result.fresh).toBe(true);
    });
  });

  describe('boundary cases', () => {
    it('age exactly equal to bound is treated as fresh', () => {
      const ctx = buildContext({
        lastLeaderHeartbeatAtMs: NOW - 100,
      });
      const result = protocol.canServe(ctx, 100, NOW);
      expect(result.fresh).toBe(true); // ageMs (100) <= maxStalenessMs (100)
    });

    it('age 1ms over bound is treated as stale', () => {
      const ctx = buildContext({
        lastLeaderHeartbeatAtMs: NOW - 101,
      });
      const result = protocol.canServe(ctx, 100, NOW);
      expect(result.fresh).toBe(false);
    });
  });
});
