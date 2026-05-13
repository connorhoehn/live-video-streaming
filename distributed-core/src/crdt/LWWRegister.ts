import type { Crdt } from './Crdt';
import { decodeEnvelope, encodeEnvelope } from './SerializationEnvelope';

/** Stable type tag used in the serialization envelope. */
const LWW_REGISTER_TYPE = 'LWWRegister';
/** Body format version for the LWWRegister envelope. */
const LWW_REGISTER_FORMAT_VERSION = 1;

/**
 * Wire/state representation of an LWW-Register — value plus the (ts, nodeId)
 * pair that wrote it.
 */
export interface LWWRegisterState<T> {
  /** The current winning value, or `null` for "never written". */
  v: T | null;
  /** Logical / wall-clock timestamp of the winning write (0 if unset). */
  ts: number;
  /** NodeId of the winning writer (used for tie-breaking). */
  node: string;
}

/**
 * LWWRegister — last-writer-wins single-value register.
 *
 * Each write carries a `(ts, nodeId)` pair. The merge keeps the entry with
 * the highest `ts`; ties are broken by lexicographic `nodeId` so that all
 * replicas converge on the same winner deterministically.
 *
 * Concurrent writes (same nodeId can't issue them, but two replicas can)
 * are silently lossy — only one survives. Use {@link MVRegister} if you
 * need to preserve concurrent writes.
 */
export class LWWRegister<T> implements Crdt<LWWRegisterState<T>, T | null> {
  readonly type = 'LWWRegister';
  private val: T | null;
  private ts: number;
  private node: string;
  private readonly nodeId: string;

  constructor(nodeId: string, initial?: LWWRegisterState<T>) {
    this.nodeId = nodeId;
    this.val = initial?.v ?? null;
    this.ts = initial?.ts ?? 0;
    this.node = initial?.node ?? '';
  }

  /**
   * Write `value` with the given timestamp (or `Date.now()` if omitted).
   * Lower-or-equal timestamps from the same node are dropped to preserve
   * monotonicity; equal timestamps still apply so the local replica
   * always reflects its latest write.
   */
  set(value: T, timestamp: number = Date.now()): void {
    // Locally, force monotonicity by bumping past any prior timestamp.
    // This keeps `set` causally ordered for the local replica.
    const ts = timestamp > this.ts ? timestamp : this.ts + 1;
    this.val = value;
    this.ts = ts;
    this.node = this.nodeId;
  }

  get(): T | null {
    return this.val;
  }

  state(): LWWRegisterState<T> {
    return { v: this.val, ts: this.ts, node: this.node };
  }

  value(): T | null {
    return this.val;
  }

  merge(remote: LWWRegisterState<T>): boolean {
    const cur = this.state();
    const winner = LWWRegister.mergeStates(cur, remote);
    if (winner.v === cur.v && winner.ts === cur.ts && winner.node === cur.node) {
      return false;
    }
    this.val = winner.v;
    this.ts = winner.ts;
    this.node = winner.node;
    return true;
  }

  /**
   * Returns true iff `a` strictly beats `b` in (ts, nodeId) ordering.
   *
   * On a full (ts, node) tie this returns false — the values are
   * effectively interchangeable. {@link mergeStates} picks one
   * deterministically using a value-level tiebreak so commutativity
   * still holds even when callers fabricate equal-(ts, node) writes
   * with different values.
   */
  static beats<T>(a: LWWRegisterState<T>, b: LWWRegisterState<T>): boolean {
    if (a.ts !== b.ts) return a.ts > b.ts;
    if (a.node !== b.node) return a.node > b.node;
    return false;
  }

  static mergeStates<T>(a: LWWRegisterState<T>, b: LWWRegisterState<T>): LWWRegisterState<T> {
    if (LWWRegister.beats(a, b)) return { ...a };
    if (LWWRegister.beats(b, a)) return { ...b };
    // (ts, node) tie. Tiebreak on serialized value so the result is
    // commutative even if callers crafted two distinct values with the
    // same (ts, node) — this can't happen via local set() but can via
    // hand-rolled state literals.
    const va = JSON.stringify(a.v);
    const vb = JSON.stringify(b.v);
    return va >= vb ? { ...a } : { ...b };
  }

  /**
   * Serialize this register's state into a wire-versioned envelope.
   */
  encode(): string {
    return encodeEnvelope(LWW_REGISTER_TYPE, LWW_REGISTER_FORMAT_VERSION, this.state());
  }

  /**
   * Decode a previously-encoded envelope back into a {@link LWWRegisterState}.
   * Throws on schema / type / format-version mismatch.
   */
  static decode<T>(s: string): LWWRegisterState<T> {
    return decodeEnvelope<LWWRegisterState<T>>(
      s,
      LWW_REGISTER_TYPE,
      LWW_REGISTER_FORMAT_VERSION,
    );
  }
}
