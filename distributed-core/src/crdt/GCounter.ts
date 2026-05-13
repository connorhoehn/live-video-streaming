import type { Crdt } from './Crdt';
import { decodeEnvelope, encodeEnvelope } from './SerializationEnvelope';

/**
 * Wire/state representation of a GCounter — a per-node monotonic count map.
 */
export type GCounterState = Record<string, number>;

/** Stable type tag used in the serialization envelope. */
const GCOUNTER_TYPE = 'GCounter';
/** Body format version for the GCounter envelope. Bump on body shape changes. */
const GCOUNTER_FORMAT_VERSION = 1;

/**
 * GCounter — grow-only counter.
 *
 * Each replica maintains a monotonic count keyed by its own nodeId. The
 * observable value is the sum across all replicas. Merge takes the
 * per-key max, which is trivially idempotent / commutative / associative.
 *
 * Caveat: GCounter cannot decrement. Use {@link PNCounter} for that.
 */
export class GCounter implements Crdt<GCounterState, number> {
  readonly type = 'GCounter';
  private readonly counts: Map<string, number>;
  private readonly nodeId: string;

  constructor(nodeId: string, initial?: GCounterState) {
    this.nodeId = nodeId;
    this.counts = new Map();
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        if (Number.isFinite(v) && v > 0) this.counts.set(k, v);
      }
    }
  }

  /**
   * Increment the local replica's count by `n` (default 1). `n` must be
   * a non-negative integer.
   */
  increment(n = 1): void {
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
      throw new RangeError(`GCounter.increment requires a non-negative integer, got ${n}`);
    }
    if (n === 0) return;
    this.counts.set(this.nodeId, (this.counts.get(this.nodeId) ?? 0) + n);
  }

  state(): GCounterState {
    const out: GCounterState = {};
    for (const [k, v] of this.counts) out[k] = v;
    return out;
  }

  value(): number {
    let sum = 0;
    for (const v of this.counts.values()) sum += v;
    return sum;
  }

  merge(remote: GCounterState): boolean {
    let changed = false;
    for (const [k, v] of Object.entries(remote)) {
      if (!Number.isFinite(v) || v <= 0) continue;
      const cur = this.counts.get(k) ?? 0;
      if (v > cur) {
        this.counts.set(k, v);
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Pure merge of two states (utility for property tests / external code).
   */
  static mergeStates(a: GCounterState, b: GCounterState): GCounterState {
    const out: GCounterState = { ...a };
    for (const [k, v] of Object.entries(b)) {
      if (!Number.isFinite(v) || v <= 0) continue;
      if (!(k in out) || out[k] < v) out[k] = v;
    }
    return out;
  }

  /**
   * Serialize this counter's state into a wire-versioned envelope. Use
   * {@link GCounter.decode} on the receiving side to validate + extract.
   */
  encode(): string {
    return encodeEnvelope(GCOUNTER_TYPE, GCOUNTER_FORMAT_VERSION, this.state());
  }

  /**
   * Decode a previously-encoded envelope back into a {@link GCounterState}.
   * Throws on schema / type / format-version mismatch.
   */
  static decode(s: string): GCounterState {
    return decodeEnvelope<GCounterState>(s, GCOUNTER_TYPE, GCOUNTER_FORMAT_VERSION);
  }
}
