import type { Crdt } from './Crdt';
import { CausalContext, CausalContextState } from './CausalContext';
import { decodeEnvelope, encodeEnvelope } from './SerializationEnvelope';

/** Stable type tag used in the serialization envelope. */
const MV_REGISTER_TYPE = 'MVRegister';
/** Body format version for the MVRegister envelope. */
const MV_REGISTER_FORMAT_VERSION = 1;

/**
 * A single concurrent write. `value` is the payload; `ctx` is a causal
 * context summarizing the writes the author had observed at the moment
 * of writing. Two entries are concurrent iff their contexts are
 * concurrent.
 */
export interface MVRegisterEntry<T> {
  value: T;
  ctx: CausalContextState;
}

/**
 * Wire/state representation of an MVRegister — the set of currently-live
 * concurrent values. Causally-dominated values have been pruned.
 */
export interface MVRegisterState<T> {
  entries: MVRegisterEntry<T>[];
}

/**
 * MVRegister — multi-value register that preserves concurrent writes.
 *
 * Internally, each write captures the local CausalContext at write-time
 * (then bumps the local seq, so future writes dominate it). On merge,
 * an entry survives iff no other entry's context strictly dominates it.
 * Concurrent writes therefore both survive and the consumer must resolve
 * the conflict at read-time.
 *
 * Once any entry causally dominates the others, the register collapses
 * back to a single value.
 */
export class MVRegister<T> implements Crdt<MVRegisterState<T>, T[]> {
  readonly type = 'MVRegister';
  private readonly nodeId: string;
  private entries: MVRegisterEntry<T>[];
  /** Local view of all observed seqs — used to mint contexts on `set`. */
  private readonly localCtx: CausalContext;

  constructor(nodeId: string, initial?: MVRegisterState<T>) {
    this.nodeId = nodeId;
    this.entries = [];
    this.localCtx = new CausalContext();
    if (initial?.entries) {
      for (const e of initial.entries) {
        this.entries.push({ value: e.value, ctx: MVRegister.canonicalCtx(e.ctx) });
        this.localCtx.merge(CausalContext.fromJSON(e.ctx));
      }
    }
  }

  /**
   * Write `value`. The new entry's context dominates every entry the
   * local replica has previously observed, so it replaces them all on
   * this replica. Concurrent writes from other replicas may survive at
   * merge-time.
   */
  set(value: T): void {
    // Mint a fresh dot for this write and record it in the local context.
    this.localCtx.next(this.nodeId);
    // The new entry's context is a snapshot of everything we've observed
    // (including the freshly-bumped seq). This dominates all current
    // entries on this replica, so they're pruned.
    const newCtx = MVRegister.canonicalCtx(this.localCtx.toJSON());
    this.entries = [{ value, ctx: newCtx }];
  }

  /**
   * Returns the array of currently-live values. Length 0 means "never
   * written"; length > 1 means "concurrent writes — caller must resolve".
   */
  values(): T[] {
    return this.entries.map((e) => e.value);
  }

  state(): MVRegisterState<T> {
    return {
      entries: this.entries.map((e) => ({ value: e.value, ctx: { ...e.ctx } })),
    };
  }

  value(): T[] {
    return this.values();
  }

