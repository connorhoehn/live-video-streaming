/**
 * Per-target queue store interface (Phase F4-retrofit / v0.9.0-rc).
 *
 * `QueueStore` is the persistence boundary for `HintedHandoffQueue`. The
 * library ships two reference implementations:
 *
 *   - `InMemoryQueueStore`     — ephemeral; tests and consumers that don't
 *                                need durability across restarts.
 *   - `HintedHandoffTargetLog` — filesystem-backed; opt-in for durable
 *                                single-process consumers.
 *
 * Consumers with their own infrastructure (e.g. websocket-gateway has Redis
 * + DynamoDB via `SnapshotManager`) implement this interface directly to
 * avoid the parallel-infra trap. Per the foundation rationale's
 * "Integration pattern — REQUIRED" guidance: foundation phases must expose
 * persistence as interfaces with in-memory reference impls; filesystem
 * defaults invite "just for now" production wiring and are forbidden as
 * defaults.
 *
 * Implementations MUST preserve FIFO order for hints appended to the same
 * target and MUST be safe to call without external serialization (the
 * filesystem reference impl serializes via the queue's writeChain; an
 * in-memory impl is naturally serialized by the JS event loop).
 */

import type { Hint } from './HintedHandoffStore';

export interface QueueStore {
  /**
   * Append a hint. Resolves once the hint is durable (or immediately for
   * ephemeral implementations).
   */
  append(hint: Hint): Promise<void>;

  /** Total queued count. Implementations may include or exclude expired hints. */
  size(): Promise<number>;

  /**
   * Iterate all currently-stored hints in FIFO order. Callers ack via
   * `ack(hint.id)` (delivered) or `nack(hint.id)` (retry).
   *
   * The iterator should reflect a snapshot of the store at iteration time —
   * concurrent appends during iteration may or may not appear, but FIFO
   * order MUST be preserved for hints visible to a single iteration.
   */
  drain(): AsyncIterable<Hint>;

  /** Mark a hint as delivered. Removes it from durable storage. */
  ack(hintId: string): Promise<void>;

  /**
   * Mark a hint for retry. Leaves it in storage so the next `drain()` re-
   * yields it. The default implementation is a no-op (hint is already in
   * the store); implementations may use this to clear in-flight bookkeeping.
   */
  nack(hintId: string): Promise<void>;

  /**
   * Optional lifecycle hook. Filesystem-backed impls open files / recover
   * state here. In-memory impls may omit this.
   */
  start?(): Promise<void>;

  /**
   * Optional lifecycle hook. Filesystem-backed impls close file handles
   * here. In-memory impls may omit this.
   */
  stop?(): Promise<void>;
}

/**
 * Factory that produces a `QueueStore` for a given target node id. Passed
 * to `HintedHandoffQueue` via its `queueStoreFactory` option.
 */
export type QueueStoreFactory = (targetNodeId: string) => QueueStore;
