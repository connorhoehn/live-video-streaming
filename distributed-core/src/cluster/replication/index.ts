/**
 * Phase C3 — Cross-DC replication. Barrel exports.
 *
 * See `docs/specs/library-expansion/phases/C3-cross-dc-replication.md`.
 */

export { CrossDCReplicator } from './CrossDCReplicator';
export type {
  CrossDCReplicatorOptions,
  CrossDCLagSample,
} from './CrossDCReplicator';

export { InMemoryCrossDCCursorStore } from './CrossDCCursorStore';
export type { CrossDCCursorStore } from './CrossDCCursorStore';

export type {
  ClusterId,
  Cursor,
  Mutation,
  MutationWithCursor,
  ChangeFeed,
  PartitionId,
} from './types';
