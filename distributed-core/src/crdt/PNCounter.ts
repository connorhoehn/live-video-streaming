import type { Crdt } from './Crdt';
import { GCounter, GCounterState } from './GCounter';
import { decodeEnvelope, encodeEnvelope } from './SerializationEnvelope';

/** Stable type tag used in the serialization envelope. */
const PNCOUNTER_TYPE = 'PNCounter';
/** Body format version for the PNCounter envelope. */
const PNCOUNTER_FORMAT_VERSION = 1;

/**
 * Wire/state representation of a PNCounter — two GCounter states.
 */
export interface PNCounterState {
  /** Per-node positive contributions. */
  p: GCounterState;
  /** Per-node negative contributions. */
  n: GCounterState;
}

/**
 * PNCounter — positive-negative counter.
 *
 * Composed of two GCounters: `p` accumulates increments, `n` accumulates
 * decrements. The observable value is `sum(p) - sum(n)`. Both halves
 * inherit GCounter's CRDT properties so the composite is also a CRDT.
 */
export class PNCounter implements Crdt<PNCounterState, number> {
  readonly type = 'PNCounter';
  private readonly p: GCounter;
  private readonly n: GCounter;

  constructor(nodeId: string, initial?: PNCounterState) {
    this.p = new GCounter(nodeId, initial?.p);
    this.n = new GCounter(nodeId, initial?.n);
  }

  /**
   * Increment the counter by `n` (default 1). `n` must be a non-negative
   * integer; use `decrement` for the opposite direction.
   */
  increment(n = 1): void {
    this.p.increment(n);
  }

  /**
   * Decrement the counter by `n` (default 1). `n` must be a non-negative
   * integer.
   */
  decrement(n = 1): void {
    this.n.increment(n);
  }

  state(): PNCounterState {
    return { p: this.p.state(), n: this.n.state() };
  }

  value(): number {
    return this.p.value() - this.n.value();
  }

  merge(remote: PNCounterState): boolean {
    const a = this.p.merge(remote.p ?? {});
    const b = this.n.merge(remote.n ?? {});
    return a || b;
  }

  static mergeStates(a: PNCounterState, b: PNCounterState): PNCounterState {
    return {
      p: GCounter.mergeStates(a.p, b.p),
      n: GCounter.mergeStates(a.n, b.n),
    };
  }

  /**
   * Serialize this counter's state into a wire-versioned envelope.
   */
  encode(): string {
    return encodeEnvelope(PNCOUNTER_TYPE, PNCOUNTER_FORMAT_VERSION, this.state());
  }

  /**
   * Decode a previously-encoded envelope back into a {@link PNCounterState}.
   * Throws on schema / type / format-version mismatch.
   */
  static decode(s: string): PNCounterState {
    return decodeEnvelope<PNCounterState>(s, PNCOUNTER_TYPE, PNCOUNTER_FORMAT_VERSION);
  }
}
