/**
 * Partition assignors for ConsumerGroup (T6a / library-expansion-3).
 *
 * Pure functions: take a member set + partition set, return a deterministic
 * assignment map. No state, no I/O, no orchestration. The consumer-group
 * state machine (T6b) picks an `Assignor` and calls `assign()` while
 * applying a `Rebalance` Raft command — so determinism across replicas is
 * a hard requirement, not a preference.
 *
 * Two strategies ship here:
 *   - `RangeAssignor` — Kafka's default. Each member gets a contiguous
 *     range of partitions. The first `partitions % members` members get
 *     one extra partition. Stable input ordering produces stable ranges.
 *   - `RoundRobinAssignor` — partition `i` goes to `members[i % count]`.
 *     More even distribution; weaker locality (consecutive partitions
 *     land on different members). Useful when partition affinity is not
 *     a goal.
 *
 * `StickyAssignor` (Kafka's preserve-prior-assignment-where-possible
 * strategy) is intentionally NOT shipped. It needs a "previous
 * assignment" input that this contract doesn't carry, and the algorithm
 * is a multi-day Kafka-paper port. Wait for a real consumer pull signal.
 *
 * Determinism contract: each assignor sorts its inputs internally before
 * computing the result. Output is therefore a function of the *set* of
 * members and partitions, not their argument order. Required for
 * Raft-replica determinism — every replica that applies a Rebalance
 * command must compute byte-identical assignments.
 *
 * Empty cases:
 *   - 0 members, any partitions → empty map (caller decides whether
 *     that's an error; the assignor stays neutral).
 *   - any members, 0 partitions → every member maps to `[]`.
 */

/**
 * Opaque consumer-group member identifier. The library does not interpret
 * the string — consumers use whatever scheme they like (UUID, host:pid, …).
 */
export type MemberId = string;

/**
 * Opaque partition identifier. The library does not interpret the string —
 * consumers can use numeric strings, topic-prefixed ids, etc.
 */
export type AssignmentPartitionId = string;

/**
 * Pure-function assignor contract. Implementations must be deterministic:
 * `assign(M, P, S)` and `assign(M', P', S')` where M≡M', P≡P', S≡S' as
 * sets must return identical maps (same members, same partition arrays,
 * same ordering inside each array).
 */
export interface Assignor {
  /**
   * Short, stable identifier for the strategy. Used by the state machine
   * to record which strategy assigned a given generation, and by metrics
   * / logs. Convention: lowercase, hyphenated, no version suffix.
   */
  readonly name: string;

  /**
   * Compute member→partitions assignment. Implementations sort inputs
   * internally; callers do not need to pre-sort.
   *
   * The optional `subscriptions` map carries each member's declared
   * subscription set (the same string list passed to
   * {@link MemberJoinSpec.subscriptions}). The shipped
   * {@link RangeAssignor} and {@link RoundRobinAssignor} ignore it —
   * they assign on member ids alone. Topic-aware assignors (e.g. a
   * future StickyAssignor or a topic-filter assignor) read the map to
   * narrow the candidate partition set per member.
   *
   * Determinism: the subscription map MUST be sorted by member id when
   * iterated, and each per-member subscription array MUST be sorted —
   * the in-memory + Raft ConsumerGroup wrappers do this internally
   * before passing the map to the assignor, so implementations may
   * assume sorted input.
   */
  assign(
    members: ReadonlyArray<MemberId>,
    partitions: ReadonlyArray<AssignmentPartitionId>,
    subscriptions?: ReadonlyMap<MemberId, ReadonlyArray<string>>,
  ): Map<MemberId, AssignmentPartitionId[]>;
}

function emptyAssignment(
  members: ReadonlyArray<MemberId>,
): Map<MemberId, AssignmentPartitionId[]> {
  const result = new Map<MemberId, AssignmentPartitionId[]>();
  for (const m of members) result.set(m, []);
  return result;
}

/**
 * Kafka-style range assignor. Sort members + partitions; give each
 * member a contiguous slice. The first `partitions % members` members
 * (in sorted order) get one extra partition each.
 *
 * Example: members=[a,b,c], partitions=[p0,p1,p2,p3,p4,p5,p6] →
 *   a → [p0,p1,p2]   (3 = 7/3 + 1, gets the leftover)
 *   b → [p3,p4]      (2 = 7/3)
 *   c → [p5,p6]      (2 = 7/3)
 *
 * Strength: predictable, locality-preserving (adjacent partitions stay
 * together). Weakness: when `partitions < members`, the trailing
 * members get empty assignments.
 */
export class RangeAssignor implements Assignor {
  readonly name = 'range';

  assign(
    members: ReadonlyArray<MemberId>,
    partitions: ReadonlyArray<AssignmentPartitionId>,
    _subscriptions?: ReadonlyMap<MemberId, ReadonlyArray<string>>,
  ): Map<MemberId, AssignmentPartitionId[]> {
    if (members.length === 0) return new Map();
    if (partitions.length === 0) return emptyAssignment(members);

    const sortedMembers = [...members].sort();
    const sortedPartitions = [...partitions].sort();

    const result = new Map<MemberId, AssignmentPartitionId[]>();
    const baseShare = Math.floor(sortedPartitions.length / sortedMembers.length);
    const extras = sortedPartitions.length % sortedMembers.length;

    let cursor = 0;
    for (let i = 0; i < sortedMembers.length; i++) {
      const count = baseShare + (i < extras ? 1 : 0);
      result.set(sortedMembers[i], sortedPartitions.slice(cursor, cursor + count));
      cursor += count;
    }
    return result;
  }
}

/**
 * Round-robin assignor. Sort members + partitions; assign partition `i`
 * to `members[i % members.length]`.
 *
 * Example: members=[a,b,c], partitions=[p0,p1,p2,p3,p4,p5,p6] →
 *   a → [p0,p3,p6]
 *   b → [p1,p4]
 *   c → [p2,p5]
 *
 * Strength: most even distribution when partition counts don't divide
 * cleanly. Weakness: breaks locality — consecutive partitions never
 * share a consumer.
 */
export class RoundRobinAssignor implements Assignor {
  readonly name = 'round-robin';

  assign(
    members: ReadonlyArray<MemberId>,
    partitions: ReadonlyArray<AssignmentPartitionId>,
    _subscriptions?: ReadonlyMap<MemberId, ReadonlyArray<string>>,
  ): Map<MemberId, AssignmentPartitionId[]> {
    if (members.length === 0) return new Map();
    const sortedMembers = [...members].sort();
    const sortedPartitions = [...partitions].sort();
    const result = emptyAssignment(sortedMembers);
    for (let i = 0; i < sortedPartitions.length; i++) {
      const member = sortedMembers[i % sortedMembers.length];
      result.get(member)!.push(sortedPartitions[i]);
    }
    return result;
  }
}
