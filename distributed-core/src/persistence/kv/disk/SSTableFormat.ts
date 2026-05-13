/**
 * SSTable on-disk format: block encoding/decoding.
 *
 * File layout:
 *   [Data Block 0][Data Block 1]...[Data Block N]
 *   [Index Block]
 *   [Bloom Filter Block]
 *   [Footer: 24 bytes]
 *
 * Data Block format:
 *   [Entry Count: 4 bytes LE]
 *   For each entry:
 *     [Key Length: 4 bytes LE][Key: N bytes][Value Length: 4 bytes LE][Value: M bytes]
 *     (Value Length = 0xFFFFFFFF signals a tombstone)
 *   [CRC32: 4 bytes LE] (over entire block content excluding the CRC itself)
 *
 * Index Block format:
 *   [Entry Count: 4 bytes LE]
 *   For each data block:
 *     [Last Key Length: 4 bytes LE][Last Key: N bytes][Block Offset: 8 bytes LE][Block Size: 4 bytes LE]
 *   [CRC32: 4 bytes LE]
 *
 * Bloom Filter Block:
 *   [Bloom Filter serialized bytes (self-describing)]
 *   [CRC32: 4 bytes LE]
 *
 * Footer (24 bytes):
 *   [Index Block Offset: 8 bytes LE]
 *   [Bloom Filter Block Offset: 8 bytes LE]
 *   [Magic Number: 8 bytes] = 0x4C534D5461626C65 ("LSMTable")
 */

import { crc32 } from 'zlib';

import { TOMBSTONE } from './types';
import type { TOMBSTONE as TombstoneType } from './types';

/** Magic number identifying valid SSTable files. */
export const SSTABLE_MAGIC = Buffer.from('LSMTable\0', 'ascii').subarray(0, 8);

/** Sentinel value length indicating a tombstone entry. */
export const TOMBSTONE_VALUE_LENGTH = 0xFFFFFFFF;

/** Footer is exactly 24 bytes. */
export const FOOTER_SIZE = 24;

export interface DataBlockEntry {
  key: Buffer;
  value: Buffer | TombstoneType;
}

export interface IndexEntry {
  lastKey: Buffer;
  blockOffset: number;
  blockSize: number;
}

// ---------------------------------------------------------------------------
// CRC32 utility
// ---------------------------------------------------------------------------

export function computeCrc32(data: Buffer): number {
  return crc32(data);
}

// ---------------------------------------------------------------------------
// Data Block encoding / decoding
// ---------------------------------------------------------------------------

export function encodeDataBlock(entries: readonly DataBlockEntry[]): Buffer {
  const parts: Buffer[] = [];

  // Entry count header
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(entries.length, 0);
  parts.push(countBuf);

  for (const entry of entries) {
    // Key length + key
    const keyLenBuf = Buffer.alloc(4);
    keyLenBuf.writeUInt32LE(entry.key.length, 0);
    parts.push(keyLenBuf);
    parts.push(entry.key);

    // Value length + value (or tombstone sentinel)
    const valLenBuf = Buffer.alloc(4);
    if (entry.value === TOMBSTONE) {
      valLenBuf.writeUInt32LE(TOMBSTONE_VALUE_LENGTH, 0);
      parts.push(valLenBuf);
    } else {
      valLenBuf.writeUInt32LE(entry.value.length, 0);
      parts.push(valLenBuf);
      parts.push(entry.value);
    }
  }

  const content = Buffer.concat(parts);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32LE(computeCrc32(content) >>> 0, 0);

  return Buffer.concat([content, crcBuf]);
}

