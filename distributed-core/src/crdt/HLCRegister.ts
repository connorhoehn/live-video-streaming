import type { Crdt } from './Crdt';
import { HybridLogicalClock, type HLCTimestamp } from './HybridLogicalClock';
import { decodeEnvelope, encodeEnvelope } from './SerializationEnvelope';

/** Stable type tag used in the serialization envelope. */
const HLC_REGISTER_TYPE = 'HLCRegister';
/** Body format version for the HLCRegister envelope. */
const HLC_REGISTER_FORMAT_VERSION = 1;

/**
 * Wire/state representation of an HLC-Register — value plus the HLC
 * timestamp that wrote it.
 */
export interface HLCRegisterState<T> {
  /** The current winning value, or `null` for "never written". */
  v: T | null;
  /** HLC timestamp of the winning write, or `null` if unset. */
  ts: HLCTimestamp | null;
}

/**
 * HLCRegister — last-writer-wins register that uses an HLC timestamp
 * natively, preserving the `(l, c, nodeId)` total ordering.
 *
 * Sibling of {@link LWWRegister} for consumers that already have an HLC
 * in-flight (e.g. via {@link HybridLogicalClock}) and don't want to
 * collapse it to a single physical-time number — that collapse loses
 * the logical counter `c`, which is what disambiguates concurrent
 * writes that landed in the same wall-clock millisecond.
 *
 * Merge semantics:
 * - The state with the strictly-greater HLC `(l, c, nodeId)` wins.
 * - Full tie (same `(l, c, nodeId)`): a value-level tiebreak by
 *   serialized JSON keeps merges commutative even when callers
 *   fabricate equal-timestamp writes with different values.
 *
 * @public
 */
export class HLCRegister<T> implements Crdt<HLCRegisterState<T>, T | null> {
  readonly type = 'HLCRegister';
  private val: T | null;
  private ts: HLCTimestamp | null;

  constructor(initial?: HLCRegisterState<T>) {
    this.val = initial?.v ?? null;
    this.ts = initial?.ts ?? null;
  }

  /**
   * Write `value` at the given HLC timestamp. Drops the write if `ts`
   * does not strictly beat the current state — the local replica keeps
   * its own latest write semantics deterministic by feeding a
   * {@link HybridLogicalClock}.tick() result here.
   */
  set(value: T, ts: HLCTimestamp): void {
    if (this.ts && HybridLogicalClock.compare(ts, this.ts) <= 0) {
      // Don't lose data on equal-timestamp writes — same-timestamp
      // collisions go through the JSON tiebreak in mergeStates so the
      // result is commutative.
      const remote: HLCRegisterState<T> = { v: value, ts };
      const next = HLCRegister.mergeStates(this.state(), remote);
      this.val = next.v;
      this.ts = next.ts;
      return;
    }
    this.val = value;
    this.ts = ts;
  }

  get(): T | null {
    return this.val;
  }

  state(): HLCRegisterState<T> {
    return { v: this.val, ts: this.ts };
  }

  value(): T | null {
    return this.val;
  }

  merge(remote: HLCRegisterState<T>): boolean {
    const cur = this.state();
    const winner = HLCRegister.mergeStates(cur, remote);
    if (
      winner.v === cur.v &&
      sameTs(winner.ts, cur.ts)
    ) {
      return false;
    }
    this.val = winner.v;
    this.ts = winner.ts;
    return true;
  }

  /**
   * Returns true iff `a` strictly beats `b` in HLC `(l, c, nodeId)`
   * lex order. A `null` timestamp is the smallest possible value
   * (matches "never written").
   */
  static beats<T>(a: HLCRegisterState<T>, b: HLCRegisterState<T>): boolean {
    if (a.ts === null && b.ts === null) return false;
    if (b.ts === null) return true;
    if (a.ts === null) return false;
    return HybridLogicalClock.compare(a.ts, b.ts) > 0;
  }

  static mergeStates<T>(a: HLCRegisterState<T>, b: HLCRegisterState<T>): HLCRegisterState<T> {
    if (HLCRegister.beats(a, b)) return { v: a.v, ts: a.ts };
    if (HLCRegister.beats(b, a)) return { v: b.v, ts: b.ts };
    // Full (l, c, nodeId) tie. Tiebreak on serialized value so the
    // result is commutative even if callers crafted two distinct values
    // at the same HLC timestamp (can't happen via local set() but can
    // via hand-rolled state literals).
    const va = JSON.stringify(a.v);
    const vb = JSON.stringify(b.v);
    return va >= vb ? { v: a.v, ts: a.ts } : { v: b.v, ts: b.ts };
  }

  encode(): string {
    return encodeEnvelope(HLC_REGISTER_TYPE, HLC_REGISTER_FORMAT_VERSION, this.state());
  }

  static decode<T>(s: string): HLCRegisterState<T> {
    return decodeEnvelope<HLCRegisterState<T>>(
      s,
      HLC_REGISTER_TYPE,
      HLC_REGISTER_FORMAT_VERSION,
    );
  }
}

function sameTs(a: HLCTimestamp | null, b: HLCTimestamp | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.l === b.l && a.c === b.c && a.nodeId === b.nodeId;
}
