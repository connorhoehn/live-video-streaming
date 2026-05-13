/**
 * U5 — Reference implementation of {@link ConditionalProtocol}.
 *
 * Wraps any `KVStore<K, { value: V; version: number }>` and exposes a
 * version-tracking compare-and-swap surface on top of it. The store's
 * value type is intentionally not `V` directly — the version travels with
 * the value so a single `get` is enough to read both for the
 * read-modify-write step.
 *
 * Concurrency
 * -----------
 * `cas` and `casVersion` perform a read-modify-write against the
 * underlying store. The JS event loop serializes synchronous fragments
 * but it does NOT serialize across `await` boundaries on
 * `KVStore.get`/`put` — two concurrent `cas` calls on the same key can
 * easily interleave their read and write phases and both observe
 * "current" before either writes, which would let both succeed.
 *
 * The class therefore maintains a per-key FIFO promise chain (`queues`).
 * Every `cas`/`casVersion` enqueues its read-modify-write closure onto
 * the chain for its key; the closure runs strictly after the previous
 * one's promise settles. This makes per-key CAS sequential within a
 * single instance.
 *
 * The serialization is per-instance. Cluster-wide CAS = compose with
 * `RequestCoordinator` + Raft or B2's `QuorumProtocol`.
 */

import type { KVStore } from '../../persistence/kv/KVStore';
import type {
  CASResult,
  ConditionalProtocol,
} from './ConditionalProtocol';

/**
 * Stored shape used by `VersionedKVStoreCAS`. The version monotonically
 * increases by 1 per committed write; absent keys are treated as
 * `version: 0` for the next-write computation.
 */
export interface VersionedValue<V> {
  readonly value: V;
  readonly version: number;
}

export interface VersionedKVStoreCASOptions<K, V> {
  /**
   * Underlying KV store. The value shape is `{ value, version }` so the
   * version is read alongside the value in a single `get`.
   */
  store: KVStore<K, VersionedValue<V>>;

  /**
   * Equality predicate for the value-CAS path (`cas`). Default: deep
   * structural equality via canonical JSON encoding (mirrors the
   * `MemoryKVStore` checksum approach — sufficient for plain-data values
   * and consistent with the rest of the library).
   */
  valueEquals?: (a: V, b: V) => boolean;
}

/**
 * Reference impl of {@link ConditionalProtocol}. Wraps any KVStore and
 * adds value- and version-based CAS with per-key serialization.
 */