export function decodeDataBlock(buf: Buffer): DataBlockEntry[] {
  const entries: DataBlockEntry[] = [];
  const crcStored = buf.readUInt32LE(buf.length - 4);
  const content = buf.subarray(0, buf.length - 4);
  const crcComputed = computeCrc32(content) >>> 0;
  if (crcStored !== crcComputed) {
    throw new Error(
      `Data block CRC mismatch: stored=${crcStored}, computed=${crcComputed}`,
    );
  }

  let offset = 0;
  const count = content.readUInt32LE(offset);
  offset += 4;

  for (let i = 0; i < count; i++) {
    const keyLen = content.readUInt32LE(offset);
    offset += 4;
    const key = Buffer.from(content.subarray(offset, offset + keyLen));
    offset += keyLen;

    const valLen = content.readUInt32LE(offset);
    offset += 4;

    if (valLen === TOMBSTONE_VALUE_LENGTH) {
      entries.push({ key, value: TOMBSTONE });
    } else {
      const value = Buffer.from(content.subarray(offset, offset + valLen));
      offset += valLen;
      entries.push({ key, value });
    }
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Index Block encoding / decoding
// ---------------------------------------------------------------------------

export function encodeIndexBlock(entries: readonly IndexEntry[]): Buffer {
  const parts: Buffer[] = [];

  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(entries.length, 0);
  parts.push(countBuf);

  for (const entry of entries) {
    // Last key length + last key
    const keyLenBuf = Buffer.alloc(4);
    keyLenBuf.writeUInt32LE(entry.lastKey.length, 0);
    parts.push(keyLenBuf);
    parts.push(entry.lastKey);

    // Block offset (8 bytes for large files)
    const offsetBuf = Buffer.alloc(8);
    offsetBuf.writeBigUInt64LE(BigInt(entry.blockOffset), 0);
    parts.push(offsetBuf);

    // Block size
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt32LE(entry.blockSize, 0);
    parts.push(sizeBuf);
  }

  const content = Buffer.concat(parts);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32LE(computeCrc32(content) >>> 0, 0);

  return Buffer.concat([content, crcBuf]);
}

export function decodeIndexBlock(buf: Buffer): IndexEntry[] {
  const crcStored = buf.readUInt32LE(buf.length - 4);
  const content = buf.subarray(0, buf.length - 4);
  const crcComputed = computeCrc32(content) >>> 0;
  if (crcStored !== crcComputed) {
    throw new Error(
      `Index block CRC mismatch: stored=${crcStored}, computed=${crcComputed}`,
    );
  }

  const entries: IndexEntry[] = [];
  let offset = 0;
  const count = content.readUInt32LE(offset);
  offset += 4;

  for (let i = 0; i < count; i++) {
    const keyLen = content.readUInt32LE(offset);
    offset += 4;
    const lastKey = Buffer.from(content.subarray(offset, offset + keyLen));
    offset += keyLen;

    const blockOffset = Number(content.readBigUInt64LE(offset));
    offset += 8;

    const blockSize = content.readUInt32LE(offset);
    offset += 4;

    entries.push({ lastKey, blockOffset, blockSize });
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Footer encoding / decoding
// ---------------------------------------------------------------------------

export interface SSTableFooter {
  indexBlockOffset: number;
  bloomFilterBlockOffset: number;
}

export function encodeFooter(footer: SSTableFooter): Buffer {
  const buf = Buffer.alloc(FOOTER_SIZE);
  buf.writeBigUInt64LE(BigInt(footer.indexBlockOffset), 0);
  buf.writeBigUInt64LE(BigInt(footer.bloomFilterBlockOffset), 8);
  SSTABLE_MAGIC.copy(buf, 16);
  return buf;
}

export function decodeFooter(buf: Buffer): SSTableFooter {
  if (buf.length < FOOTER_SIZE) {
    throw new Error(`Footer too short: ${buf.length} < ${FOOTER_SIZE}`);
  }
  const magic = buf.subarray(16, 24);
  if (!magic.equals(SSTABLE_MAGIC)) {
    throw new Error('Invalid SSTable magic number');
  }
  return {
    indexBlockOffset: Number(buf.readBigUInt64LE(0)),
    bloomFilterBlockOffset: Number(buf.readBigUInt64LE(8)),
  };
}

// ---------------------------------------------------------------------------
// Bloom filter block encoding (wraps serialized bloom + CRC)
// ---------------------------------------------------------------------------

export function encodeBloomBlock(serializedBloom: Buffer): Buffer {
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32LE(computeCrc32(serializedBloom) >>> 0, 0);
  return Buffer.concat([serializedBloom, crcBuf]);
}

export function decodeBloomBlock(buf: Buffer): Buffer {
  const crcStored = buf.readUInt32LE(buf.length - 4);
  const content = buf.subarray(0, buf.length - 4);
  const crcComputed = computeCrc32(content) >>> 0;
  if (crcStored !== crcComputed) {
    throw new Error(
      `Bloom block CRC mismatch: stored=${crcStored}, computed=${crcComputed}`,
    );
  }
  return Buffer.from(content);
}
