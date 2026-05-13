import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import type { RaftLogEntry } from '../types';
import type { RaftWALEntry } from './RaftWALEntry';
import { RaftLogCache } from './RaftLogCache';
import { atomicWriteFile } from '../../../persistence/atomicWrite';
import { NotStartedError } from '../../../common/errors';

/**
 * Public interface for the Raft replicated log.
 */
export interface IRaftLog {
  append(entries: RaftLogEntry[]): Promise<void>;
  getEntry(index: number): Promise<RaftLogEntry | null>;
  getEntries(startIndex: number, endIndex: number): Promise<RaftLogEntry[]>;
  getLastEntry(): Promise<{ index: number; term: number }>;
  getTerm(index: number): Promise<number>;
  truncateFrom(index: number): Promise<void>;
  truncateBefore(index: number): Promise<void>;
  getFirstIndex(): Promise<number>;
  getEntryCount(): number;
  setSnapshotBoundary(index: number, term: number): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

// Wire-format version for on-disk Raft WAL entries.
const RAFT_WAL_VERSION = 1;

/**
 * Persistent Raft log backed by a single append-only JSON-lines file at
 * `<dataDir>/raft.wal`.
 *
 * On startup the file is read end-to-end to rebuild an in-memory term index
 * (`Map<index, { term }>`) that enables O(1) `getTerm()` lookups. Entries
 * are cached via {@link RaftLogCache} for fast range reads in the common
 * append-then-replicate pattern.
 *
 * Truncation (both prefix and suffix) uses the atomic write-temp / fsync /
 * rename pattern from the core WAL infrastructure to guarantee crash safety.
 */
export class RaftLog implements IRaftLog {
  private readonly filePath: string;
  private readonly dataDir: string;
  private fileHandle: fs.FileHandle | null = null;
  /** In-memory index for O(1) term lookups. */
  private termIndex: Map<number, { term: number }> = new Map();
  private cache: RaftLogCache;
  private started = false;

  /**
   * Snapshot boundary: the index/term of the last log entry that was
   * compacted into a snapshot. When `getTerm()` is asked for an index
   * that matches this boundary, it returns the stored term rather than
   * 0. This is critical for AppendEntries `prevLogTerm` lookups after
   * log prefix compaction.
   */
  private snapshotBoundaryIndex = 0;
  private snapshotBoundaryTerm = 0;

