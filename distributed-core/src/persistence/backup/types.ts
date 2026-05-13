/**
 * Backup module types (Handoff 4 — managed-nosql-store Phase 2).
 *
 * Core type definitions for the continuous backup infrastructure:
 * segment metadata, shipper options, restorer options.
 */

import type { PartitionId } from '../../cluster/partition';
import type { Cursor } from '../../cluster/changefeed/ChangeFeed';

/**
 * Metadata for a single backup segment. Stored as a sidecar JSON file
 * alongside the segment data on the `BackupSink` backend.
 */
export interface SegmentMeta {
  readonly id: string;
  readonly partitionId: PartitionId;
  readonly startCursor: Cursor;
  readonly endCursor: Cursor;
  readonly sizeBytes: number;
  readonly createdAt: number;
  readonly mutationCount: number;
}

/**
 * Options for {@link BackupShipper}.
 */
export interface BackupShipperOptions {
  /** Max bytes per segment before shipping. Default 64MB. */
  segmentSizeBytes?: number;
  /** Max time before flushing a partial segment. Default 60_000 (1 min). */
  flushIntervalMs?: number;
}

/**
 * Options for {@link BackupRestorer}.
 */
export interface BackupRestorerOptions {
  /** Max mutations to buffer before flushing to KVStore. Default 10_000. */
  batchSize?: number;
}
