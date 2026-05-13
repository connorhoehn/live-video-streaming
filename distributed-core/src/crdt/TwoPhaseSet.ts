import type { Crdt } from './Crdt';
import { GSet, GSetState } from './GSet';
import { decodeEnvelope, encodeEnvelope } from './SerializationEnvelope';

/** Stable type tag used in the serialization envelope. */
const TWO_PHASE_SET_TYPE = 'TwoPhaseSet';
/** Body format version for the TwoPhaseSet envelope. */
const TWO_PHASE_SET_FORMAT_VERSION = 1;

/**
 * Wire/state representation of a 2P-Set — an add-set and a remove-set.
 */
export interface TwoPhaseSetState<T> {
  a: GSetState<T>;
  r: GSetState<T>;
}

/**
 * TwoPhaseSet (2P-Set) — add + remove with no re-add.
 *
 * Implemented as two GSets: `a` records additions, `r` records removals
 * (tombstones). An element is "present" iff it's in `a` and NOT in `r`.
 *
 * Once removed, an element CAN NOT be re-added — that's the "no re-add"
 * rule that makes the merge function commutative without per-add dots.
 * (Use ORSet from F3b if re-add is required.)
 */
export class TwoPhaseSet<T> implements Crdt<TwoPhaseSetState<T>, ReadonlySet<T>> {
  readonly type = 'TwoPhaseSet';
  private readonly addSet: GSet<T>;
  private readonly remSet: GSet<T>;

  constructor(initial?: TwoPhaseSetState<T>) {
    this.addSet = new GSet<T>(initial?.a);
    this.remSet = new GSet<T>(initial?.r);
  }

  /**
   * Add an element. No-op if the element has previously been removed
   * (2P-Set semantics: once removed, gone forever).
   */
  add(elem: T): void {
    // We still record the add unconditionally — the absence of `elem` from
    // `r` is what makes it visible. Recording the add even after a remove
    // is harmless: the remove set still wins. This keeps merge associative
    // regardless of operation interleaving.
    this.addSet.add(elem);
  }

  /**
   * Remove an element. No-op if the element was never added; otherwise
   * places a permanent tombstone.
   */
  remove(elem: T): void {
    if (this.addSet.has(elem)) {
      this.remSet.add(elem);
    }
  }

  has(elem: T): boolean {
    return this.addSet.has(elem) && !this.remSet.has(elem);
  }

  values(): ReadonlySet<T> {
    const out = new Set<T>();
    for (const e of this.addSet.values()) {
      if (!this.remSet.has(e)) out.add(e);
    }
    return out;
  }

  state(): TwoPhaseSetState<T> {
    return { a: this.addSet.state(), r: this.remSet.state() };
  }

  value(): ReadonlySet<T> {
    return this.values();
  }

  merge(remote: TwoPhaseSetState<T>): boolean {
    const ca = this.addSet.merge(remote.a ?? []);
    const cr = this.remSet.merge(remote.r ?? []);
    return ca || cr;
  }

  static mergeStates<T>(a: TwoPhaseSetState<T>, b: TwoPhaseSetState<T>): TwoPhaseSetState<T> {
    return {
      a: GSet.mergeStates<T>(a.a, b.a),
      r: GSet.mergeStates<T>(a.r, b.r),
    };
  }

  /**
   * Serialize this set's state into a wire-versioned envelope.
   */
  encode(): string {
    return encodeEnvelope(TWO_PHASE_SET_TYPE, TWO_PHASE_SET_FORMAT_VERSION, this.state());
  }

  /**
   * Decode a previously-encoded envelope back into a {@link TwoPhaseSetState}.
   * Throws on schema / type / format-version mismatch.
   */
  static decode<T>(s: string): TwoPhaseSetState<T> {
    return decodeEnvelope<TwoPhaseSetState<T>>(
      s,
      TWO_PHASE_SET_TYPE,
      TWO_PHASE_SET_FORMAT_VERSION,
    );
  }
}