  /**
   * Serialization queue for file-handle-mutating operations (append,
   * truncateFrom, truncateBefore). Prevents concurrent file writes from
   * racing with rewriteFile(), which closes and reopens the handle.
   */
  private ioQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, cacheSize = 1000) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'raft.wal');
    this.cache = new RaftLogCache(cacheSize);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;

    // Ensure data directory exists.
    await fs.mkdir(this.dataDir, { recursive: true });

    // Read existing entries to rebuild the in-memory index and warm the cache.
    const entries = await this.readAllFromDisk();
    for (const entry of entries) {
      this.termIndex.set(entry.index, { term: entry.term });
      this.cache.put(entry);
    }

    // Open the file for append.
    this.fileHandle = await fs.open(this.filePath, 'a+');
    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) return;

    if (this.fileHandle) {
      await this.fileHandle.sync().catch((_err: unknown) => {
        // Best-effort: final fsync during log shutdown — data was
        // already written; sync failure here is non-fatal.
      });
      await this.fileHandle.close();
      this.fileHandle = null;
    }
    this.started = false;
  }

  // ---------------------------------------------------------------------------
  // Writes
  // ---------------------------------------------------------------------------

  async append(entries: RaftLogEntry[]): Promise<void> {
    this.ensureStarted();
    const op = this.ioQueue.then(() => this.appendImpl(entries));
    this.ioQueue = op.then(() => undefined, () => undefined);
    return op;
  }

  private async appendImpl(entries: RaftLogEntry[]): Promise<void> {
    for (const entry of entries) {
      // Conflict resolution: if an entry at the same index already exists
      // with a different term, truncate the suffix starting from that index.
      const existing = this.termIndex.get(entry.index);
      if (existing && existing.term !== entry.term) {
        await this.truncateFromImpl(entry.index);
      }

      // Skip if entry already exists with same term (idempotent).
      if (this.termIndex.has(entry.index) && this.termIndex.get(entry.index)!.term === entry.term) {
        continue;
      }

      const walEntry = this.toWALEntry(entry);
      const line = JSON.stringify(walEntry) + '\n';
      await this.fileHandle!.write(line);

      this.termIndex.set(entry.index, { term: entry.term });
      this.cache.put(entry);
    }

    // Flush to disk.
    await this.fileHandle!.sync();
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  async getEntry(index: number): Promise<RaftLogEntry | null> {
    this.ensureStarted();

    // Check cache first.
    const cached = this.cache.get(index);
    if (cached) return cached;

    // Check in-memory index to see if it exists at all.
    if (!this.termIndex.has(index)) return null;

    // Read from disk.
    const all = await this.readAllFromDisk();
    const entry = all.find(e => e.index === index) ?? null;
    if (entry) this.cache.put(entry);
    return entry;
  }

  async getEntries(startIndex: number, endIndex: number): Promise<RaftLogEntry[]> {
    this.ensureStarted();

    // Try to serve entirely from cache.
    const fromCache: RaftLogEntry[] = [];
    let allCached = true;
    for (let i = startIndex; i <= endIndex; i++) {
      const cached = this.cache.get(i);
      if (cached) {
        fromCache.push(cached);
      } else if (this.termIndex.has(i)) {
        allCached = false;
        break;
      }
      // If not in termIndex either, there is no entry at that index.
    }
    if (allCached) return fromCache;

    // Fall back to disk.
    const all = await this.readAllFromDisk();
    const result: RaftLogEntry[] = [];
    for (const entry of all) {
      if (entry.index >= startIndex && entry.index <= endIndex) {
        result.push(entry);
        this.cache.put(entry);
      }
    }
    return result;
  }

  async getLastEntry(): Promise<{ index: number; term: number }> {
    if (this.termIndex.size === 0) {
      return { index: 0, term: 0 };
    }

    let maxIndex = 0;
    let maxTerm = 0;
    for (const [index, { term }] of this.termIndex) {
      if (index > maxIndex) {
        maxIndex = index;
        maxTerm = term;
      }
    }
    return { index: maxIndex, term: maxTerm };
  }

  async getTerm(index: number): Promise<number> {
    const meta = this.termIndex.get(index);
    if (meta) return meta.term;
    // After log prefix compaction, the entry at `index` may have been
    // removed. If it matches the snapshot boundary, return the boundary
    // term — this is needed for AppendEntries prevLogTerm lookups.
    // We also handle index <= boundary: any compacted index's term is
    // unknowable, but the boundary term is the best we can report for
    // the exact boundary index.
    if (index > 0 && index === this.snapshotBoundaryIndex && this.snapshotBoundaryTerm > 0) {
      return this.snapshotBoundaryTerm;
    }
    return 0;
  }

  async getFirstIndex(): Promise<number> {
    if (this.termIndex.size === 0) return 0;

    let min = Infinity;
    for (const index of this.termIndex.keys()) {
      if (index < min) min = index;
    }
    return min;
  }

  getEntryCount(): number {
    return this.termIndex.size;
  }

  /**
   * Explicitly set the snapshot boundary so that `getTerm()` can answer
   * prevLogTerm queries for entries that have been compacted away.
   * Must be called after snapshot install or snapshot creation before
   * `truncateBefore()`.
   */
  setSnapshotBoundary(index: number, term: number): void {
    this.snapshotBoundaryIndex = index;
    this.snapshotBoundaryTerm = term;
  }

  // ---------------------------------------------------------------------------
  // Truncation
  // ---------------------------------------------------------------------------

  /**
   * Remove all entries with index >= `fromIndex`.
   * Rewrites the WAL file atomically.
   */
  async truncateFrom(fromIndex: number): Promise<void> {
    this.ensureStarted();
    const op = this.ioQueue.then(() => this.truncateFromImpl(fromIndex));
    this.ioQueue = op.then(() => undefined, () => undefined);
    return op;
  }

  private async truncateFromImpl(fromIndex: number): Promise<void> {
    const all = await this.readAllFromDisk();
    const keep = all.filter(e => e.index < fromIndex);

    await this.rewriteFile(keep);

    // Update in-memory state.
    for (const index of [...this.termIndex.keys()]) {
      if (index >= fromIndex) {
        this.termIndex.delete(index);
      }
    }
    this.cache.invalidateFrom(fromIndex);
  }

  /**
   * Remove all entries with index < `beforeIndex`.
   * Used after snapshot install to compact the log prefix.
   */
  async truncateBefore(beforeIndex: number): Promise<void> {
    this.ensureStarted();
    const op = this.ioQueue.then(() => this.truncateBeforeImpl(beforeIndex));
    this.ioQueue = op.then(() => undefined, () => undefined);
    return op;
  }

  private async truncateBeforeImpl(beforeIndex: number): Promise<void> {
    const all = await this.readAllFromDisk();
    const keep = all.filter(e => e.index >= beforeIndex);

    await this.rewriteFile(keep);

    // Update in-memory state.
    for (const index of [...this.termIndex.keys()]) {
      if (index < beforeIndex) {
        this.termIndex.delete(index);
      }
    }
    // Clear cache entries that no longer exist.
    // There is no invalidateBefore on the cache, so clear and re-warm.
    this.cache.clear();
    for (const entry of keep) {
      this.cache.put(entry);
    }
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private ensureStarted(): void {
    if (!this.started) {
      throw new NotStartedError('RaftLog');
    }
  }

  /**
   * Read all entries from the WAL file on disk and return them as
   * {@link RaftLogEntry} objects sorted by index.
   */
  private async readAllFromDisk(): Promise<RaftLogEntry[]> {
    let content: string;
    try {
      content = await fs.readFile(this.filePath, 'utf-8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    const lines = content.split('\n');
    const entries: RaftLogEntry[] = [];
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      try {
        const walEntry: RaftWALEntry = JSON.parse(line);
        entries.push(this.fromWALEntry(walEntry));
      } catch {
        // Skip malformed lines — same policy as the core WAL infrastructure.
      }
    }

    return entries.sort((a, b) => a.index - b.index);
  }

  /**
   * Atomically rewrite the WAL file with only the given entries.
   * Uses the write-temp + fsync + rename pattern from `atomicWriteFile`.
   */
  private async rewriteFile(entries: RaftLogEntry[]): Promise<void> {
    // Close the live handle before rewriting.
    if (this.fileHandle) {
      await this.fileHandle.close();
      this.fileHandle = null;
    }

    await atomicWriteFile(this.filePath, async (tmpPath) => {
      const lines = entries.map(e => JSON.stringify(this.toWALEntry(e)));
      await fs.writeFile(tmpPath, lines.length > 0 ? lines.join('\n') + '\n' : '');
    });

    // Re-open for subsequent appends.
    this.fileHandle = await fs.open(this.filePath, 'a+');
  }

  /** Convert a public `RaftLogEntry` to an on-disk `RaftWALEntry`. */
  private toWALEntry(entry: RaftLogEntry): RaftWALEntry {
    return {
      logSequenceNumber: entry.index,
      timestamp: Date.now(),
      term: entry.term,
      command: entry.command,
      checksum: this.checksum(entry.command),
      v: RAFT_WAL_VERSION,
    };
  }

  /** Convert an on-disk `RaftWALEntry` to a public `RaftLogEntry`. */
  private fromWALEntry(walEntry: RaftWALEntry): RaftLogEntry {
    return {
      index: walEntry.logSequenceNumber,
      term: walEntry.term,
      command: walEntry.command,
    };
  }

  /** SHA-256 hex checksum of the JSON-serialized command. */
  private checksum(command: unknown): string {
    return crypto.createHash('sha256').update(JSON.stringify(command)).digest('hex');
  }
}
