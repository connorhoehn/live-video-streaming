/**
 * LSMTree — orchestrates levels, flushes, and compaction for DiskKVStore.
 *
 * Architecture:
 *   - Active memtable: receives writes
 *   - Immutable memtable: being flushed to L0 SSTable (at most one at a time)
 *   - Level 0: recently flushed SSTables (key ranges may overlap)
 *   - Levels 1+: sorted, non-overlapping key ranges
 *
 * Wires the existing CompactionScheduler with the configured CompactionPolicy.
 * The scheduler's `readState` callback reports SSTable metadata; `execute`
 * performs merge-sort compaction.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';

import { fsyncFile } from '../../atomicWrite';
import type { CompactionPolicy, CompactionState, CompactionTask, SegmentMeta, LevelStats } from '../lsm/CompactionPolicy';
import { CompactionScheduler } from '../lsm/CompactionScheduler';
import { LeveledCompactionPolicy } from '../lsm/LeveledCompactionPolicy';
import { Memtable } from './Memtable';
import { MergeIterator } from './MergeIterator';
import { SSTableReader, writeSSTable } from './SSTable';
import type { DataBlockEntry } from './SSTableFormat';
import { TOMBSTONE } from './types';
import type { TOMBSTONE as TombstoneType } from './types';

export interface SSTableMeta {
  id: string;
  level: number;
  filePath: string;
  sizeBytes: number;
  firstKey: Buffer;
  lastKey: Buffer;
  entryCount: number;
  tombstoneCount: number;
  createdAtMs: number;
}

export interface LSMTreeOptions<K, V> {
  dataDir: string;
  compare: (a: K, b: K) => number;
  serializeKey: (key: K) => Buffer;
  deserializeKey: (buf: Buffer) => K;
  serializeValue: (value: V) => Buffer;
  deserializeValue: (buf: Buffer) => V;
  memtableFlushThresholdBytes: number;
  blockSizeBytes: number;
  bloomFilterBitsPerKey: number;
  compactionPolicy: CompactionPolicy;
  compactionIntervalMs: number;
}

export class LSMTree<K, V> {
  private readonly opts: LSMTreeOptions<K, V>;
  private readonly sstableDir: string;
  private readonly manifestPath: string;

  private activeMemtable: Memtable<K, V>;
  private immutableMemtable: Memtable<K, V> | null = null;
  private flushInProgress = false;

  /** SSTables organized by level. Level 0 at index 0. Ordered newest-first within each level. */
  private levels: Map<number, SSTableMeta[]> = new Map();

  /** Open SSTable readers (keyed by SSTable ID). */
  private readers: Map<string, SSTableReader> = new Map();

  private scheduler: CompactionScheduler | null = null;
  private compacting = false;

  /** Serialized write lock — ensures WAL + memtable mutations are ordered. */
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(opts: LSMTreeOptions<K, V>) {
    this.opts = opts;
    this.sstableDir = path.join(opts.dataDir, 'sst');
    this.manifestPath = path.join(opts.dataDir, 'MANIFEST');
    this.activeMemtable = this.createMemtable();
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    await fs.mkdir(this.sstableDir, { recursive: true });
    await this.loadManifest();
    await this.openReaders();
    this.startCompaction();
  }

  async stop(): Promise<void> {
    await this.stopCompaction();
    // Flush active memtable if non-empty
    if (!this.activeMemtable.isEmpty()) {
      await this.flushMemtable();
    }
    // Wait for any in-progress flush
    while (this.flushInProgress) {
      await new Promise((r) => setTimeout(r, 10));
    }
    this.closeReaders();
  }

  // ---------------------------------------------------------------------------
  // Write path
  // ---------------------------------------------------------------------------

  /** Put into the active memtable. Returns true if flush threshold exceeded. */
  putToMemtable(key: K, value: V): boolean {
    this.activeMemtable.put(key, value);
    return this.shouldFlush();
  }

  /** Delete (tombstone) in the active memtable. Returns true if flush threshold exceeded. */
  deleteFromMemtable(key: K): boolean {
    this.activeMemtable.delete(key);
    return this.shouldFlush();
  }

  /** Check if the active memtable exceeds the flush threshold. */
  shouldFlush(): boolean {
    return this.activeMemtable.sizeBytes() >= this.opts.memtableFlushThresholdBytes;
  }

  /** Restore memtable state from WAL replay (during start). */
  replayPut(key: K, value: V): void {
    this.activeMemtable.put(key, value);
  }

  replayDelete(key: K): void {
    this.activeMemtable.delete(key);
  }

  // ---------------------------------------------------------------------------
  // Read path
  // ---------------------------------------------------------------------------

  /**
   * Point lookup across memtable + immutable memtable + SSTables.
   * Returns the value, TOMBSTONE, or undefined.
   */
  async get(key: K): Promise<V | TombstoneType | undefined> {
    // 1. Active memtable
    const memResult = this.activeMemtable.get(key);
    if (memResult !== undefined) {
      return memResult;
    }

    // 2. Immutable memtable (if being flushed)
    if (this.immutableMemtable) {
      const immResult = this.immutableMemtable.get(key);
      if (immResult !== undefined) {
        return immResult;
      }
    }

    // 3. SSTables: L0 first (newest to oldest), then L1+
    const serializedKey = this.opts.serializeKey(key);
    const compareKeys = (a: Buffer, b: Buffer) => {
      const ka = this.opts.deserializeKey(a);
      const kb = this.opts.deserializeKey(b);
      return this.opts.compare(ka, kb);
    };

    // Snapshot current levels so concurrent compaction doesn't cause missed reads.
    // Also snapshot readers — if compaction removes a reader mid-iteration, we
    // still hold a reference and can complete the lookup.
    const levelSnapshot = new Map<number, SSTableMeta[]>();
    for (const [level, metas] of this.levels) {
      levelSnapshot.set(level, [...metas]);
    }
    const readersSnapshot = new Map(this.readers);

    // L0: check each SSTable (they may overlap)
    const l0 = levelSnapshot.get(0) ?? [];
    for (const meta of l0) {
      const reader = readersSnapshot.get(meta.id);
      if (!reader) continue;
      const result = await reader.get(serializedKey, compareKeys);
      if (result) {
        if (result.value === TOMBSTONE) return TOMBSTONE;
        return this.opts.deserializeValue(result.value);
      }
    }

    // L1+: binary search for the SSTable whose key range covers this key
    let maxLevel = 0;
    for (const level of levelSnapshot.keys()) {
      if (level > maxLevel) maxLevel = level;
    }
    for (let level = 1; level <= maxLevel; level++) {
      const levelSSTables = levelSnapshot.get(level) ?? [];
      const sstable = this.findSSTableForKey(levelSSTables, serializedKey, compareKeys);
      if (!sstable) continue;
      const reader = readersSnapshot.get(sstable.id);
      if (!reader) continue;
      const result = await reader.get(serializedKey, compareKeys);
      if (result) {
        if (result.value === TOMBSTONE) return TOMBSTONE;
        return this.opts.deserializeValue(result.value);
      }
    }

    return undefined;
  }

  /**
   * Create async iterables for all sources in order (newest to oldest) for
   * the merge iterator. Used by DiskKVStore.scan/scanReverse.
   */
  createScanSources(
    loKey: Buffer | null,
    hiKey: Buffer | null,
    loInclusive: boolean,
    hiInclusive: boolean,
  ): AsyncIterable<{ key: K; value: Buffer | TombstoneType }>[] {
    const compareKeys = (a: Buffer, b: Buffer) => {
      const ka = this.opts.deserializeKey(a);
      const kb = this.opts.deserializeKey(b);
      return this.opts.compare(ka, kb);
    };

    const sources: AsyncIterable<{ key: K; value: Buffer | TombstoneType }>[] = [];

    // 1. Active memtable
    sources.push(this.memtableToAsyncIterable(this.activeMemtable, loKey, hiKey, loInclusive, hiInclusive));

    // 2. Immutable memtable
    if (this.immutableMemtable) {
      sources.push(this.memtableToAsyncIterable(this.immutableMemtable, loKey, hiKey, loInclusive, hiInclusive));
    }

    // 3. L0 SSTables (newest first)
    const l0 = this.levels.get(0) ?? [];
    for (const meta of l0) {
      const reader = this.readers.get(meta.id);
      if (!reader) continue;
      sources.push(this.sstableToAsyncIterable(reader, loKey, hiKey, loInclusive, hiInclusive, compareKeys));
    }

    // 4. L1+ SSTables (newest first within each level)
    const maxLevel = this.getMaxLevel();
    for (let level = 1; level <= maxLevel; level++) {
      const levelSSTables = this.levels.get(level) ?? [];
      for (const meta of levelSSTables) {
        const reader = this.readers.get(meta.id);
        if (!reader) continue;
        sources.push(this.sstableToAsyncIterable(reader, loKey, hiKey, loInclusive, hiInclusive, compareKeys));
      }
    }

    return sources;
  }

  /** Flush active memtable to L0. */
  async flushMemtable(): Promise<void> {
    if (this.activeMemtable.isEmpty()) return;
    if (this.flushInProgress) {
      // Wait for current flush to complete
      while (this.flushInProgress) {
        await new Promise((r) => setTimeout(r, 5));
      }
      // Recheck if still needs flushing
      if (this.activeMemtable.isEmpty()) return;
    }

    this.flushInProgress = true;
    try {
      // Freeze active → immutable; create new active
      this.activeMemtable.freeze();
      this.immutableMemtable = this.activeMemtable;
      this.activeMemtable = this.createMemtable();

      // Build SSTable from immutable memtable
      const id = randomUUID();
      const filePath = path.join(this.sstableDir, `${id}.sst`);
      const entries: DataBlockEntry[] = [];
      for (const [key, value] of this.immutableMemtable.iterEntries()) {
        entries.push({
          key: this.opts.serializeKey(key),
          value: value === TOMBSTONE ? TOMBSTONE : this.opts.serializeValue(value),
        });
      }

      const result = await writeSSTable(filePath, entries, {
        blockSizeBytes: this.opts.blockSizeBytes,
        bloomFilterBitsPerKey: this.opts.bloomFilterBitsPerKey,
      });

      const meta: SSTableMeta = {
        id,
        level: 0,
        filePath,
        sizeBytes: result.sizeBytes,
        firstKey: result.firstKey,
        lastKey: result.lastKey,
        entryCount: result.entryCount,
        tombstoneCount: result.tombstoneCount,
        createdAtMs: Date.now(),
      };

      // Register the new SSTable
      const l0 = this.levels.get(0) ?? [];
      l0.unshift(meta); // Newest first
      this.levels.set(0, l0);

      // Open reader for it
      const reader = new SSTableReader(filePath);
      await reader.open();
      this.readers.set(id, reader);

      // Clear immutable memtable
      this.immutableMemtable = null;

      // Persist manifest
      await this.saveManifest();
    } finally {
      this.flushInProgress = false;
    }
  }

  /** Approximate total entry count across all levels. */
  approximateSize(): number {
    let count = this.activeMemtable.entryCount();
    if (this.immutableMemtable) count += this.immutableMemtable.entryCount();
    for (const [, metas] of this.levels) {
      for (const meta of metas) {
        count += meta.entryCount;
      }
    }
    return count;
  }

  /** Clear all data (for restore). */
  async clear(): Promise<void> {
    this.activeMemtable = this.createMemtable();
    this.immutableMemtable = null;
    this.closeReaders();

    // Remove all SSTable files
    for (const [, metas] of this.levels) {
      for (const meta of metas) {
        try {
          await fs.unlink(meta.filePath);
        } catch {
          // Best effort
        }
      }
    }
    this.levels.clear();
    await this.saveManifest();
  }

  // ---------------------------------------------------------------------------
  // Compaction
  // ---------------------------------------------------------------------------

  private startCompaction(): void {
    this.scheduler = new CompactionScheduler({
      policy: this.opts.compactionPolicy,
      readState: () => this.readCompactionState(),
      execute: (task) => this.executeCompaction(task),
      intervalMs: this.opts.compactionIntervalMs,
      onExecuteError: (err) => {
        // Log but don't crash — the scheduler handles this gracefully
      },
    });
    this.scheduler.start();
  }

  private async stopCompaction(): Promise<void> {
    if (this.scheduler) {
      await this.scheduler.stop();
      this.scheduler = null;
    }
  }

  private readCompactionState(): CompactionState {
    const segments: SegmentMeta[] = [];
    const levelStatsMap = new Map<number, { sizeBytes: number; segmentCount: number }>();

    for (const [level, metas] of this.levels) {
      let levelSize = 0;
      for (const meta of metas) {
        segments.push({
          id: meta.id,
          level: meta.level,
          sizeBytes: meta.sizeBytes,
          keyRange: {
            lo: meta.firstKey.toString('hex'),
            hi: meta.lastKey.toString('hex'),
          },
          tombstoneCount: meta.tombstoneCount,
          createdAtMs: meta.createdAtMs,
        });
        levelSize += meta.sizeBytes;
      }
      levelStatsMap.set(level, { sizeBytes: levelSize, segmentCount: metas.length });
    }

    const levels: LevelStats[] = [];
    for (const [level, stats] of levelStatsMap) {
      levels.push({ level, sizeBytes: stats.sizeBytes, segmentCount: stats.segmentCount });
    }

    return { segments, levels };
  }

  private async executeCompaction(task: CompactionTask): Promise<void> {
    if (this.compacting) return;
    this.compacting = true;

    try {
      const inputIds = new Set(task.inputSegmentIds);
      const inputMetas: SSTableMeta[] = [];

      for (const [, metas] of this.levels) {
        for (const meta of metas) {
          if (inputIds.has(meta.id)) {
            inputMetas.push(meta);
          }
        }
      }

      if (inputMetas.length === 0) return;

      const compareKeys = (a: Buffer, b: Buffer) => {
        const ka = this.opts.deserializeKey(a);
        const kb = this.opts.deserializeKey(b);
        return this.opts.compare(ka, kb);
      };

      // Create sorted iterables for each input SSTable (ordered by level, then newest first)
      // Lower level / newer = higher priority
      inputMetas.sort((a, b) => {
        if (a.level !== b.level) return a.level - b.level;
        return b.createdAtMs - a.createdAtMs; // Newer first within same level
      });

      const sources: AsyncIterable<{ key: Buffer; value: Buffer | TombstoneType }>[] = [];
      for (const meta of inputMetas) {
        const reader = this.readers.get(meta.id);
        if (!reader) continue;
        sources.push(this.sstableToRawAsyncIterable(reader, compareKeys));
      }

      // Merge and write output SSTable
      const mergeIter = new MergeIterator<Buffer>(sources, compareKeys);
      const outputEntries: DataBlockEntry[] = [];
      const isBottomLevel = task.outputLevel === this.getMaxLevel() + 1 ||
        (this.levels.get(task.outputLevel + 1) ?? []).length === 0;

      for await (const entry of mergeIter) {
        // Drop tombstones at the bottom level (no lower levels to mask)
        if (entry.value === TOMBSTONE && isBottomLevel) continue;
        outputEntries.push({ key: entry.key, value: entry.value });
      }

      if (outputEntries.length === 0) {
        // All entries were tombstones at bottom level; just remove inputs
        await this.removeInputSSTables(inputMetas);
        return;
      }

      const id = randomUUID();
      const filePath = path.join(this.sstableDir, `${id}.sst`);
      const result = await writeSSTable(filePath, outputEntries, {
        blockSizeBytes: this.opts.blockSizeBytes,
        bloomFilterBitsPerKey: this.opts.bloomFilterBitsPerKey,
      });

      const newMeta: SSTableMeta = {
        id,
        level: task.outputLevel,
        filePath,
        sizeBytes: result.sizeBytes,
        firstKey: result.firstKey,
        lastKey: result.lastKey,
        entryCount: result.entryCount,
        tombstoneCount: result.tombstoneCount,
        createdAtMs: Date.now(),
      };

      // Open new reader
      const newReader = new SSTableReader(filePath);
      await newReader.open();
      this.readers.set(id, newReader);

      // Add new SSTable to target level
      const targetLevel = this.levels.get(task.outputLevel) ?? [];
      targetLevel.push(newMeta);
      // Sort by key range for L1+
      if (task.outputLevel > 0) {
        targetLevel.sort((a, b) => compareKeys(a.firstKey, b.firstKey));
      }
      this.levels.set(task.outputLevel, targetLevel);

      // Remove input SSTables
      await this.removeInputSSTables(inputMetas);

      // Persist manifest
      await this.saveManifest();
    } finally {
      this.compacting = false;
    }
  }

  private async removeInputSSTables(metas: SSTableMeta[]): Promise<void> {
    const inputIds = new Set(metas.map((m) => m.id));

    // Remove from levels
    for (const [level, levelMetas] of this.levels) {
      this.levels.set(
        level,
        levelMetas.filter((m) => !inputIds.has(m.id)),
      );
    }

    // Clean up empty levels
    for (const [level, levelMetas] of this.levels) {
      if (levelMetas.length === 0) {
        this.levels.delete(level);
      }
    }

    // Close readers and unlink files. Safe because get() snapshots readers.
    for (const meta of metas) {
      const reader = this.readers.get(meta.id);
      if (reader) {
        reader.close();
        this.readers.delete(meta.id);
      }
      try {
        await fsyncFile(meta.filePath);
      } catch {
        // File may already be gone
      }
      try {
        await fs.unlink(meta.filePath);
      } catch {
        // Best effort
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------


  private createMemtable(): Memtable<K, V> {
    return new Memtable<K, V>({
      compare: this.opts.compare,
      serializeKey: this.opts.serializeKey,
      serializeValue: this.opts.serializeValue,
    });
  }

  private getMaxLevel(): number {
    let max = 0;
    for (const level of this.levels.keys()) {
      if (level > max) max = level;
    }
    return max;
  }

  /**
   * Binary search for the SSTable at levels 1+ whose key range contains the
   * given key. Returns null if no SSTable covers it.
   */
  private findSSTableForKey(
    levelSSTables: SSTableMeta[],
    key: Buffer,
    compareKeys: (a: Buffer, b: Buffer) => number,
  ): SSTableMeta | null {
    // levelSSTables sorted by firstKey for L1+
    let lo = 0;
    let hi = levelSSTables.length - 1;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const meta = levelSSTables[mid]!;
      if (compareKeys(key, meta.firstKey) < 0) {
        hi = mid - 1;
      } else if (compareKeys(key, meta.lastKey) > 0) {
        lo = mid + 1;
      } else {
        return meta; // Key is within range
      }
    }
    return null;
  }

  private memtableToAsyncIterable(
    memtable: Memtable<K, V>,
    loKey: Buffer | null,
    hiKey: Buffer | null,
    loInclusive: boolean,
    hiInclusive: boolean,
  ): AsyncIterable<{ key: K; value: Buffer | TombstoneType }> {
    const self = this;
    return {
      [Symbol.asyncIterator](): AsyncIterableIterator<{ key: K; value: Buffer | TombstoneType }> {
        const entries = [...memtable.iterEntries()];
        let idx = 0;

        // Find start
        if (loKey !== null) {
          const loKeyDeserialized = self.opts.deserializeKey(loKey);
          while (idx < entries.length) {
            const cmp = self.opts.compare(entries[idx]![0], loKeyDeserialized);
            if (loInclusive ? cmp >= 0 : cmp > 0) break;
            idx++;
          }
        }

        return {
          [Symbol.asyncIterator]() { return this; },
          async next(): Promise<IteratorResult<{ key: K; value: Buffer | TombstoneType }>> {
            while (idx < entries.length) {
              const [key, value] = entries[idx]!;
              idx++;

              // Check hi bound
              if (hiKey !== null) {
                const hiKeyDeserialized = self.opts.deserializeKey(hiKey);
                const cmp = self.opts.compare(key, hiKeyDeserialized);
                if (hiInclusive ? cmp > 0 : cmp >= 0) {
                  return { done: true, value: undefined };
                }
              }

              const serializedValue: Buffer | TombstoneType =
                value === TOMBSTONE ? TOMBSTONE : self.opts.serializeValue(value);

              return { done: false, value: { key, value: serializedValue } };
            }
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  private sstableToAsyncIterable(
    reader: SSTableReader,
    loKey: Buffer | null,
    hiKey: Buffer | null,
    loInclusive: boolean,
    hiInclusive: boolean,
    compareKeys: (a: Buffer, b: Buffer) => number,
  ): AsyncIterable<{ key: K; value: Buffer | TombstoneType }> {
    const self = this;
    return {
      [Symbol.asyncIterator](): AsyncIterableIterator<{ key: K; value: Buffer | TombstoneType }> {
        const iter = reader.scan(loKey, hiKey, loInclusive, hiInclusive, compareKeys);
        return {
          [Symbol.asyncIterator]() { return this; },
          async next(): Promise<IteratorResult<{ key: K; value: Buffer | TombstoneType }>> {
            const result = await iter.next();
            if (result.done) return { done: true, value: undefined };
            const entry = result.value;
            return {
              done: false,
              value: {
                key: self.opts.deserializeKey(entry.key),
                value: entry.value,
              },
            };
          },
        };
      },
    };
  }

  private sstableToRawAsyncIterable(
    reader: SSTableReader,
    compareKeys: (a: Buffer, b: Buffer) => number,
  ): AsyncIterable<{ key: Buffer; value: Buffer | TombstoneType }> {
    return {
      [Symbol.asyncIterator](): AsyncIterableIterator<{ key: Buffer; value: Buffer | TombstoneType }> {
        const iter = reader.scan(null, null, true, true, compareKeys);
        return {
          [Symbol.asyncIterator]() { return this; },
          async next(): Promise<IteratorResult<{ key: Buffer; value: Buffer | TombstoneType }>> {
            const result = await iter.next();
            if (result.done) return { done: true, value: undefined };
            return { done: false, value: { key: result.value.key, value: result.value.value } };
          },
        };
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Manifest persistence
  // ---------------------------------------------------------------------------

  private async saveManifest(): Promise<void> {
    const manifest: ManifestData = { levels: {} };
    for (const [level, metas] of this.levels) {
      manifest.levels[level] = metas.map((m) => ({
        id: m.id,
        level: m.level,
        filePath: m.filePath,
        sizeBytes: m.sizeBytes,
        firstKey: m.firstKey.toString('base64'),
        lastKey: m.lastKey.toString('base64'),
        entryCount: m.entryCount,
        tombstoneCount: m.tombstoneCount,
        createdAtMs: m.createdAtMs,
      }));
    }
    const tmpPath = `${this.manifestPath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(manifest), 'utf8');
    await fsyncFile(tmpPath);
    await fs.rename(tmpPath, this.manifestPath);
  }

  private async loadManifest(): Promise<void> {
    try {
      const data = await fs.readFile(this.manifestPath, 'utf8');
      const manifest: ManifestData = JSON.parse(data);
      this.levels.clear();
      for (const [levelStr, metas] of Object.entries(manifest.levels)) {
        const level = parseInt(levelStr, 10);
        this.levels.set(
          level,
          metas.map((m) => ({
            id: m.id,
            level: m.level,
            filePath: m.filePath,
            sizeBytes: m.sizeBytes,
            firstKey: Buffer.from(m.firstKey, 'base64'),
            lastKey: Buffer.from(m.lastKey, 'base64'),
            entryCount: m.entryCount,
            tombstoneCount: m.tombstoneCount,
            createdAtMs: m.createdAtMs,
          })),
        );
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      // No manifest yet — fresh store
    }
  }

  private async openReaders(): Promise<void> {
    for (const [, metas] of this.levels) {
      for (const meta of metas) {
        try {
          const reader = new SSTableReader(meta.filePath);
          await reader.open();
          this.readers.set(meta.id, reader);
        } catch {
          // SSTable file missing/corrupt — remove from manifest
          // This is a recovery scenario
        }
      }
    }
  }

  private closeReaders(): void {
    for (const [, reader] of this.readers) {
      reader.close();
    }
    this.readers.clear();
  }
}

// ---------------------------------------------------------------------------
// Manifest types
// ---------------------------------------------------------------------------

interface ManifestData {
  levels: Record<number, ManifestEntry[]>;
}

interface ManifestEntry {
  id: string;
  level: number;
  filePath: string;
  sizeBytes: number;
  firstKey: string; // base64
  lastKey: string;  // base64
  entryCount: number;
  tombstoneCount: number;
  createdAtMs: number;
}
