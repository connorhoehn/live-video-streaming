/**
 * DiskKVStore — LSM-tree-backed PaginatedKVStore<K,V>. Barrel exports.
 */

export { DiskKVStore } from './DiskKVStore';
export type { DiskKVStoreOptions } from './types';
export { TOMBSTONE } from './types';
export type { TOMBSTONE as TombstoneType } from './types';

export { BloomFilter } from './BloomFilter';
export { Memtable } from './Memtable';
export { MergeIterator } from './MergeIterator';
export { SSTableReader, writeSSTable } from './SSTable';
export type { SSTableWriterOptions, SSTableWriteResult, SSTableLookupResult } from './SSTable';
export { DiskKVWAL } from './DiskKVWAL';
export { LSMTree } from './LSMTree';
export type { SSTableMeta, LSMTreeOptions } from './LSMTree';

export {
  encodeDataBlock,
  decodeDataBlock,
  encodeIndexBlock,
  decodeIndexBlock,
  encodeFooter,
  decodeFooter,
  encodeBloomBlock,
  decodeBloomBlock,
  computeCrc32,
  SSTABLE_MAGIC,
  FOOTER_SIZE,
  TOMBSTONE_VALUE_LENGTH,
} from './SSTableFormat';
export type { DataBlockEntry, IndexEntry, SSTableFooter } from './SSTableFormat';
