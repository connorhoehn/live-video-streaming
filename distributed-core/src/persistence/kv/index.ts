/**
 * Barrel exports for the per-partition KV storage primitive (Phase A2).
 *
 * The library ships the interface plus an in-memory reference impl. No
 * filesystem default — consumers bring their own backends.
 */

export type {
  KVEntry,
  KVSnapshot,
  KVStore,
  KVStoreFactory,
  PagedScanOptions,
  PagedScanResult,
  PaginatedKVStore,
  PartitionId,
  ScanCursor,
  ScanOptions,
} from './KVStore';
export { MemoryKVStore } from './MemoryKVStore';
export type { MemoryKVStoreOptions } from './MemoryKVStore';
