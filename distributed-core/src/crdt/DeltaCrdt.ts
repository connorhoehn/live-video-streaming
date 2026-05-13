import type { Crdt } from './Crdt';

/**
 * DeltaCrdt — extension of {@link Crdt} for delta-state CRDTs.
 *
 * Plain state-based CRDTs ship the entire state on every sync. Delta-state
 * variants additionally expose:
 *
 *   - `delta()`         — the accumulated changes since the last `clearDelta`
 *   - `mergeDelta(d)`   — apply a remote delta (typically cheaper than `merge`)
 *   - `clearDelta()`    — reset the local delta buffer once acknowledged
 *
 * The sync adapter is free to use full-state `merge` for catch-up and
 * `mergeDelta` for steady-state propagation.
 *
 * @typeParam TState — full state type (same as {@link Crdt}'s TState)
 * @typeParam TValue — observable value (same as {@link Crdt}'s TValue)
 * @typeParam TDelta — the delta payload (often a subset of TState)
 */
export interface DeltaCrdt<TState, TValue, TDelta = TState> extends Crdt<TState, TValue> {
  /**
   * Accumulated delta since the last `clearDelta()`. Returns `null` if no
   * local mutations have occurred — callers should skip transmission in
   * that case.
   */
  delta(): TDelta | null;

  /**
   * Apply a remote delta. Returns true if the local state changed. MUST
   * preserve the same idempotent / commutative / associative properties as
   * `merge`.
   */
  mergeDelta(remote: TDelta): boolean;

  /**
   * Reset the local delta buffer. Typically called after the sync adapter
   * has confirmed the delta was disseminated.
   */
  clearDelta(): void;
}
