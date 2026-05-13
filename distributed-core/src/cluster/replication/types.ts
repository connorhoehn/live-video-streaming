/**
 * Phase C3 — Cross-DC replication types.
 *
 * `PartitionId` is owned by A1 (`src/cluster/partition`). `ChangeFeed`,
 * `Mutation`, `Cursor`, `MutationWithCursor` are owned by B3
 * (`src/cluster/changefeed`). C3 owns `ClusterId`.
 *
 * B3's `Mutation<K,V>` carries the optional `originClusterId?: ClusterId`
 * field that powers C3's loop prevention.
 */

export type { PartitionId } from '../partition';
export type {
  ChangeFeed,
  Cursor,
  Mutation,
  MutationWithCursor,
} from '../changefeed';

/**
 * Stable identifier for a cluster. The library treats this as opaque; the
 * deployment owns the namespace (e.g. `"us-east-1"`, `"us-west-2"`).
 */
export type ClusterId = string;
