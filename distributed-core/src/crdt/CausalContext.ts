import { decodeEnvelope, encodeEnvelope } from './SerializationEnvelope';

/** Stable type tag used in the serialization envelope. */
const CAUSAL_CONTEXT_TYPE = 'CausalContext';
/** Body format version for the CausalContext envelope. */
const CAUSAL_CONTEXT_FORMAT_VERSION = 1;

/**
 * CausalContext — a vector-clock-style summary of `(nodeId, seq)` events
 * observed by this replica. Used by ORSet/LWWMap (in F3b) to discriminate
 * concurrent vs. causally-ordered operations and to drive tombstone GC.
 *
 * Internally this is a `Map<nodeId, maxObservedSeq>`. The dot `(nodeId, k)`
 * is "covered" by the context iff `seqFor(nodeId) >= k`.
 *
 * Relations:
 *   - equals      — same dot-set
 *   - dominates   — covers strictly more dots than the other
 *   - concurrent  — neither dominates AND not equal (interleaved histories)
 *
 * `merge(a, b)` produces a context that dominates (or equals) both inputs
 * by taking the per-nodeId max.
 */
export type CausalContextState = Record<string, number>;

export class CausalContext {
  /** nodeId → max contiguous seq observed. */
  private readonly seqs: Map<string, number>;

  constructor(initial?: Iterable<[string, number]> | CausalContextState) {
    this.seqs = new Map();
    if (initial) {
      const iterable: Iterable<[string, number]> = Array.isArray(initial) || initial instanceof Map
        ? (initial as Iterable<[string, number]>)
        : Object.entries(initial as CausalContextState);
      for (const [node, seq] of iterable) {
        if (seq > 0) this.seqs.set(node, seq);
      }
    }
  }

  /**
   * Returns the highest seq observed for `nodeId`, or 0 if none.
   */
  seqFor(nodeId: string): number {
    return this.seqs.get(nodeId) ?? 0;
  }

  /**
   * Records that `(nodeId, seq)` has been observed. Only advances; lower
   * seqs are silently ignored (we already cover them).
   */
  observe(nodeId: string, seq: number): void {
    if (seq <= 0) return;
    const cur = this.seqs.get(nodeId) ?? 0;
    if (seq > cur) this.seqs.set(nodeId, seq);
  }

  /**
   * Allocates the next seq for `nodeId` and observes it. Returns the new
   * seq. Used by ORSet (F3b) to mint fresh dots on local add.
   */
  next(nodeId: string): number {
    const next = (this.seqs.get(nodeId) ?? 0) + 1;
    this.seqs.set(nodeId, next);
    return next;
  }

  /**
   * Returns true iff this context covers the dot `(nodeId, seq)`, i.e.
   * `seqFor(nodeId) >= seq`.
   */
  covers(nodeId: string, seq: number): boolean {
    return this.seqFor(nodeId) >= seq;
  }

  /**
   * Returns true iff `this` and `other` summarize the exact same set of
   * observed dots.
   */
  equals(other: CausalContext): boolean {
    if (this.seqs.size !== other.seqs.size) return false;
    for (const [node, seq] of this.seqs) {
      if (other.seqs.get(node) !== seq) return false;
    }
    return true;
  }

  /**
   * Returns true iff `this` covers every dot `other` covers AND covers at
   * least one additional dot (i.e. strictly happens-after).
   */
  dominates(other: CausalContext): boolean {
    let strictlyMore = false;
    // Every (node, seq) in `other` must be covered by us.
    for (const [node, otherSeq] of other.seqs) {
      const ourSeq = this.seqs.get(node) ?? 0;
      if (ourSeq < otherSeq) return false;
      if (ourSeq > otherSeq) strictlyMore = true;
    }
    // Any node we know about that `other` doesn't is also "more".
    if (!strictlyMore) {
      for (const [node, ourSeq] of this.seqs) {
        if (ourSeq > 0 && !other.seqs.has(node)) {
          strictlyMore = true;
          break;
        }
      }
    }
    return strictlyMore;
  }

  /**
   * Returns true iff neither context dominates the other AND they are not
   * equal. Concurrent histories cannot be linearized — this drives the
   * MVRegister "preserve both writes" decision and ORSet's add-vs-remove
   * concurrency semantics.
   */
  concurrent(other: CausalContext): boolean {
    if (this.equals(other)) return false;
    return !this.dominates(other) && !other.dominates(this);
  }

  /**
   * Pointwise max of the two contexts. The result dominates (or equals)
   * both inputs.
   */
  merge(other: CausalContext): void {
    for (const [node, seq] of other.seqs) {
      const cur = this.seqs.get(node) ?? 0;
      if (seq > cur) this.seqs.set(node, seq);
    }
  }

  /**
   * Returns a deep copy.
   */
  clone(): CausalContext {
    return new CausalContext(this.seqs);
  }

  /**
   * Plain-object snapshot suitable for JSON / wire transmission. Only
   * includes nodes with seq > 0.
   */
  toJSON(): CausalContextState {
    const out: CausalContextState = {};
    for (const [node, seq] of this.seqs) {
      if (seq > 0) out[node] = seq;
    }
    return out;
  }

  /**
   * Reconstruct from a wire snapshot.
   */
  static fromJSON(state: CausalContextState | undefined | null): CausalContext {
    return new CausalContext(state ?? {});
  }

  /**
   * Pure functional merge — returns a new context, leaves inputs untouched.
   */
  static merge(a: CausalContext, b: CausalContext): CausalContext {
    const out = a.clone();
    out.merge(b);
    return out;
  }

  /**
   * Iterate all `(nodeId, seq)` pairs with seq > 0.
   */
  entries(): IterableIterator<[string, number]> {
    return this.seqs.entries();
  }

  /**
   * Serialize this context into a wire-versioned envelope. Use
   * {@link CausalContext.decodeState} to extract the underlying state, or
   * pair with {@link CausalContext.fromJSON} to rehydrate a CausalContext.
   */
  encode(): string {
    return encodeEnvelope(
      CAUSAL_CONTEXT_TYPE,
      CAUSAL_CONTEXT_FORMAT_VERSION,
      this.toJSON(),
    );
  }

  /**
   * Decode a previously-encoded envelope back into a {@link CausalContextState}.
   * Throws on schema / type / format-version mismatch.
   */
  static decodeState(s: string): CausalContextState {
    return decodeEnvelope<CausalContextState>(
      s,
      CAUSAL_CONTEXT_TYPE,
      CAUSAL_CONTEXT_FORMAT_VERSION,
    );
  }
}
