/**
 * DiskKVStore — PaginatedKVStore<K,V> backed by an LSM tree.
 *
 * Production-grade persistent key-value store with:
 *   - Write-ahead log for crash recovery
 *   - Memtable (sorted in-memory buffer) with configurable flush threshold
 *   - SSTable format with data blocks, index, bloom filter, CRC32
 *   - Leveled compaction via CompactionScheduler
 *   - Merge-sort across memtable + all SSTables for range scans
 *   - Cursor-based pagination
 *
 * Implements both `KVStore<K,V>` and `PaginatedKVStore<K,V>`.
 */

import * as fs from 'fs/promises';
import { createHash } from 'crypto';

import type {
  KVEntry,
  KVSnapshot,
  KVStore,
  PagedScanOptions,
  PagedScanResult,
  PaginatedKVStore,
  ScanCursor,
  ScanOptions,
} from '../KVStore';
import { LeveledCompactionPolicy } from '../lsm/LeveledCompactionPolicy';
import { DiskKVWAL, WAL_OP_DELETE, WAL_OP_PUT } from './DiskKVWAL';
import { LSMTree } from './LSMTree';
import { MergeIterator } from './MergeIterator';
import { TOMBSTONE } from './types';
import type { DiskKVStoreOptions, TOMBSTONE as TombstoneType } from './types';

type ScanDirection = 'forward' | 'reverse';

export class DiskKVStore<K, V> implements PaginatedKVStore<K, V> {
  private readonly opts: Required<
    Pick<
      DiskKVStoreOptions<K, V>,
      | 'dataDir'
      | 'compare'
      | 'serializeKey'
      | 'deserializeKey'
      | 'serializeValue'
      | 'deserializeValue'
      | 'memtableFlushThresholdBytes'
      | 'blockSizeBytes'
      | 'bloomFilterBitsPerKey'
      | 'walSyncIntervalMs'
      | 'maxOpenFiles'
    >
  > & { compactionPolicy: DiskKVStoreOptions<K, V>['compactionPolicy']; compactionIntervalMs: number };

  private wal: DiskKVWAL;
  private lsm: LSMTree<K, V>;
  private writeQueue: Promise<void> = Promise.resolve();
  private started = false;

