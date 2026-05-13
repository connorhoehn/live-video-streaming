/**
 * BoundedStalenessReadProtocol — Phase 5.
 *
 * NEW CONSISTENCY CONTRACT — read carefully.
 *
 * This protocol lets a follower serve reads with a bounded staleness
 * guarantee, WITHOUT requiring a round-trip to the leader. It is NOT
 * linearizable. Apps that need linearizable reads must use the existing
 * leader-only read path (no opts) instead.
 *
 * Freshness check:
 *   - The follower tracks `lastLeaderHeartbeatAtMs` (wall clock when the
 *     most recent AppendEntries arrived) and `lastKnownLeaderCommitIndex`
 *     (the leaderCommit field of that AppendEntries).
 *   - For a read with bound `maxStalenessMs`, the follower can serve from
 *     local state iff `(now - lastLeaderHeartbeatAtMs) <= maxStalenessMs`.
 *
 * If the heartbeat is too old, the follower has no way to know whether
 * the leader has committed entries that the follower hasn't yet seen.
 * In that case `canServe` returns false; the caller should fall back to
 * a leader read (or surface a NotFreshEnoughError, depending on caller
 * preference).
 *
 * Why this is a sibling protocol, not a modification of ReadIndex:
 *   ReadIndexProtocol is leader-only and provides linearizability via a
 *   heartbeat round-trip. Bounded-staleness is follower-side and trades
 *   linearizability for latency. Sharing code would conflate two
 *   distinct guarantees; keeping them separate makes the contract
 *   tractable to test and reason about.
 */

export interface BoundedStalenessReadContext {
  /** True iff this node is currently a follower (not leader, not candidate). */
  isFollower(): boolean;
  /** Wall-clock millis when the most recent AppendEntries from the leader arrived. */
  getLastLeaderHeartbeatAtMs(): number;
  /** The most recent leaderCommit observed in an AppendEntries from the leader. */
  getLastKnownLeaderCommit(): number;
  /** This follower's lastApplied index (state machine progress). */
  getLastApplied(): number;
}

export interface FreshnessReport {
  /** True iff a bounded read can be served from local state. */
  fresh: boolean;
  /** Time since the last leader heartbeat, in millis. */
  ageMs: number;
  /**
   * Number of committed entries the leader knows about that this follower
   * has not yet applied. Informational; not load-bearing for the freshness
   * decision (which is purely time-based).
   */
  lagEntries: number;
  /** Human-readable reason. */
  reason: string;
}

/**
 * Standalone freshness checker. Stateless — all state lives in the
 * caller's RaftNode and is provided via {@link BoundedStalenessReadContext}.
 *
 * Designed as a class for parity with ReadIndexProtocol and to leave
 * room for future evolution (e.g., follower-lease semantics) without
 * changing call-sites.
 */
export class BoundedStalenessReadProtocol {
  /**
   * Decide whether a follower can serve a read with the given staleness
   * bound. If `maxStalenessMs` is 0, never satisfied (forces fallback —
   * use this if the caller wants to opt out of stale reads dynamically).
   */
  canServe(
    ctx: BoundedStalenessReadContext,
    maxStalenessMs: number,
    now: number = Date.now(),
  ): FreshnessReport {
    const last = ctx.getLastLeaderHeartbeatAtMs();
    const ageMs = last === 0 ? Number.POSITIVE_INFINITY : now - last;
    const lagEntries = Math.max(
      0,
      ctx.getLastKnownLeaderCommit() - ctx.getLastApplied(),
    );

    if (last === 0) {
      return {
        fresh: false,
        ageMs,
        lagEntries,
        reason: 'no leader heartbeat ever received',
      };
    }
    if (maxStalenessMs <= 0) {
      return {
        fresh: false,
        ageMs,
        lagEntries,
        reason: 'maxStalenessMs <= 0 — forced leader read',
      };
    }
    if (ageMs > maxStalenessMs) {
      return {
        fresh: false,
        ageMs,
        lagEntries,
        reason: `last heartbeat is ${ageMs}ms old, exceeds bound ${maxStalenessMs}ms`,
      };
    }
    return {
      fresh: true,
      ageMs,
      lagEntries,
      reason: `last heartbeat ${ageMs}ms ago (within ${maxStalenessMs}ms bound)`,
    };
  }
}
