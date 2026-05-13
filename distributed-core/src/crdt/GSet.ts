import type { Crdt } from './Crdt';
import { decodeEnvelope, encodeEnvelope } from './SerializationEnvelope';

/**
 * Wire/state representation of a GSet — the full element set.
 */
export type GSetState<T> = T[];

/** Stable type tag used in the serialization envelope. */
const GSET_TYPE = 'GSet';
/** Body format version for the GSet envelope. */
const GSET_FORMAT_VERSION = 1;

/**
 * GSet — grow-only set.
 *
 * Elements can be added but never removed. Merge is set union, which is
 * trivially idempotent / commutative / associative.
 *
 * Element type `T` must be JSON-serializable and have a stable string
 * representation (or be a primitive). Internally elements are keyed by
 * `JSON.stringify(element)`.
 */
export class GSet<T> implements Crdt<GSetState<T>, ReadonlySet<T>> {
  readonly type = 'GSet';
  private readonly elems: Map<string, T>;

  constructor(initial?: Iterable<T>) {
    this.elems = new Map();
    if (initial) {
      for (const e of initial) this.elems.set(GSet.keyOf(e), e);
    }
  }

  add(elem: T): void {
    this.elems.set(GSet.keyOf(elem), elem);
  }

  has(elem: T): boolean {
    return this.elems.has(GSet.keyOf(elem));
  }

  size(): number {
    return this.elems.size;
  }

  values(): ReadonlySet<T> {
    return new Set(this.elems.values());
  }

  state(): GSetState<T> {
    return Array.from(this.elems.values());
  }

  value(): ReadonlySet<T> {
    return this.values();
  }

  merge(remote: GSetState<T>): boolean {
    let changed = false;
    for (const e of remote) {
      const k = GSet.keyOf(e);
      if (!this.elems.has(k)) {
        this.elems.set(k, e);
        changed = true;
      }
    }
    return changed;
  }

  static mergeStates<T>(a: GSetState<T>, b: GSetState<T>): GSetState<T> {
    const map = new Map<string, T>();
    for (const e of a) map.set(GSet.keyOf(e), e);
    for (const e of b) {
      const k = GSet.keyOf(e);
      if (!map.has(k)) map.set(k, e);
    }
    return Array.from(map.values());
  }

  /** Stable string key. Primitive shortcut for performance; JSON otherwise. */
  static keyOf<T>(elem: T): string {
    const t = typeof elem;
    if (t === 'string') return `s:${elem as unknown as string}`;
    if (t === 'number' || t === 'boolean' || t === 'bigint') return `p:${String(elem)}`;
    if (elem === null) return 'n:';
    if (elem === undefined) return 'u:';
    return `j:${JSON.stringify(elem)}`;
  }

  /**
   * Serialize this set's state into a wire-versioned envelope.
   */
  encode(): string {
    return encodeEnvelope(GSET_TYPE, GSET_FORMAT_VERSION, this.state());
  }

  /**
   * Decode a previously-encoded envelope back into a {@link GSetState}.
   * Throws on schema / type / format-version mismatch.
   */
  static decode<T>(s: string): GSetState<T> {
    return decodeEnvelope<GSetState<T>>(s, GSET_TYPE, GSET_FORMAT_VERSION);
  }
}