  constructor(options: DiskKVStoreOptions<K, V>) {
    this.opts = {
      dataDir: options.dataDir,
      compare: options.compare,
      serializeKey: options.serializeKey,
      deserializeKey: options.deserializeKey,
      serializeValue: options.serializeValue,
      deserializeValue: options.deserializeValue,
      memtableFlushThresholdBytes: options.memtableFlushThresholdBytes ?? 4 * 1024 * 1024,
      blockSizeBytes: options.blockSizeBytes ?? 4096,
      bloomFilterBitsPerKey: options.bloomFilterBitsPerKey ?? 10,
      compactionPolicy: options.compactionPolicy ?? new LeveledCompactionPolicy(),
      walSyncIntervalMs: options.walSyncIntervalMs ?? 1000,
      maxOpenFiles: options.maxOpenFiles ?? 1000,
      compactionIntervalMs: options.compactionIntervalMs ?? 5000,
    };

    this.wal = new DiskKVWAL(this.opts.dataDir, this.opts.walSyncIntervalMs);
    this.lsm = new LSMTree<K, V>({
      dataDir: this.opts.dataDir,
      compare: this.opts.compare,
      serializeKey: this.opts.serializeKey,
      deserializeKey: this.opts.deserializeKey,
      serializeValue: this.opts.serializeValue,
      deserializeValue: this.opts.deserializeValue,
      memtableFlushThresholdBytes: this.opts.memtableFlushThresholdBytes,
      blockSizeBytes: this.opts.blockSizeBytes,
      bloomFilterBitsPerKey: this.opts.bloomFilterBitsPerKey,
      compactionPolicy: this.opts.compactionPolicy ?? new LeveledCompactionPolicy(),
      compactionIntervalMs: this.opts.compactionIntervalMs,
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;
    await fs.mkdir(this.opts.dataDir, { recursive: true });

    // Start LSM tree (loads manifest, opens SSTable readers)
    await this.lsm.start();

    // Replay WAL to rebuild memtable
    const entries = await this.wal.replay();
    for (const entry of entries) {
      if (entry.op === WAL_OP_PUT) {
        const key = this.opts.deserializeKey(entry.key);
        const value = this.opts.deserializeValue(entry.value);
        this.lsm.replayPut(key, value);
      } else if (entry.op === WAL_OP_DELETE) {
        const key = this.opts.deserializeKey(entry.key);
        this.lsm.replayDelete(key);
      }
    }

    // Open WAL for new writes
    await this.wal.open();
    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    // Wait for pending writes
    await this.writeQueue;

    // Flush memtable + stop compaction
    await this.lsm.stop();

    // Close WAL
    await this.wal.close();

    // Rotate WAL (memtable has been flushed, WAL can be cleared)
    // Actually just close is fine — next start() will replay what remains
  }

  // ---------------------------------------------------------------------------
  // KVStore interface
  // ---------------------------------------------------------------------------

  async get(key: K): Promise<V | undefined> {
    const result = await this.lsm.get(key);
    if (result === undefined || result === TOMBSTONE) {
      return undefined;
    }
    return result;
  }

  async put(key: K, value: V): Promise<void> {
    await this.serializedWrite(async () => {
      // WAL first for durability
      const keyBuf = this.opts.serializeKey(key);
      const valBuf = this.opts.serializeValue(value);
      await this.wal.appendPut(keyBuf, valBuf);

      // Then memtable
      const needsFlush = this.lsm.putToMemtable(key, value);
      if (needsFlush) {
        await this.lsm.flushMemtable();
        await this.wal.rotate();
      }
    });
  }

  async delete(key: K): Promise<void> {
    await this.serializedWrite(async () => {
      const keyBuf = this.opts.serializeKey(key);
      await this.wal.appendDelete(keyBuf);

      const needsFlush = this.lsm.deleteFromMemtable(key);
      if (needsFlush) {
        await this.lsm.flushMemtable();
        await this.wal.rotate();
      }
    });
  }

  scan(opts: ScanOptions<K>): AsyncIterable<KVEntry<K, V>> {
    return this.makeScanIterable(opts, false);
  }

  scanReverse(opts: ScanOptions<K>): AsyncIterable<KVEntry<K, V>> {
    return this.makeScanIterable(opts, true);
  }

  async size(): Promise<number> {
    // Count by doing a full scan (accurate but potentially slow for large stores)
    // For a more efficient approach, we track an approximate count.
    // However the contract says "May be O(n)" so let's do it accurately.
    let count = 0;
    for await (const _ of this.scan({})) {
      count++;
    }
    return count;
  }

  async snapshot(): Promise<KVSnapshot<K, V>> {
    const entries: KVEntry<K, V>[] = [];
    for await (const entry of this.scan({})) {
      entries.push(entry);
    }
    const checksum = this.computeChecksum(entries);
    return { entries, checksum };
  }

  async restore(snap: KVSnapshot<K, V>): Promise<void> {
    // Clear everything
    await this.lsm.clear();
    await this.wal.rotate();

    // Bulk insert from snapshot
    for (const entry of snap.entries) {
      const keyBuf = this.opts.serializeKey(entry.key);
      const valBuf = this.opts.serializeValue(entry.value);
      await this.wal.appendPut(keyBuf, valBuf);
      this.lsm.putToMemtable(entry.key, entry.value);
    }

    // Flush to SSTable
    await this.lsm.flushMemtable();
    await this.wal.rotate();
  }

  // ---------------------------------------------------------------------------
  // PaginatedKVStore interface
  // ---------------------------------------------------------------------------

  async scanPaged(opts: PagedScanOptions<K>): Promise<PagedScanResult<K, V>> {
    return this.scanPagedImpl(opts, false);
  }

  async scanPagedReverse(opts: PagedScanOptions<K>): Promise<PagedScanResult<K, V>> {
    return this.scanPagedImpl(opts, true);
  }

  // ---------------------------------------------------------------------------
  // Scan implementation
  // ---------------------------------------------------------------------------

  private makeScanIterable(
    opts: ScanOptions<K>,
    reverse: boolean,
  ): AsyncIterable<KVEntry<K, V>> {
    const self = this;
    return {
      [Symbol.asyncIterator](): AsyncIterableIterator<KVEntry<K, V>> {
        let iter: AsyncIterableIterator<KVEntry<K, V>> | null = null;

        const createIter = async function* (): AsyncIterableIterator<KVEntry<K, V>> {
          const loKey = opts.lo != null ? self.opts.serializeKey(opts.lo) : null;
          const hiKey = opts.hi != null ? self.opts.serializeKey(opts.hi) : null;
          const loInclusive = opts.loInclusive ?? true;
          const hiInclusive = opts.hiInclusive ?? false;

          const sources = self.lsm.createScanSources(loKey, hiKey, loInclusive, hiInclusive);
          const compare = self.opts.compare;

          const mergeIter = new MergeIterator<K>(sources, compare);
          let yielded = 0;
          const limit = opts.limit;

          if (reverse) {
            // For reverse, we need to collect all entries and reverse them
            // (MergeIterator only produces forward-sorted output)
            const all: KVEntry<K, V>[] = [];
            for await (const entry of mergeIter) {
              if (entry.value === TOMBSTONE) continue;
              all.push({
                key: entry.key,
                value: self.opts.deserializeValue(entry.value as Buffer),
              });
            }
            all.reverse();
            for (const entry of all) {
              if (limit !== undefined && yielded >= limit) return;
              yielded++;
              yield entry;
            }
          } else {
            for await (const entry of mergeIter) {
              if (entry.value === TOMBSTONE) continue;
              if (limit !== undefined && yielded >= limit) return;
              yielded++;
              yield {
                key: entry.key,
                value: self.opts.deserializeValue(entry.value as Buffer),
              };
            }
          }
        };

        return {
          [Symbol.asyncIterator]() { return this; },
          async next(): Promise<IteratorResult<KVEntry<K, V>>> {
            if (!iter) iter = createIter();
            return iter.next();
          },
          async return(): Promise<IteratorResult<KVEntry<K, V>>> {
            if (iter && iter.return) await iter.return();
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  private async scanPagedImpl(
    opts: PagedScanOptions<K>,
    reverse: boolean,
  ): Promise<PagedScanResult<K, V>> {
    if (opts.limit === 0) {
      return { entries: [], nextCursor: null };
    }

    // Apply cursor if present
    const effectiveOpts = this.applyCursor(opts, reverse);

    const entries: KVEntry<K, V>[] = [];
    const limit = effectiveOpts.limit;
    const iterable = this.makeScanIterable(effectiveOpts, reverse);

    for await (const entry of iterable) {
      entries.push(entry);
      if (limit !== undefined && entries.length >= limit) break;
    }

    // Determine if there are more entries
    let nextCursor: ScanCursor | null = null;
    if (limit !== undefined && entries.length === limit) {
      // Check if there's at least one more entry
      const lastKey = entries[entries.length - 1]!.key;
      const checkOpts: ScanOptions<K> = { ...effectiveOpts, limit: 1 };
      if (reverse) {
        checkOpts.hi = lastKey;
        checkOpts.hiInclusive = false;
      } else {
        checkOpts.lo = lastKey;
        checkOpts.loInclusive = false;
      }
      const checkIterable = this.makeScanIterable(checkOpts, reverse);
      let hasMore = false;
      for await (const _ of checkIterable) {
        hasMore = true;
        break;
      }
      if (hasMore) {
        nextCursor = this.encodeCursor(lastKey, reverse ? 'reverse' : 'forward');
      }
    }

    return { entries, nextCursor };
  }

  private applyCursor(
    opts: PagedScanOptions<K>,
    reverse: boolean,
  ): ScanOptions<K> {
    if (!opts.cursor) return opts;

    const direction: ScanDirection = reverse ? 'reverse' : 'forward';
    const decoded = this.decodeCursor(opts.cursor, direction);

    if (reverse) {
      // Resume before lastKey: set hi=lastKey, hiInclusive=false
      let hi: K = decoded.lastKey;
      let hiInclusive = false;

      if (opts.hi != null) {
        const cmp = this.opts.compare(opts.hi, decoded.lastKey);
        if (cmp < 0) {
          hi = opts.hi;
          hiInclusive = opts.hiInclusive ?? false;
        }
      }

      return { ...opts, hi, hiInclusive };
    } else {
      // Resume after lastKey: set lo=lastKey, loInclusive=false
      let lo: K = decoded.lastKey;
      let loInclusive = false;

      if (opts.lo != null) {
        const cmp = this.opts.compare(opts.lo, decoded.lastKey);
        if (cmp > 0) {
          lo = opts.lo;
          loInclusive = opts.loInclusive ?? true;
        }
      }

      return { ...opts, lo, loInclusive };
    }
  }

  // ---------------------------------------------------------------------------
  // Cursor codec
  // ---------------------------------------------------------------------------

  private encodeCursor(lastKey: K, direction: ScanDirection): ScanCursor {
    const json = JSON.stringify({ lastKey, direction });
    const opaque = Buffer.from(json, 'utf8').toString('base64');
    return { opaque };
  }

  private decodeCursor(cursor: ScanCursor, expected: ScanDirection): { lastKey: K; direction: ScanDirection } {
    let payload: { lastKey: K; direction: ScanDirection };
    try {
      const json = Buffer.from(cursor.opaque, 'base64').toString('utf8');
      payload = JSON.parse(json) as { lastKey: K; direction: ScanDirection };
    } catch (err: unknown) {
      throw new Error(
        `DiskKVStore: malformed scan cursor (${(err as Error).message})`,
      );
    }
    if (payload.direction !== expected) {
      throw new Error(
        `DiskKVStore: scan cursor direction mismatch — cursor is '${payload.direction}', call expected '${expected}'`,
      );
    }
    return payload;
  }

  // ---------------------------------------------------------------------------
  // Write serialization
  // ---------------------------------------------------------------------------

  private serializedWrite(fn: () => Promise<void>): Promise<void> {
    const prev = this.writeQueue;
    const next = prev.then(fn);
    this.writeQueue = next.catch(() => {}); // Keep queue alive on error
    return next;
  }

  // ---------------------------------------------------------------------------
  // Checksum
  // ---------------------------------------------------------------------------

  private computeChecksum(entries: readonly KVEntry<K, V>[]): string {
    const canonical: unknown[] = entries.map((e) => [e.key, e.value]);
    const json = JSON.stringify(canonical);
    return createHash('sha256').update(json).digest('hex');
  }
}
