/**
 * Idempotent producer (T2 / library-expansion-3).
 *
 * Wraps a downstream sink (queue, stream, broker — anything with an
 * `enqueue(env)` shape) with SQS-FIFO-style dedup semantics: producers
 * retrying after transient failures emit the same `dedupKey` and the
 * window-scoped store drops the duplicates.
 *
 * Behavior:
 *   - `env.dedupKey === undefined` → always pass through (no dedup
 *     possible). Returns `{ accepted: true }`.
 *   - `env.dedupKey` is in window → drop, return existing originalId.
 *     Returns `{ accepted: false, existingId }`. Library does NOT throw
 *     — drop-and-return-id matches SQS semantics.
 *   - `env.dedupKey` is absent or expired → atomically reserve, then
 *     enqueue. If enqueue throws, roll back the reservation so future
 *     retries with the same dedupKey can succeed. Returns
 *     `{ accepted: true }` on enqueue success; rethrows on enqueue failure.
 *
 * Window default: 5 minutes (matches SQS FIFO `MessageDeduplicationId`).
 * Override via `windowMs` per-producer.
 *
 * Dedup scope: not the library's call. The scope is whatever the
 * consumer's `DedupStore` covers — per-queue (one store per queue),
 * per-group (one store per groupId, requires consumer to wire up), or
 * cluster-wide (consumer wires a Raft-backed DedupStore impl). The
 * reference `InMemoryDedupStore` is per-process.
 *
 * Concurrency: races between two `send()` calls with the same dedupKey
 * are resolved by `DedupStore.putIfAbsent`'s atomic check-then-set. The
 * later caller reads the reservation and short-circuits. The
 * `enqueue→rollback` window is the only time a phantom reservation can
 * exist; on rollback the entry is invalidated immediately, so the next
 * `send()` for the same key takes the reserve path normally.
 */

import type { Envelope } from '../envelope/Envelope';
import type { DedupStore } from './DedupStore';

/** Successful send: message accepted for delivery. */
export interface SendAccepted {
  accepted: true;
  /** The id of the message that was just enqueued (== `env.id`). */
  id: string;
}

/** Dedup-hit: message dropped, returns the existing original id. */
export interface SendDeduped {
  accepted: false;
  /** The id of the original message that already passed through the producer. */
  existingId: string;
}

/** Result of `IdempotentProducer.send`. */
export type SendResult = SendAccepted | SendDeduped;

/** Sink the producer writes through on accept. */
export interface ProducerSink<T> {
  enqueue(env: Envelope<T>): Promise<void>;
}

/** Idempotent producer contract. */
export interface IdempotentProducer<T> {
  send(env: Envelope<T>): Promise<SendResult>;
}

/** Options for `InMemoryIdempotentProducer`. */
export interface InMemoryIdempotentProducerOptions<T> {
  /** Sink the producer writes through. */
  sink: ProducerSink<T>;
  /** Dedup-window store. Typically `InMemoryDedupStore` (this module). */
  dedupStore: DedupStore;
  /**
   * Dedup-window length in ms. Defaults to 5 * 60 * 1000 (5 min) to
   * match SQS FIFO `MessageDeduplicationId` retention.
   */
  windowMs?: number;
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

const DEFAULT_WINDOW_MS = 5 * 60 * 1_000;

/** Reference idempotent producer over `DedupStore` + `ProducerSink<T>`. */
export class InMemoryIdempotentProducer<T> implements IdempotentProducer<T> {
  private readonly sink: ProducerSink<T>;
  private readonly dedupStore: DedupStore;
  private readonly windowMs: number;
  private readonly nowFn: () => number;

  constructor(opts: InMemoryIdempotentProducerOptions<T>) {
    if (opts.windowMs !== undefined && opts.windowMs <= 0) {
      throw new Error('windowMs must be > 0');
    }
    this.sink = opts.sink;
    this.dedupStore = opts.dedupStore;
    this.windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
    this.nowFn = opts.now ?? Date.now;
  }

  async send(env: Envelope<T>): Promise<SendResult> {
    if (env.dedupKey === undefined) {
      await this.sink.enqueue(env);
      return { accepted: true, id: env.id };
    }

    const nowMs = this.nowFn();
    const reservation = this.dedupStore.putIfAbsent(
      env.dedupKey,
      env.id,
      this.windowMs,
      nowMs,
    );
    if (!reservation.reserved) {
      return { accepted: false, existingId: reservation.existingId };
    }

    try {
      await this.sink.enqueue(env);
    } catch (err: unknown) {
      // Roll back reservation so future retries with same dedupKey
      // aren't permanently dropped.
      this.dedupStore.invalidate(env.dedupKey);
      throw err;
    }

    return { accepted: true, id: env.id };
  }
}
