/**
 * SSTable writer and reader.
 *
 * SSTableWriter: builds an SSTable file from sorted entries and writes it
 * atomically via `atomicWriteFile`.
 *
 * SSTableReader: opens a file, reads the footer, and provides point-lookup
 * (`get`) and range-scan (`scan`) using the index to locate relevant data
 * blocks. The bloom filter is consulted on every `get()` before touching
 * data blocks.
 */

import * as fs from 'fs/promises';

import { atomicWriteFile } from '../../atomicWrite';
import { BloomFilter } from './BloomFilter';
import {
  type DataBlockEntry,
  type IndexEntry,
  type SSTableFooter,
  FOOTER_SIZE,
  TOMBSTONE_VALUE_LENGTH,
  decodeBloomBlock,
  decodeDataBlock,
  decodeFooter,
  decodeIndexBlock,
  encodeBloomBlock,
  encodeDataBlock,
  encodeFooter,
  encodeIndexBlock,
} from './SSTableFormat';
import { TOMBSTONE } from './types';
import type { TOMBSTONE as TombstoneType } from './types';

// ---------------------------------------------------------------------------
// SSTableWriter
// ---------------------------------------------------------------------------

export interface SSTableWriterOptions {
  /** Target block size in bytes. Default 4096. */
  blockSizeBytes?: number;
  /** Bits per key for bloom filter. Default 10. */
  bloomFilterBitsPerKey?: number;
}

export interface SSTableWriteResult {
  /** Path to the written SSTable file. */
  path: string;
  /** Total file size in bytes. */
  sizeBytes: number;
  /** First key in the SSTable (serialized). */
  firstKey: Buffer;
  /** Last key in the SSTable (serialized). */
  lastKey: Buffer;
  /** Number of entries written (including tombstones). */
  entryCount: number;
  /** Number of tombstones written. */
  tombstoneCount: number;
}

/**
 * Write a sorted sequence of entries to an SSTable file atomically.
 */
export async function writeSSTable(
  filePath: string,
  entries: Iterable<DataBlockEntry>,
  opts: SSTableWriterOptions = {},
): Promise<SSTableWriteResult> {
  const blockSizeBytes = opts.blockSizeBytes ?? 4096;
  const bitsPerKey = opts.bloomFilterBitsPerKey ?? 10;

  // Collect all entries (they must be sorted by key already)
  const allEntries: DataBlockEntry[] = [...entries];
  if (allEntries.length === 0) {
    throw new Error('Cannot write an empty SSTable');
  }

  // Build bloom filter
  const bloom = BloomFilter.create(allEntries.length, bitsPerKey);
  for (const entry of allEntries) {
    bloom.add(entry.key);
  }

  // Partition entries into data blocks
  const blocks: DataBlockEntry[][] = [];
  let currentBlock: DataBlockEntry[] = [];
  let currentBlockSize = 4; // entry count header

  for (const entry of allEntries) {
    const entrySize = 4 + entry.key.length + 4 +
      (entry.value === TOMBSTONE ? 0 : entry.value.length);

    if (currentBlock.length > 0 && currentBlockSize + entrySize > blockSizeBytes) {
      blocks.push(currentBlock);
      currentBlock = [];
      currentBlockSize = 4;
    }
    currentBlock.push(entry);
    currentBlockSize += entrySize;
  }
  if (currentBlock.length > 0) {
    blocks.push(currentBlock);
  }

  // Encode everything
  const encodedBlocks: Buffer[] = [];
  const indexEntries: IndexEntry[] = [];
  let offset = 0;

  for (const block of blocks) {
    const encoded = encodeDataBlock(block);
    encodedBlocks.push(encoded);
    const lastEntry = block[block.length - 1]!;
    indexEntries.push({
      lastKey: lastEntry.key,
      blockOffset: offset,
      blockSize: encoded.length,
    });
    offset += encoded.length;
  }

  const indexBlockOffset = offset;
  const indexBlock = encodeIndexBlock(indexEntries);
  offset += indexBlock.length;

  const bloomFilterBlockOffset = offset;
  const bloomBlock = encodeBloomBlock(bloom.serialize());
  offset += bloomBlock.length;

  const footer = encodeFooter({ indexBlockOffset, bloomFilterBlockOffset });
  offset += footer.length;

  // Write atomically
  await atomicWriteFile(filePath, async (tmpPath) => {
    const parts = [...encodedBlocks, indexBlock, bloomBlock, footer];
    const fullBuffer = Buffer.concat(parts);
    await fs.writeFile(tmpPath, fullBuffer);
  });

  let tombstoneCount = 0;
  for (const entry of allEntries) {
    if (entry.value === TOMBSTONE) tombstoneCount++;
  }

  return {
    path: filePath,
    sizeBytes: offset,
    firstKey: allEntries[0]!.key,
    lastKey: allEntries[allEntries.length - 1]!.key,
    entryCount: allEntries.length,
    tombstoneCount,
  };
}

