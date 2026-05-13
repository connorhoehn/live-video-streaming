/**
 * Backup module — `BackupSink` interface (Handoff 4).
 *
 * Pluggable storage backend for backup segments. The library ships
 * `FileSystemBackupSink` as the reference implementation; consumers
 * implement this interface over S3/GCS/Azure Blob with ~50 lines of glue.
 *
 * Segments are immutable once appended. The interface is append-only from
 * the shipper's perspective; `delete` is for retention/GC policies.
 */

import type { PartitionId } from '../../cluster/partition';
import type { Cursor } from '../../cluster/changefeed/ChangeFeed';
import type { SegmentMeta } from './types';

export interface BackupSink {
  /**
   * Append a segment (data + metadata) to the sink. Implementations MUST
   * be atomic — either both the segment and meta are durably stored, or
   * neither is. The segment id is carried in `meta.id`.
   */
  append(segment: Buffer, meta: SegmentMeta): Promise<void>;

  /**
   * List segments for a partition in creation order (ascending by cursor).
   *
   * @param partitionId - Partition to list.
   * @param opts.after  - Yield only segments whose `startCursor` is strictly
   *                      after this cursor. Used for incremental listing.
   * @param opts.limit  - Max number of segments to yield.
   */
  list(
    partitionId: PartitionId,
    opts?: { after?: Cursor; limit?: number },
  ): AsyncIterable<SegmentMeta>;

  /**
   * Read the raw segment data by segment id.
   */
  read(segmentId: string): Promise<Buffer>;

  /**
   * Delete a segment (both data and metadata). No-op if absent.
   */
  delete(segmentId: string): Promise<void>;

  /**
   * Return the `endCursor` of the most recently appended segment for a
   * partition, or `null` if no segments exist.
   */
  latestCursor(partitionId: PartitionId): Promise<Cursor | null>;
}
