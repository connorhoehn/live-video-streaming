/**
 * Delayed-delivery store (T4 / library-expansion-3).
 *
 * Sync state primitive that holds envelopes scheduled for future
 * delivery (`env.delayUntilMs`). A separate `DelayedSweeper` class
 * (parallel to v0.9 U1 `TTLSweeper`) drains due entries on an interval
 * and hands them to a consumer-supplied promotion callback.
 *
 * Use cases:
 *   - Scheduled retries with backoff (T9 DLQ + DelayedStore composition).
 *   - Time-bucketed work ("process this notification at 9am tomorrow").
 *   - Deferred trigger fanout (cron-shaped without external cron).
 *
 * Library does NOT cap the maximum delay (SQS caps at 15 min; we don't).
 * Library does NOT ship a separate "enqueueAt(env, atMs)" surface — the
 * delay is read from `env.delayUntilMs` (the foundational T1 envelope
 * shape already carries it). Envelopes without `delayUntilMs` are
 * treated as immediately due (delayUntilMs = 0); the next sweep
 * promotes them.
 *
 * Storage shape: a single sorted array `entries` keyed by
 * `(delayUntilMs, sequence)` ascending — sequence tiebreaker keeps the
 * order deterministic across replicas. `popDue(nowMs)` walks from the
 * front and removes the prefix whose `delayUntilMs <= nowMs`.
 *
 * Snapshot/restore are sorted-stable so a Raft snapshot loaded on a
 * follower yields the same iteration order as the leader.
 *
 * Like the rest of the queue primitives, the library ships state
 * containers + helper sweepers. Whether the consumer's state machine
 * proposes the promotion command (Raft round-trip) or applies it
 * locally (fast, single-node) is a consumer decision.
 */

import type { Envelope, EnvelopeId } from '../envelope/Envelope';

interface DelayedEntry<T> {
  readonly env: Envelope<T>;
  readonly delayUntilMs: number;
  readonly seq: number;
}

/** Result of `popDue` / `peekDue`: due envelopes with their delay-until timestamp. */
export interface DelayedStore<T> {
  /**
   * Insert an envelope. `delayUntilMs` defaults to 0 (immediately due)
   * when not present on the envelope.
   */
  add(env: Envelope<T>): void;

  /**
   * Remove an envelope by id. Returns true iff present. Used by consumer
   * code that needs to cancel a scheduled delivery (rare).
   */
  remove(id: EnvelopeId): boolean;

  /** Return whether an id is currently scheduled. */
  has(id: EnvelopeId): boolean;

  /**
   * Remove and return the prefix of due entries (`delayUntilMs <= nowMs`),
   * up to `batchSize` entries (default unlimited). Sorted by
   * `(delayUntilMs, insertion-order)` ascending.
   */
  popDue(nowMs: number, batchSize?: number): Envelope<T>[];

  /**
   * Return (without removing) the prefix of due entries up to `batchSize`.
   */
  peekDue(nowMs: number, batchSize?: number): readonly Envelope<T>[];

  /** Total entries (ready + future). */
  size(): number;

  /**
   * `delayUntilMs` of the next entry, or null when empty. Useful for
   * sweeper cadence tuning ("sleep until next-due").
   */
  nextDueAt(): number | null;

  /** Drop everything. */
  clear(): void;

  /** Snapshot (sorted) for Raft replication. */
  snapshot(): readonly Envelope<T>[];

  /** Restore from snapshot. */
  restore(envs: readonly Envelope<T>[]): void;
}

/** In-memory reference impl. */
export class InMemoryDelayedStore<T> implements DelayedStore<T> {
  private entries: DelayedEntry<T>[] = [];
  private readonly byId = new Map<EnvelopeId, DelayedEntry<T>>();
  private nextSeq = 0;

  add(env: Envelope<T>): void {
    if (this.byId.has(env.id)) {
      // Idempotent: replace prior entry with new schedule.
      this.removeInternal(env.id);
    }
    const delayUntilMs = env.delayUntilMs ?? 0;
    const entry: DelayedEntry<T> = { env, delayUntilMs, seq: this.nextSeq++ };
    const idx = this.lowerBound(entry.delayUntilMs, entry.seq);
    this.entries.splice(idx, 0, entry);
    this.byId.set(env.id, entry);
  }

  remove(id: EnvelopeId): boolean {
    return this.removeInternal(id);
  }

  has(id: EnvelopeId): boolean {
    return this.byId.has(id);
  }

  popDue(nowMs: number, batchSize?: number): Envelope<T>[] {
    const cap = batchSize !== undefined ? Math.max(0, batchSize) : Infinity;
    const out: Envelope<T>[] = [];
    while (this.entries.length > 0 && out.length < cap) {
      const head = this.entries[0];
      if (head.delayUntilMs > nowMs) break;
      this.entries.shift();
      this.byId.delete(head.env.id);
      out.push(head.env);
    }
    return out;
  }

  peekDue(nowMs: number, batchSize?: number): readonly Envelope<T>[] {
    const cap = batchSize !== undefined ? Math.max(0, batchSize) : Infinity;
    const out: Envelope<T>[] = [];
    for (let i = 0; i < this.entries.length && out.length < cap; i++) {
      const entry = this.entries[i];
      if (entry.delayUntilMs > nowMs) break;
      out.push(entry.env);
    }
    return out;
  }

  size(): number {
    return this.entries.length;
  }

  nextDueAt(): number | null {
    return this.entries.length === 0 ? null : this.entries[0].delayUntilMs;
  }

  clear(): void {
    this.entries = [];
    this.byId.clear();
  }

  snapshot(): readonly Envelope<T>[] {
    return this.entries.map((e) => e.env);
  }

  restore(envs: readonly Envelope<T>[]): void {
    this.entries = [];
    this.byId.clear();
    this.nextSeq = 0;
    for (const env of envs) this.add(env);
  }

  // ---- internals ---------------------------------------------------------

  private removeInternal(id: EnvelopeId): boolean {
    const entry = this.byId.get(id);
    if (entry === undefined) return false;
    const idx = this.findIndex(entry);
    if (idx >= 0) this.entries.splice(idx, 1);
    this.byId.delete(id);
    return true;
  }

  /** Find the entry's index by binary-searching on (delayUntilMs, seq). */
  private findIndex(entry: DelayedEntry<T>): number {
    const lo = this.lowerBound(entry.delayUntilMs, entry.seq);
    if (lo < this.entries.length && this.entries[lo].seq === entry.seq) {
      return lo;
    }
    return -1;
  }

  /**
   * lower_bound on (delayUntilMs, seq) — returns the first index whose
   * (delayUntilMs, seq) >= (target.delayUntilMs, target.seq).
   */
  private lowerBound(targetDelay: number, targetSeq: number): number {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const m = this.entries[mid];
      if (m.delayUntilMs < targetDelay || (m.delayUntilMs === targetDelay && m.seq < targetSeq)) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}