// ---------------------------------------------------------------------------
// SSTableReader
// ---------------------------------------------------------------------------

export interface SSTableLookupResult {
  value: Buffer | TombstoneType;
}

export class SSTableReader {
  readonly filePath: string;
  private footer: SSTableFooter | null = null;
  private indexEntries: IndexEntry[] | null = null;
  private bloom: BloomFilter | null = null;
  private fileSize = 0;

  /** Track data block reads for observability/testing. */
  dataBlockReads = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** Open the SSTable and read footer + index + bloom filter into memory. */
  async open(): Promise<void> {
    const stat = await fs.stat(this.filePath);
    this.fileSize = stat.size;

    // Read footer
    const fh = await fs.open(this.filePath, 'r');
    try {
      const footerBuf = Buffer.alloc(FOOTER_SIZE);
      await fh.read(footerBuf, 0, FOOTER_SIZE, this.fileSize - FOOTER_SIZE);
      this.footer = decodeFooter(footerBuf);

      // Read index block
      const indexSize = this.footer.bloomFilterBlockOffset - this.footer.indexBlockOffset;
      const indexBuf = Buffer.alloc(indexSize);
      await fh.read(indexBuf, 0, indexSize, this.footer.indexBlockOffset);
      this.indexEntries = decodeIndexBlock(indexBuf);

      // Read bloom filter block
      const bloomSize = this.fileSize - FOOTER_SIZE - this.footer.bloomFilterBlockOffset;
      const bloomBuf = Buffer.alloc(bloomSize);
      await fh.read(bloomBuf, 0, bloomSize, this.footer.bloomFilterBlockOffset);
      const bloomData = decodeBloomBlock(bloomBuf);
      this.bloom = BloomFilter.deserialize(bloomData);
    } finally {
      await fh.close();
    }
  }

  /**
   * Point lookup. Returns the value (or TOMBSTONE) if found, or undefined.
   * Consults bloom filter first to avoid unnecessary I/O.
   */
  async get(key: Buffer, compareKeys: (a: Buffer, b: Buffer) => number): Promise<SSTableLookupResult | undefined> {
    if (!this.bloom || !this.indexEntries || !this.footer) {
      throw new Error('SSTableReader not opened');
    }

    // Bloom filter check
    if (!this.bloom.mayContain(key)) {
      return undefined;
    }

    // Binary search the index to find the right data block
    const blockIdx = this.findBlockForKey(key, compareKeys);
    if (blockIdx < 0) return undefined;

    // Read and decode the data block
    const indexEntry = this.indexEntries[blockIdx]!;
    const entries = await this.readDataBlock(indexEntry);

    // Binary search within the block
    let lo = 0;
    let hi = entries.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = compareKeys(entries[mid]!.key, key);
      if (cmp === 0) {
        return { value: entries[mid]!.value };
      } else if (cmp < 0) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    return undefined;
  }

