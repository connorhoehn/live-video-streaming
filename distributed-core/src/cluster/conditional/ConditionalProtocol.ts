/**
 * U5 — Conditional write / Compare-And-Swap protocol.
 *
 * Single-key atomic check-and-set. Used by:
 *   - DynamoDB-style ConditionExpression
 *   - Cassandra Lightweight Transactions
 *   - Any single-key "update if unchanged" primitive
 *
 * Multi-key transactions are explicitly out of scope (see C4).
 *
 * The library ships:
 *   - `ConditionalProtocol<K,V>`        — interface
 *   - `CASResult<V>`                    — discriminated outcome
 *   - `VersionedKVStoreCAS<K,V>`        — reference impl that wraps any
 *                                         `KVStore<K, { value, version }>`
 *
 * The reference impl is single-process: per-instance serialization is
 * provided by an internal per-key promise queue (the JS event loop alone
 * does NOT serialize across `await` boundaries on `KVStore.get/put`, so a
 * concurrent burst of `cas` calls would otherwise interleave their
 * read-modify-write windows). Distributed CAS = compose this with B1's
 * `RequestCoordinator` + Raft (CP) or B2's `QuorumProtocol` (AP).
 */

/**
 * Outcome of a `cas` / `casVersion` call.
 *
 *   - `'committed'` — the swap landed; `value` is the new value (may be
 *     `undefined` if `next` was `undefined`, i.e. a delete-on-match).
 *     `version` is the post-write version.
 *
 *   - `'aborted'`   — the precondition did not hold (`'mismatch'`) or the
 *     underlying store rejected the operation (`'unavailable'`). Either way
 *     `current` / `currentVersion` reflect the value the impl observed at
 *     read time.
 */
export type CASResult<V> =
  | { kind: 'committed'; value: V | undefined; version: number }
  | {
      kind: 'aborted';
      reason: 'mismatch' | 'unavailable';
      current: V | undefined;
      currentVersion: number;
    };

/**
 * Compare-and-swap protocol — atomic check-and-set on a key against an
 * expected value or version.
 *
 * Both methods are single-key. Multi-key atomicity is out of scope (C4).
 *
 * Implementations MUST guarantee linearizable behavior of `cas` /
 * `casVersion` per-key within a single process. Distributed linearizability
 * is the consumer's responsibility (compose with consensus / quorum).
 */
export interface ConditionalProtocol<K, V> {
  /**
   * Atomic compare-and-swap by value equality. Succeeds only if the
   * current value equals `expected` (or both are absent).
   *
   * Semantics:
   *   - `expected === undefined` & current absent → committed (initial put)
   *   - `expected === undefined` & current present → aborted/mismatch
   *   - `expected !== undefined` & current absent → aborted/mismatch
   *   - both defined → committed iff `valueEquals(current, expected)`
   *   - `next === undefined` → delete-on-match (current value cleared)
   */
  cas(
    key: K,
    expected: V | undefined,
    next: V | undefined,
  ): Promise<CASResult<V>>;

  /**
   * Atomic compare-and-swap by version. Succeeds only if the current
   * version equals `expectedVersion`.
   *
   * Versions start at 0 (an absent key has version 0) and increment by 1
   * on each successful commit. `expectedVersion === 0` is the canonical
   * "expect absent" sentinel.
   */
  casVersion(
    key: K,
    expectedVersion: number,
    next: V | undefined,
  ): Promise<CASResult<V>>;
}
