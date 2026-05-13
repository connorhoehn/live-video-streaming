/**
 * Configuration types for DiskKVStore — the LSM-tree-backed implementation
 * of PaginatedKVStore<K,V>.
 */

import type { CompactionPolicy } from '../lsm/CompactionPolicy';

/**
 * Sentinel type representing a deleted key (tombstone) in the memtable
 * and SSTable layers. Uses a unique symbol so it cannot collide with any
 * valid V value.
 */
export const TOMBSTONE: unique symbol = Symbol.for('DiskKVStore.TOMBSTONE');
export type TOMBSTONE = typeof TOMBSTONE;

export interface DiskKVStoreOptions<K, V> {
  /** Root directory for all data files (WAL, SSTables, manifest). */
  dataDir: string;

  /** Total ordering on keys. Returns < 0 if a < b, 0 if equal, > 0 if a > b. */
  compare: (a: K, b: K) => number;

  /** Serialize a key to bytes for on-disk format. */
  serializeKey: (key: K) => Buffer;
  /** Deserialize bytes back to a key. */
  deserializeKey: (buf: Buffer) => K;

  /** Serialize a value to bytes for on-disk format. */
  serializeValue: (value: V) => Buffer;
  /** Deserialize bytes back to a value. */
  deserializeValue: (buf: Buffer) => V;

  /**
   * Flush the active memtable when approximate size exceeds this threshold.
   * Default: 4 MB.
   */
  memtableFlushThresholdBytes?: number;

  /**
   * Target block size in the SSTable data layer. Default: 4096 bytes.
   */
  blockSizeBytes?: number;

  /**
   * Bits per key for bloom filters. Higher = lower false-positive rate at
   * more memory cost. Default: 10.
   */
  bloomFilterBitsPerKey?: number;

  /**
   * Compaction policy. Default: LeveledCompactionPolicy with default options.
   */
  compactionPolicy?: CompactionPolicy;

  /**
   * Interval between WAL fsync calls (batched sync). Default: 1000 ms.
   * Set to 0 for sync-per-write (slower but maximally durable).
   */
  walSyncIntervalMs?: number;

  /**
   * Maximum number of open file descriptors for SSTable readers.
   * Default: 1000.
   */
  maxOpenFiles?: number;

  /**
   * Compaction check interval in milliseconds. Default: 5000.
   */
  compactionIntervalMs?: number;
}