  /**
   * Range scan yielding entries in sorted order within [loKey, hiKey].
   * `loKey` null = unbounded below; `hiKey` null = unbounded above.
   */
  async *scan(
    loKey: Buffer | null,
    hiKey: Buffer | null,
    loInclusive: boolean,
    hiInclusive: boolean,
    compareKeys: (a: Buffer, b: Buffer) => number,
  ): AsyncIterableIterator<DataBlockEntry> {
    if (!this.indexEntries || !this.footer) {
      throw new Error('SSTableReader not opened');
    }

    // Find start block
    let startBlock = 0;
    if (loKey !== null) {
      startBlock = this.findFirstBlockForScan(loKey, compareKeys);
      if (startBlock < 0) return;
    }

    // Find end block
    let endBlock = this.indexEntries.length - 1;
    if (hiKey !== null) {
      endBlock = this.findLastBlockForScan(hiKey, compareKeys);
      if (endBlock < 0) return;
    }

    for (let bi = startBlock; bi <= endBlock; bi++) {
      const entries = await this.readDataBlock(this.indexEntries[bi]!);
      for (const entry of entries) {
        // Check lo bound
        if (loKey !== null) {
          const cmp = compareKeys(entry.key, loKey);
          if (loInclusive ? cmp < 0 : cmp <= 0) continue;
        }
        // Check hi bound
        if (hiKey !== null) {
          const cmp = compareKeys(entry.key, hiKey);
          if (hiInclusive ? cmp > 0 : cmp >= 0) return;
        }
        yield entry;
      }
    }
  }

  /** Close the reader (release cached metadata). */
  close(): void {
    this.footer = null;
    this.indexEntries = null;
    this.bloom = null;
  }

  /** Get the first key from the index (for key range). */
  getFirstKey(): Buffer | null {
    // First key is in the first data block; we approximate with the first index entry
    // For accurate first key, would need to read first block. Use index info.
    return null; // Callers should use SSTableWriteResult.firstKey instead
  }

  /** Get the last key from the index. */
  getLastKey(): Buffer | null {
    if (!this.indexEntries || this.indexEntries.length === 0) return null;
    return this.indexEntries[this.indexEntries.length - 1]!.lastKey;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Binary search index for the block that COULD contain `key`.
   * The index stores the LAST key of each block, so we find the first block
   * whose lastKey >= key.
   */
  private findBlockForKey(key: Buffer, compareKeys: (a: Buffer, b: Buffer) => number): number {
    const entries = this.indexEntries!;
    let lo = 0;
    let hi = entries.length - 1;
    let result = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = compareKeys(entries[mid]!.lastKey, key);
      if (cmp >= 0) {
        result = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }

    return result;
  }

  /** Find the first block that may contain keys >= loKey. */
  private findFirstBlockForScan(loKey: Buffer, compareKeys: (a: Buffer, b: Buffer) => number): number {
    return this.findBlockForKey(loKey, compareKeys);
  }

  /** Find the last block that may contain keys <= hiKey. */
  private findLastBlockForScan(hiKey: Buffer, compareKeys: (a: Buffer, b: Buffer) => number): number {
    const entries = this.indexEntries!;
    // We need the last block whose first key could be <= hiKey.
    // Since we only store lastKey per block, any block whose predecessor's lastKey < hiKey
    // could contain the key. Simplification: scan from block 0 up to the block whose
    // lastKey >= hiKey.
    let lo = 0;
    let hi = entries.length - 1;
    let result = entries.length - 1;

    // Find the first block whose lastKey >= hiKey
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = compareKeys(entries[mid]!.lastKey, hiKey);
      if (cmp >= 0) {
        result = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }

    return result;
  }

  private async readDataBlock(indexEntry: IndexEntry): Promise<DataBlockEntry[]> {
    this.dataBlockReads++;
    const fh = await fs.open(this.filePath, 'r');
    try {
      const buf = Buffer.alloc(indexEntry.blockSize);
      await fh.read(buf, 0, indexEntry.blockSize, indexEntry.blockOffset);
      return decodeDataBlock(buf);
    } finally {
      await fh.close();
    }
  }
}
