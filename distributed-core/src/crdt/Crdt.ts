/**
 * Crdt — base interface for state-based Conflict-free Replicated Data Types.
 *
 * A CRDT exposes a `state` (the full internal representation) and a `value`
 * (the externally observable interpretation of that state). Replicas converge
 * by exchanging states and applying `merge`, which MUST be:
 *
 *   - idempotent:    merge(s, s) === s
 *   - commutative:   merge(a, b) === merge(b, a)
 *   - associative:   merge(merge(a, b), c) === merge(a, merge(b, c))
 *
 * These are the three CRDT laws. F3a property tests assert all three over
 * 1000 random states per type.
 *
 * @typeParam TState — the internal serializable state (used in merge / sync)
 * @typeParam TValue — the externally observable value (e.g. number for a counter)
 */
export interface Crdt<TState, TValue> {
  /**
   * Stable name of the CRDT type (e.g. `'GCounter'`, `'ORSet'`). Used by
   * sync adapters to discriminate payload shapes on the wire.
   */
  readonly type: string;

  /**
   * Returns a snapshot of the internal state suitable for transmission to
   * another replica. Must be deeply structurally equal across replicas that
   * have observed the same set of operations (modulo merge order).
   */
  state(): TState;

  /**
   * Returns the externally observable value (e.g. the count, the set
   * contents, the register's current writer-winner).
   */
  value(): TValue;

  /**
   * Merge a remote state into this replica. MUST be idempotent, commutative,
   * and associative. Implementations modify `this` in-place; the return
   * value indicates whether the local state changed (useful for sync
   * adapters that gate broadcasts on actual change).
   */
  merge(remote: TState): boolean;
}
