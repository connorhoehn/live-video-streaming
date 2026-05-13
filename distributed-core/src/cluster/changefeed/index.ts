/**
 * Phase B3 + C2 — change-feed and secondary-index hook.
 *
 * Per-partition append-only mutation log that consumers tail with a cursor,
 * plus a small `SecondaryIndexHook` interface that consumers implement to
 * receive sync notifications on partition writes.
 *
 * Library ships:
 *   - `ChangeFeed<K,V>` interface
 *   - `InMemoryChangeFeed<K,V>` — bounded ring-buffer reference impl
 *     (LOSSY: oldest mutations are dropped when full)
 *   - `SecondaryIndexHook<K,V>` interface (no implementation)
 *
 * Library does NOT ship:
 *   - durable / WAL-backed change feeds (consumer add-on)
 *   - secondary index types (lookup tables, inverted indexes — app-layer)
 *   - any integration with Raft apply loops (consumer wires it)
 *
 * See `src/cluster/changefeed/ChangeFeed.ts` for the full module
 * doc-comment.
 */

export {
  CursorEvictedError,
} from './ChangeFeed';
export type {
  ChangeFeed,
  Cursor,
  ClusterId,
  Mutation,
  MutationWithCursor,
  PartitionId,
} from './ChangeFeed';

export { InMemoryChangeFeed } from './InMemoryChangeFeed';
export type { InMemoryChangeFeedOptions } from './InMemoryChangeFeed';

export { DurableChangeFeed } from './DurableChangeFeed';
export type { DurableChangeFeedOptions } from './types';

export type { SecondaryIndexHook } from './SecondaryIndexHook';