  merge(remote: MVRegisterState<T>): boolean {
    const before = this.entries;
    const remoteEntries = remote.entries ?? [];

    // Union all entries, then drop any whose context is strictly dominated
    // by another entry in the union. Equal contexts (same dot-set) collapse
    // to a single entry — we keep the existing one for stability.
    const all: MVRegisterEntry<T>[] = [];
    const seen = new Set<string>();
    for (const e of [...before, ...remoteEntries]) {
      const key = MVRegister.canonicalCtxKey(e.ctx) + '|' + MVRegister.valueKey(e.value);
      if (seen.has(key)) continue;
      seen.add(key);
      // Canonicalize ctx so structural equality / JSON.stringify is stable.
      all.push({ value: e.value, ctx: MVRegister.canonicalCtx(e.ctx) });
    }

    // Update the local context to dominate everything we've seen, so
    // subsequent local writes properly dominate the merged entries.
    for (const e of remoteEntries) {
      this.localCtx.merge(CausalContext.fromJSON(e.ctx));
    }

    const survivors: MVRegisterEntry<T>[] = [];
    for (let i = 0; i < all.length; i++) {
      const ci = CausalContext.fromJSON(all[i]!.ctx);
      let dominated = false;
      for (let j = 0; j < all.length; j++) {
        if (i === j) continue;
        const cj = CausalContext.fromJSON(all[j]!.ctx);
        if (cj.dominates(ci)) {
          dominated = true;
          break;
        }
      }
      if (!dominated) survivors.push(all[i]!);
    }

    // Stable de-dup: entries with identical (ctx, value) keys collapse.
    const out: MVRegisterEntry<T>[] = [];
    const outSeen = new Set<string>();
    for (const e of survivors) {
      const key = MVRegister.canonicalCtxKey(e.ctx) + '|' + MVRegister.valueKey(e.value);
      if (!outSeen.has(key)) {
        outSeen.add(key);
        out.push(e);
      }
    }

    // Sort deterministically so structural equality holds across replicas.
    out.sort((a, b) => {
      const ka = MVRegister.canonicalCtxKey(a.ctx) + '|' + MVRegister.valueKey(a.value);
      const kb = MVRegister.canonicalCtxKey(b.ctx) + '|' + MVRegister.valueKey(b.value);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

    const changed = !MVRegister.entriesEqual(before, out);
    this.entries = out;
    return changed;
  }

  /** Stable canonical key for a causal-context state. */
  private static canonicalCtxKey(ctx: CausalContextState): string {
    const keys = Object.keys(ctx).sort();
    return keys.map((k) => `${k}:${ctx[k]}`).join(',');
  }

  /**
   * Returns a context object whose own-property iteration order is
   * lexicographic by nodeId. Two semantically-equal contexts produce
   * structurally identical objects, which keeps the merged state
   * `JSON.stringify`-stable across orderings of the inputs.
   */
  private static canonicalCtx(ctx: CausalContextState): CausalContextState {
    const out: CausalContextState = {};
    for (const k of Object.keys(ctx).sort()) out[k] = ctx[k]!;
    return out;
  }

  private static valueKey<T>(v: T): string {
    return JSON.stringify(v);
  }

  private static entriesEqual<T>(a: MVRegisterEntry<T>[], b: MVRegisterEntry<T>[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const ka = MVRegister.canonicalCtxKey(a[i]!.ctx) + '|' + MVRegister.valueKey(a[i]!.value);
      const kb = MVRegister.canonicalCtxKey(b[i]!.ctx) + '|' + MVRegister.valueKey(b[i]!.value);
      if (ka !== kb) return false;
    }
    return true;
  }

  static mergeStates<T>(a: MVRegisterState<T>, b: MVRegisterState<T>): MVRegisterState<T> {
    const all: MVRegisterEntry<T>[] = [];
    const seen = new Set<string>();
    for (const e of [...(a.entries ?? []), ...(b.entries ?? [])]) {
      const key = MVRegister.canonicalCtxKey(e.ctx) + '|' + MVRegister.valueKey(e.value);
      if (seen.has(key)) continue;
      seen.add(key);
      all.push({ value: e.value, ctx: MVRegister.canonicalCtx(e.ctx) });
    }
    const survivors: MVRegisterEntry<T>[] = [];
    for (let i = 0; i < all.length; i++) {
      const ci = CausalContext.fromJSON(all[i]!.ctx);
      let dominated = false;
      for (let j = 0; j < all.length; j++) {
        if (i === j) continue;
        const cj = CausalContext.fromJSON(all[j]!.ctx);
        if (cj.dominates(ci)) {
          dominated = true;
          break;
        }
      }
      if (!dominated) survivors.push(all[i]!);
    }
    survivors.sort((x, y) => {
      const kx = MVRegister.canonicalCtxKey(x.ctx) + '|' + MVRegister.valueKey(x.value);
      const ky = MVRegister.canonicalCtxKey(y.ctx) + '|' + MVRegister.valueKey(y.value);
      return kx < ky ? -1 : kx > ky ? 1 : 0;
    });
    return { entries: survivors };
  }

  /**
   * Serialize this register's state into a wire-versioned envelope.
   */
  encode(): string {
    return encodeEnvelope(MV_REGISTER_TYPE, MV_REGISTER_FORMAT_VERSION, this.state());
  }

  /**
   * Decode a previously-encoded envelope back into a {@link MVRegisterState}.
   * Throws on schema / type / format-version mismatch.
   */
  static decode<T>(s: string): MVRegisterState<T> {
    return decodeEnvelope<MVRegisterState<T>>(
      s,
      MV_REGISTER_TYPE,
      MV_REGISTER_FORMAT_VERSION,
    );
  }
}