export class VersionedKVStoreCAS<K, V>
  implements ConditionalProtocol<K, V>
{
  private readonly store: KVStore<K, VersionedValue<V>>;
  private readonly valueEquals: (a: V, b: V) => boolean;

  /**
   * Per-key tail of the serialization queue. Each entry is the promise
   * for the most recently enqueued CAS on that key; new operations chain
   * via `.then` so they wait for it to settle before running.
   *
   * Entries are deleted as soon as their queued op finishes AND nobody
   * else is waiting (the entry only stays in the map while a chain is
   * "live"). This keeps the map size bounded by the number of keys
   * currently under contention rather than the total keys ever touched.
   */
  private readonly queues: Map<K, Promise<unknown>> = new Map();

  constructor(opts: VersionedKVStoreCASOptions<K, V>) {
    this.store = opts.store;
    this.valueEquals = opts.valueEquals ?? defaultValueEquals;
  }

  async cas(
    key: K,
    expected: V | undefined,
    next: V | undefined,
  ): Promise<CASResult<V>> {
    return this.runSerialized(key, async () => {
      const current = await this.store.get(key);
      const currentValue = current?.value;
      const currentVersion = current?.version ?? 0;

      if (!this.expectedMatches(expected, current, currentValue)) {
        return {
          kind: 'aborted',
          reason: 'mismatch',
          current: currentValue,
          currentVersion,
        };
      }

      return this.applyNext(key, next, currentVersion);
    });
  }

  async casVersion(
    key: K,
    expectedVersion: number,
    next: V | undefined,
  ): Promise<CASResult<V>> {
    return this.runSerialized(key, async () => {
      const current = await this.store.get(key);
      const currentValue = current?.value;
      const currentVersion = current?.version ?? 0;

      if (currentVersion !== expectedVersion) {
        return {
          kind: 'aborted',
          reason: 'mismatch',
          current: currentValue,
          currentVersion,
        };
      }

      return this.applyNext(key, next, currentVersion);
    });
  }

  // -- internals ----------------------------------------------------------

  /**
   * Decide whether the `expected` argument matches what's currently in
   * the store. The four cases mirror the spec:
   *
   *   expected | current  | matches?
   *   ---------|----------|---------
   *   absent   | absent   | yes
   *   absent   | present  | no
   *   present  | absent   | no
   *   present  | present  | iff valueEquals(current, expected)
   */
  private expectedMatches(
    expected: V | undefined,
    current: VersionedValue<V> | undefined,
    currentValue: V | undefined,
  ): boolean {
    if (expected === undefined && current === undefined) return true;
    if (expected === undefined && current !== undefined) return false;
    if (expected !== undefined && current === undefined) return false;
    // Both defined.
    return this.valueEquals(currentValue as V, expected as V);
  }

  /**
   * Apply the post-precondition write phase. `next === undefined` means
   * "delete on match" — we drop the entry but still report the bumped
   * version so callers can chain further CASes against the new state.
   *
   * Returns a `committed` result on success or `'unavailable'` if the
   * store throws on `put` / `delete` (e.g. transient backend failure).
   */
  private async applyNext(
    key: K,
    next: V | undefined,
    currentVersion: number,
  ): Promise<CASResult<V>> {
    const newVersion = currentVersion + 1;
    try {
      if (next === undefined) {
        await this.store.delete(key);
      } else {
        await this.store.put(key, { value: next, version: newVersion });
      }
    } catch {
      // Store layer rejected the write. Surface as `unavailable` so
      // callers can distinguish from a precondition mismatch.
      return {
        kind: 'aborted',
        reason: 'unavailable',
        current: undefined,
        currentVersion,
      };
    }
    return { kind: 'committed', value: next, version: newVersion };
  }

  /**
   * Run `op` serialized against any other op on the same key. Internally
   * this maintains a FIFO promise chain: each new op waits for the prior
   * tail to settle before running, so the read-modify-write window
   * cannot interleave with another concurrent CAS on the same key.
   *
   * The chain entry is removed when the op settles AND it was the last
   * one queued — keeps the map bounded by current contention rather than
   * cumulative touch count.
   */
  private runSerialized<R>(key: K, op: () => Promise<R>): Promise<R> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    // Run after `prev` settles — `.then(undefined, undefined)` would
    // propagate rejection, so swallow `prev`'s outcome explicitly. The
    // current op's own success/failure is what we expose to the caller.
    const next = prev.then(
      () => op(),
      () => op(),
    );
    this.queues.set(key, next);

    // Clean up the entry once we settle, but only if nobody else has
    // chained behind us in the meantime.
    const cleanup = (): void => {
      if (this.queues.get(key) === next) {
        this.queues.delete(key);
      }
    };
    next.then(cleanup, cleanup);

    return next;
  }
}

/**
 * Canonical-JSON deep equality. Sufficient for plain data values
 * (objects, arrays, primitives). Mirrors the `MemoryKVStore` snapshot
 * checksum — same family of "structural equality without a deep-equals
 * dep" trick used elsewhere in the library.
 *
 * Cycles are NOT supported; callers with cyclic value graphs supply a
 * custom `valueEquals`.
 */
function defaultValueEquals<V>(a: V, b: V): boolean {
  if (Object.is(a, b)) return true;
  // `JSON.stringify` is order-sensitive; for object equality we need a
  // canonical encoding. Two objects with the same key/value set but
  // different key insertion orders should compare equal.
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Canonical JSON encoding: sort object keys at every level. Arrays keep
 * their order. Primitives serialize via `JSON.stringify`. Returns a
 * string suitable for `===` comparison.
 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  // Plain object: sort keys.
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    out[k] = canonicalize(obj[k]);
  }
  return out;
}
