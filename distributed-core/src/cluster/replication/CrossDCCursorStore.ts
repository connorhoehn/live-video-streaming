/**
 * Phase C3 — Cross-DC cursor store.
 *
 * A `CrossDCCursorStore` persists the per-(partition, remoteCluster) cursor
 * a `CrossDCReplicator` has acknowledged on the remote side. It survives
 * process restart so that on resume the replicator picks up exactly where
 * it left off, replaying nothing already applied.
 *
 * Per the foundation rule "Integration pattern — REQUIRED": the library
 * ships only an in-memory reference implementation. Consumers with
 * durability requirements implement the interface against their own
 * persistence (Redis, DynamoDB, the WAL, etc.).
 */

import type { ClusterId, Cursor, PartitionId } from './types';

export interface CrossDCCursorStore {
  /**
   * Load the cursor previously saved for `(partitionId, remoteCluster)`.
   * Returns `null` if no cursor has been saved (first run, or store was
   * reset). A `null` result instructs the replicator to subscribe from
   * the beginning of the source feed.
   */
  load(partitionId: PartitionId, remoteCluster: ClusterId): Promise<Cursor | null>;

  /**
   * Save a cursor for `(partitionId, remoteCluster)`. Called after each
   * successful remote apply so that crash recovery resumes from the last
   * acknowledged mutation.
   */
  save(partitionId: PartitionId, remoteCluster: ClusterId, cursor: Cursor): Promise<void>;
}

/**
 * Reference in-memory `CrossDCCursorStore`. Tests and stateless deployments;
 * loses position on restart. Any production deployment MUST plug in its own
 * implementation per the integration-pattern rule.
 */
export class InMemoryCrossDCCursorStore implements CrossDCCursorStore {
  private readonly cursors = new Map<string, Cursor>();

  async load(partitionId: PartitionId, remoteCluster: ClusterId): Promise<Cursor | null> {
    return this.cursors.get(this.key(partitionId, remoteCluster)) ?? null;
  }

  async save(partitionId: PartitionId, remoteCluster: ClusterId, cursor: Cursor): Promise<void> {
    this.cursors.set(this.key(partitionId, remoteCluster), cursor);
  }

  private key(partitionId: PartitionId, remoteCluster: ClusterId): string {
    // `|` is forbidden in neither operand by contract, but the library
    // doesn't constrain partition/cluster id formats. We pick a separator
    // and document it so consumers don't accidentally collide. The choice
    // doesn't leak across processes — this is in-memory only.
    return `${partitionId}|${remoteCluster}`;
  }
}
