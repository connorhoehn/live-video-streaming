/**
 * Phase B3 — `ChangeFeed<K,V>` and Phase C2 — `SecondaryIndexHook<K,V>`.
 *
 * Per-partition append-only mutation log. Consumers subscribe with a cursor
 * and receive every state change. The cursor is opaque and survives across
 * reconnects (within the limits of the implementation's retention policy —
 * lossy in-memory ring buffers may evict mutations a stale cursor still
 * references).
 *
 * Primary use cases:
 *   - DynamoDB-style streams
 *   - Async secondary-index updates (the C2 hook)
 *   - Materialized views
 *   - External replication (downstream sinks; e.g. C3 cross-DC replicator)
 *
 * Library ships:
 *   - `ChangeFeed<K,V>` interface
 *   - `InMemoryChangeFeed` — bounded ring buffer (LOSSY if a consumer falls
 *     behind; oldest mutations are dropped, evicted-cursor reads throw
 *     `CursorEvictedError`).
 *
 * Library does NOT ship a durable change-feed implementation; consumers with
 * durability requirements wire one over WAL / RaftLog / external storage.
 */

// `PartitionId` is owned by A1 (`src/cluster/partition`). Re-export so B3
// consumers don't need a second import path.
export type { PartitionId } from '../partition';
import type { PartitionId } from '../partition';
import { CoreError } from '../../common/errors';

/**
 * Cluster identifier — opaque string. Owned by Phase C3
 * (`src/cluster/replication/CrossDCReplicator.ts`); redeclared here so the
 * optional `originClusterId` field on `Mutation` does not require C3 to be
 * shipped before B3 compiles.
 */
export type ClusterId = string;

/**
 * Opaque cursor pointing at a position in the change-feed. Implementations
 * encode whatever they need (sequence number, log offset, hybrid clock).
 * Treat as a bytes-blob on the consumer side.
 */
export type Cursor = string;

/**
 * A single mutation applied to a partition's state. Emitted on the apply
 * path of the underlying replication protocol (Raft apply, quorum write,
 * etc.) and surfaced via `ChangeFeed.publish`.
 *
 * `value` is `undefined` for delete mutations.
 * `previousValue` is `undefined` if there was no prior value for the key.
 *
 * `originClusterId` is an optional loop-prevention tag used by Phase C3
 * (cross-DC replication). When a mutation is replicated from a remote
 * cluster, the replicator stamps it with the source cluster id; the local
 * apply path must propagate the tag so the sending replicator can filter
 * out mutations that originated remotely. Local mutations leave this field
 * `undefined`. The field is additive and ignored by all B3-only consumers.
 */
export interface Mutation<K, V> {
  readonly type: 'put' | 'delete';
  readonly key: K;
  readonly value: V | undefined;
  readonly previousValue: V | undefined;
  /** Wall-clock ms epoch at which the mutation was applied. */
  readonly timestamp: number;
  /**
   * Optional origin-cluster tag for cross-DC loop prevention (Phase C3).
   * `undefined` for locally-originated mutations.
   */
  readonly originClusterId?: ClusterId;
}

/**
 * A `Mutation` augmented with the cursor that points AT this mutation.
 * Subscribers use the most-recently-yielded cursor as the resume point on
 * reconnect.
 */
export interface MutationWithCursor<K, V> extends Mutation<K, V> {
  readonly cursor: Cursor;
}

/**
 * Per-partition append-only mutation log. See module doc-comment for use
 * cases and library/consumer split.
 */
export interface ChangeFeed<K, V> {
  /** Partition this feed is bound to. */
  readonly partitionId: PartitionId;

  /**
   * Append a mutation to the feed. Called from inside an apply path (Raft
   * apply, KV write); MUST be synchronous and MUST NOT throw on backpressure
   * — implementations drop oldest entries when full instead of blocking the
   * apply path.
   */
  publish(mutation: Mutation<K, V>): void;

  /**
   * Subscribe from a cursor. Returns an async iterator of mutations.
   *
   *   - `cursor === null`     start from the oldest mutation currently
   *                           retained (lossy impls) or the absolute
   *                           beginning (durable impls).
   *   - cursor still valid    resume from immediately AFTER that cursor's
   *                           mutation; yield each subsequent mutation as
   *                           it arrives.
   *   - cursor evicted        throw `CursorEvictedError` from the iterator
   *                           on first read; consumer must reset.
   *
   * Multiple concurrent subscribers each get their own iterator state.
   * Returning early from the for-await loop releases any per-subscriber
   * resources and MUST NOT block other subscribers or the publisher.
   */
  subscribe(cursor: Cursor | null): AsyncIterable<MutationWithCursor<K, V>>;

  /**
   * Optional lifecycle hooks. The in-memory ref impl treats these as
   * no-ops; durable consumer impls open/close handles here.
   */
  start?(): Promise<void>;
  stop?(): Promise<void>;
}

/**
 * Thrown by a `ChangeFeed.subscribe` iterator when the requested resume
 * cursor refers to a mutation that has already been evicted from a lossy
 * implementation's retention window. Consumers must catch, snapshot the
 * underlying state, and resubscribe with `cursor === null`.
 */
export class CursorEvictedError extends CoreError {
  constructor(public readonly cursor: Cursor) {
    super('cursor-evicted', `change-feed cursor '${cursor}' has been evicted`);
  }
}
