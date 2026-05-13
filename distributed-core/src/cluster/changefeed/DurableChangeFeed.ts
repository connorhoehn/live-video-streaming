/**
 * Phase B3 — `DurableChangeFeed<K,V>`.
 *
 * WAL-backed durable implementation of `ChangeFeed<K,V>`. Mutations are
 * persisted to segmented append-only log files so subscribers can resume
 * across process restarts (within the configured retention window).
 *
 * Write path:
 *   - `publish()` is synchronous — appends a JSON-line to the active segment
 *     via `fs.writeSync` on a pre-opened fd. Data reaches the OS page cache
 *     immediately; an `fsync` timer flushes to stable storage periodically.
 *
 * Read path:
 *   - `subscribe(cursor)` returns an async iterator that reads segment files
 *     sequentially and tails the active segment via a condition variable
 *     (same Promise-based waiter pattern as InMemoryChangeFeed).
 *
 * Segment lifecycle:
 *   - Active segment: `active.log` — receives all writes.
 *   - Rotated segments: `segment-NNNNNN.log` — closed, read-only.
 *   - Rotation triggers when active segment exceeds `segmentSizeBytes`.
 *   - Pruning runs on a background timer and removes segments that exceed
 *     `retentionMs` age or when total size exceeds `retentionBytes`.
 *
 * Cursor encoding: `"<segmentIndex>:<byteOffset>"` — opaque to consumers.
 * `segmentIndex` is the 1-based rotation ordinal; 0 denotes the active
 * segment.
 *
 * Concurrency: single-writer (the Node.js event-loop thread). Multiple
 * concurrent subscribers are supported — each maintains an independent read
 * position.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

import type {
  ChangeFeed,
  Cursor,
  Mutation,
  MutationWithCursor,
  PartitionId,
} from './ChangeFeed';
import { CursorEvictedError } from './ChangeFeed';
import type { DurableChangeFeedOptions } from './types';

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

/** On-disk JSON-line record (compact field names to save space). */
interface DiskRecord {
  /** Sequence number (monotonic). */
  s: number;
  /** Mutation type: 'put' | 'delete'. */
  t: 'put' | 'delete';
  /** Key (JSON-stringified). */
  k: string;
  /** Value (JSON-stringified). Omitted for delete. */
  v?: string;
  /** Previous value (JSON-stringified). Omitted when undefined. */
  pv?: string;
  /** Timestamp (wall-clock ms). */
  ts: number;
  /** Origin cluster id (optional, for cross-DC replication). */
  oc?: string;
}

/** In-memory metadata for a segment file. */
interface SegmentMeta {
  /** Absolute path to the segment file. */
  filePath: string;
  /** 1-based segment index (monotonically increasing). */
  index: number;
  /** Byte size of this segment (updated on rotation / measured on start). */
  sizeBytes: number;
  /** First sequence number in this segment. */
  firstSeq: number;
  /** Last sequence number in this segment (-1 if empty). */
  lastSeq: number;
  /** Wall-clock ms when this segment was rotated (used for retention). */
  rotatedAt: number;
}

interface Waiter {
  resolve(): void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ACTIVE_FILENAME = 'active.log';
const SEGMENT_PREFIX = 'segment-';
const SEGMENT_SUFFIX = '.log';
const DEFAULT_SEGMENT_SIZE_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_RETENTION_MS = 86_400_000; // 24h
const DEFAULT_FSYNC_INTERVAL_MS = 1_000;
const PRUNE_INTERVAL_MS = 60_000; // 60s

// ---------------------------------------------------------------------------
// DurableChangeFeed
// ---------------------------------------------------------------------------

export class DurableChangeFeed<K, V> implements ChangeFeed<K, V> {
  public readonly partitionId: PartitionId;

  private readonly dataDir: string;
  private readonly segmentSizeBytes: number;
  private readonly retentionMs: number;
  private readonly retentionBytes: number;
  private readonly fsyncIntervalMs: number;

  /** Rotated (closed) segments, ordered oldest-first. */
  private segments: SegmentMeta[] = [];
  /** Next segment index to assign on rotation. */
  private nextSegmentIndex = 1;
  /** Next sequence number to assign on publish. */
  private nextSeq = 0;

  /** Active segment state. */
  private activeFd: number | null = null;
  private activeFilePath: string = '';
  private activeSize = 0;
  private activeFirstSeq = 0;

  /** Monotonically increasing "generation" bumped on every rotation. */
  private rotationGeneration = 0;

  /** Timers. */
  private fsyncTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  /** Subscriber wake mechanism. */
  private readonly waiters: Set<Waiter> = new Set();

  /** Lifecycle state. */
  private started = false;
  private stopped = false;

  constructor(partitionId: PartitionId, opts: DurableChangeFeedOptions) {
    this.partitionId = partitionId;
    this.dataDir = opts.dataDir;
    this.segmentSizeBytes = opts.segmentSizeBytes ?? DEFAULT_SEGMENT_SIZE_BYTES;
    this.retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
    this.retentionBytes = opts.retentionBytes ?? Infinity;
    this.fsyncIntervalMs = opts.fsyncIntervalMs ?? DEFAULT_FSYNC_INTERVAL_MS;
  }

  // -------------------------------------------------------------------------
  // ChangeFeed interface
  // -------------------------------------------------------------------------

  publish(mutation: Mutation<K, V>): void {
    if (!this.started || this.stopped) return;

    const seq = this.nextSeq++;
    const record = this.serializeMutation(seq, mutation);
    const line = Buffer.from(JSON.stringify(record) + '\n', 'utf8');

    // Synchronous write to the active segment fd.
    fs.writeSync(this.activeFd!, line, 0, line.length);
    this.activeSize += line.length;

    // Rotate if size exceeded.
    if (this.activeSize >= this.segmentSizeBytes) {
      this.rotateSegment();
    }

    // Wake tailing subscribers.
    this.wakeAll();
  }

  subscribe(cursor: Cursor | null): AsyncIterable<MutationWithCursor<K, V>> {
    return new DurableSubscribeIterable<K, V>(this, cursor);
  }

  async start(): Promise<void> {
    if (this.started) return;

    // Create data directory if missing.
    await fsp.mkdir(this.dataDir, { recursive: true });

    // Discover existing segments.
    await this.recoverState();

    // Open (or create) active segment.
    this.activeFilePath = path.join(this.dataDir, ACTIVE_FILENAME);
    this.activeFd = fs.openSync(this.activeFilePath, 'a');
    const stat = fs.fstatSync(this.activeFd);
    this.activeSize = stat.size;

    this.started = true;

    // Start background timers.
    this.fsyncTimer = setInterval(() => this.doFsync(), this.fsyncIntervalMs);
    this.pruneTimer = setInterval(() => this.doPrune(), PRUNE_INTERVAL_MS);

    // Unref timers so they don't prevent process exit.
    if (this.fsyncTimer && typeof this.fsyncTimer.unref === 'function') {
      this.fsyncTimer.unref();
    }
    if (this.pruneTimer && typeof this.pruneTimer.unref === 'function') {
      this.pruneTimer.unref();
    }
  }

  async stop(): Promise<void> {
    if (!this.started || this.stopped) return;
    this.stopped = true;

    // Stop timers.
    if (this.fsyncTimer !== null) {
      clearInterval(this.fsyncTimer);
      this.fsyncTimer = null;
    }
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }

    // Final fsync + close.
    if (this.activeFd !== null) {
      fs.fsyncSync(this.activeFd);
      fs.closeSync(this.activeFd);
      this.activeFd = null;
    }

    // Wake all waiters so subscribers can detect stop and terminate.
    this.wakeAll();
  }

  // -------------------------------------------------------------------------
  // Internal — recovery
  // -------------------------------------------------------------------------

  private async recoverState(): Promise<void> {
    const entries = await fsp.readdir(this.dataDir);

    // Collect rotated segment files.
    const segFiles: { name: string; index: number }[] = [];
    for (const name of entries) {
      if (name.startsWith(SEGMENT_PREFIX) && name.endsWith(SEGMENT_SUFFIX)) {
        const numStr = name.slice(SEGMENT_PREFIX.length, -SEGMENT_SUFFIX.length);
        const idx = parseInt(numStr, 10);
        if (!isNaN(idx)) {
          segFiles.push({ name, index: idx });
        }
      }
    }
    segFiles.sort((a, b) => a.index - b.index);

    // Build segment metadata.
    this.segments = [];
    for (const sf of segFiles) {
      const filePath = path.join(this.dataDir, sf.name);
      const stat = await fsp.stat(filePath);
      const { firstSeq, lastSeq } = await this.scanSegmentBoundary(filePath);
      this.segments.push({
        filePath,
        index: sf.index,
        sizeBytes: stat.size,
        firstSeq,
        lastSeq,
        rotatedAt: stat.mtimeMs,
      });
    }

    // Determine nextSegmentIndex from the highest seen.
    if (segFiles.length > 0) {
      this.nextSegmentIndex = segFiles[segFiles.length - 1]!.index + 1;
    }

    // Recover sequence counter from the last entry across all segments + active.
    let maxSeq = -1;

    // From rotated segments.
    if (this.segments.length > 0) {
      const lastSeg = this.segments[this.segments.length - 1]!;
      if (lastSeg.lastSeq >= 0) {
        maxSeq = lastSeg.lastSeq;
      }
    }

    // From active.log (may have entries from a previous unclean shutdown).
    const activePath = path.join(this.dataDir, ACTIVE_FILENAME);
    try {
      const activeStat = await fsp.stat(activePath);
      if (activeStat.size > 0) {
        const { firstSeq, lastSeq } = await this.scanSegmentBoundary(activePath);
        if (lastSeq > maxSeq) maxSeq = lastSeq;
        this.activeFirstSeq = firstSeq >= 0 ? firstSeq : (maxSeq + 1);
      } else {
        this.activeFirstSeq = maxSeq + 1;
      }
    } catch {
      // active.log doesn't exist yet — will be created on open.
      this.activeFirstSeq = maxSeq + 1;
    }

    this.nextSeq = maxSeq + 1;
    this.rotationGeneration = this.segments.length;
  }

  /**
   * Scan a segment file to find the first and last sequence numbers.
   */
  private async scanSegmentBoundary(
    filePath: string,
  ): Promise<{ firstSeq: number; lastSeq: number }> {
    let firstSeq = -1;
    let lastSeq = -1;

    const content = await fsp.readFile(filePath, 'utf8');
    if (content.length === 0) return { firstSeq, lastSeq };

    const lines = content.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const record: DiskRecord = JSON.parse(trimmed);
        if (firstSeq < 0) firstSeq = record.s;
        lastSeq = record.s;
      } catch {
        // Skip malformed lines (partial write from crash).
        continue;
      }
    }

    return { firstSeq, lastSeq };
  }

  // -------------------------------------------------------------------------
  // Internal — segment rotation
  // -------------------------------------------------------------------------

  private rotateSegment(): void {
    if (this.activeFd === null) return;

    // Flush and close the current active segment.
    fs.fsyncSync(this.activeFd);
    fs.closeSync(this.activeFd);
    this.activeFd = null;

    // Rename active.log -> segment-NNNNNN.log.
    const segIndex = this.nextSegmentIndex++;
    const segName = `${SEGMENT_PREFIX}${String(segIndex).padStart(6, '0')}${SEGMENT_SUFFIX}`;
    const segPath = path.join(this.dataDir, segName);
    fs.renameSync(this.activeFilePath, segPath);

    // Record metadata for the rotated segment.
    this.segments.push({
      filePath: segPath,
      index: segIndex,
      sizeBytes: this.activeSize,
      firstSeq: this.activeFirstSeq,
      lastSeq: this.nextSeq - 1,
      rotatedAt: Date.now(),
    });

    // Open a fresh active segment.
    this.activeFd = fs.openSync(this.activeFilePath, 'a');
    this.activeSize = 0;
    this.activeFirstSeq = this.nextSeq;
    this.rotationGeneration++;
  }

  // -------------------------------------------------------------------------
  // Internal — fsync / prune
  // -------------------------------------------------------------------------

  private doFsync(): void {
    if (this.activeFd !== null) {
      try {
        fs.fsyncSync(this.activeFd);
      } catch {
        // Best-effort. If the fd is invalid (race with stop) ignore.
      }
    }
  }

  private doPrune(): void {
    if (this.segments.length === 0) return;

    const now = Date.now();
    const toRemove: Set<number> = new Set();

    // Time-based retention.
    for (let i = 0; i < this.segments.length; i++) {
      const seg = this.segments[i]!;
      if (now - seg.rotatedAt > this.retentionMs) {
        toRemove.add(i);
      }
    }

    // Size-based retention (oldest first).
    if (this.retentionBytes !== Infinity) {
      let totalSize = this.segments.reduce((acc, s) => acc + s.sizeBytes, 0);
      totalSize += this.activeSize;
      for (let i = 0; i < this.segments.length && totalSize > this.retentionBytes; i++) {
        toRemove.add(i);
        totalSize -= this.segments[i]!.sizeBytes;
      }
    }

    if (toRemove.size === 0) return;

    // Collect segments to remove, then splice in descending order.
    const indices = Array.from(toRemove).sort((a, b) => b - a);
    const removedSegments: SegmentMeta[] = [];
    for (const idx of indices) {
      removedSegments.push(this.segments[idx]!);
      this.segments.splice(idx, 1);
    }

    // Delete files asynchronously (fire-and-forget, best-effort).
    for (const seg of removedSegments) {
      fsp.unlink(seg.filePath).catch(() => {
        // Best-effort; file may already be gone.
      });
    }
  }

  // -------------------------------------------------------------------------
  // Internal — serialization
  // -------------------------------------------------------------------------

  private serializeMutation(seq: number, mutation: Mutation<K, V>): DiskRecord {
    const record: DiskRecord = {
      s: seq,
      t: mutation.type,
      k: JSON.stringify(mutation.key),
      ts: mutation.timestamp,
    };
    if (mutation.value !== undefined) {
      record.v = JSON.stringify(mutation.value);
    }
    if (mutation.previousValue !== undefined) {
      record.pv = JSON.stringify(mutation.previousValue);
    }
    if (mutation.originClusterId !== undefined) {
      record.oc = mutation.originClusterId;
    }
    return record;
  }

  // -------------------------------------------------------------------------
  // Internal — subscriber support (exposed to DurableSubscribeIterator)
  // -------------------------------------------------------------------------

  /** @internal */
  _isRunning(): boolean {
    return this.started && !this.stopped;
  }

  /** @internal */
  _addWaiter(w: Waiter): void {
    this.waiters.add(w);
  }

  /** @internal */
  _removeWaiter(w: Waiter): void {
    this.waiters.delete(w);
  }

  /** @internal — current rotation generation for detecting mid-tail rotations. */
  _getRotationGeneration(): number {
    return this.rotationGeneration;
  }

  /**
   * Resolve the starting read position for a subscriber.
   * @internal
   */
  _resolveReadPosition(cursor: Cursor | null): ReadPosition {
    if (cursor === null) {
      // Start from the oldest retained segment, or the active log.
      if (this.segments.length > 0) {
        return {
          type: 'segment',
          segmentArrayIdx: 0,
          byteOffset: 0,
        };
      }
      return {
        type: 'active',
        byteOffset: 0,
      };
    }

    // Parse cursor: "segmentIndex:byteOffset"
    const { segIndex, byteOffset } = decodeCursor(cursor);

    // segIndex === 0 means cursor is in the active segment.
    if (segIndex === 0) {
      // If a rotation happened since this cursor was issued, the data at
      // that offset is now in the most recently rotated segment.
      // The subscriber will handle this via the rotation-detection path.
      return { type: 'active', byteOffset };
    }

    // Check if the segment still exists.
    const arrayIdx = this.segments.findIndex((s) => s.index === segIndex);
    if (arrayIdx === -1) {
      // Segment has been pruned.
      throw new CursorEvictedError(cursor);
    }

    return {
      type: 'segment',
      segmentArrayIdx: arrayIdx,
      byteOffset,
    };
  }

  /**
   * Get the ordered list of segment metadata.
   * @internal
   */
  _getSegments(): readonly SegmentMeta[] {
    return this.segments;
  }

  /** @internal */
  _getActiveFilePath(): string {
    return this.activeFilePath;
  }

  /** @internal */
  _getActiveSize(): number {
    return this.activeSize;
  }

  /**
   * Read mutations from a file starting at byteOffset.
   * Returns parsed mutations with their cursors and the new byte offset.
   * @internal
   */
  async _readFrom(
    filePath: string,
    segIndex: number,
    byteOffset: number,
  ): Promise<{ mutations: MutationWithCursor<K, V>[]; newOffset: number }> {
    const mutations: MutationWithCursor<K, V>[] = [];

    let fileContent: Buffer;
    try {
      fileContent = await fsp.readFile(filePath);
    } catch {
      // File may have been deleted (pruned) or doesn't exist yet.
      return { mutations, newOffset: byteOffset };
    }

    if (byteOffset >= fileContent.length) {
      return { mutations, newOffset: byteOffset };
    }

    const content = fileContent.slice(byteOffset).toString('utf8');
    if (content.length === 0) {
      return { mutations, newOffset: byteOffset };
    }

    let currentOffset = byteOffset;
    const lines = content.split('\n');

    for (const line of lines) {
      if (line.length === 0) {
        // Trailing empty from split — don't advance offset.
        continue;
      }

      const lineBytes = Buffer.byteLength(line, 'utf8') + 1; // +1 for '\n'

      try {
        const record: DiskRecord = JSON.parse(line);
        const cursorOffset = currentOffset + lineBytes;
        const mutation: MutationWithCursor<K, V> = {
          type: record.t,
          key: JSON.parse(record.k) as K,
          value: record.v !== undefined ? (JSON.parse(record.v) as V) : undefined,
          previousValue: record.pv !== undefined ? (JSON.parse(record.pv) as V) : undefined,
          timestamp: record.ts,
          originClusterId: record.oc,
          cursor: encodeCursor(segIndex, cursorOffset),
        };
        mutations.push(mutation);
        currentOffset = cursorOffset;
      } catch {
        // Malformed line (partial write from crash) — skip.
        currentOffset += lineBytes;
        continue;
      }
    }

    return { mutations, newOffset: currentOffset };
  }

  /**
   * Check if a segment index is still valid (not pruned).
   * @internal
   */
  _isSegmentValid(segIndex: number): boolean {
    if (segIndex === 0) return true; // active segment is always valid
    return this.segments.some((s) => s.index === segIndex);
  }

  private wakeAll(): void {
    if (this.waiters.size === 0) return;
    const toWake = Array.from(this.waiters);
    this.waiters.clear();
    for (const w of toWake) w.resolve();
  }
}

// ---------------------------------------------------------------------------
// Read position type
// ---------------------------------------------------------------------------

interface ReadPosition {
  type: 'segment' | 'active';
  /** Index into DurableChangeFeed._getSegments() array (for type='segment'). */
  segmentArrayIdx?: number;
  byteOffset: number;
}

// ---------------------------------------------------------------------------
// Cursor codec
// ---------------------------------------------------------------------------

function encodeCursor(segIndex: number, byteOffset: number): Cursor {
  return `${segIndex}:${byteOffset}`;
}

function decodeCursor(cursor: Cursor): { segIndex: number; byteOffset: number } {
  const parts = cursor.split(':');
  if (parts.length !== 2) {
    throw new Error(`DurableChangeFeed: invalid cursor '${cursor}'`);
  }
  const segIndex = parseInt(parts[0]!, 10);
  const byteOffset = parseInt(parts[1]!, 10);
  if (isNaN(segIndex) || isNaN(byteOffset)) {
    throw new Error(`DurableChangeFeed: invalid cursor '${cursor}'`);
  }
  return { segIndex, byteOffset };
}

// ---------------------------------------------------------------------------
// Subscribe iterable + iterator
// ---------------------------------------------------------------------------

class DurableSubscribeIterable<K, V>
  implements AsyncIterable<MutationWithCursor<K, V>>
{
  constructor(
    private readonly feed: DurableChangeFeed<K, V>,
    private readonly cursor: Cursor | null,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<MutationWithCursor<K, V>> {
    return new DurableSubscribeIterator<K, V>(this.feed, this.cursor);
  }
}

/**
 * Per-subscriber async iterator. Reads through rotated segments sequentially,
 * then tails the active segment. Handles mid-stream rotation by detecting
 * generation changes and re-routing reads through the newly rotated segment.
 */
class DurableSubscribeIterator<K, V>
  implements AsyncIterator<MutationWithCursor<K, V>>
{
  private readonly feed: DurableChangeFeed<K, V>;
  private done = false;
  private waiter: Waiter | null = null;

  /**
   * Current reading state. We progress through rotated segments (oldest
   * first) and then tail the active segment.
   */
  private readingActive = false;
  private currentSegArrayIdx = 0;
  private currentByteOffset = 0;

  /**
   * Rotation generation observed by this subscriber. When the feed's
   * generation advances while we're tailing active, we know a rotation
   * happened and we need to read the newly rotated segment before
   * continuing with the new active.
   */
  private observedGeneration: number;

  /** Buffer of mutations read from disk but not yet yielded. */
  private buffer: MutationWithCursor<K, V>[] = [];
  private bufferIdx = 0;

  /** Deferred init error (CursorEvictedError). */
  private initError: Error | null = null;

  constructor(feed: DurableChangeFeed<K, V>, cursor: Cursor | null) {
    this.feed = feed;
    this.observedGeneration = feed._getRotationGeneration();

    // Resolve starting position eagerly.
    try {
      const pos = feed._resolveReadPosition(cursor);
      if (pos.type === 'active') {
        this.readingActive = true;
        this.currentByteOffset = pos.byteOffset;
      } else {
        this.readingActive = false;
        this.currentSegArrayIdx = pos.segmentArrayIdx!;
        this.currentByteOffset = pos.byteOffset;
      }
    } catch (err) {
      if (err instanceof CursorEvictedError) {
        this.initError = err;
      } else {
        throw err;
      }
    }
  }

  async next(): Promise<IteratorResult<MutationWithCursor<K, V>>> {
    if (this.done) return { done: true, value: undefined };

    // Throw CursorEvictedError on first call if cursor was pruned.
    if (this.initError) {
      this.done = true;
      throw this.initError;
    }

    while (!this.done) {
      // Yield from buffer if available.
      if (this.bufferIdx < this.buffer.length) {
        const mutation = this.buffer[this.bufferIdx++]!;
        if (this.bufferIdx >= this.buffer.length) {
          this.buffer = [];
          this.bufferIdx = 0;
        }
        return { done: false, value: mutation };
      }

      // Check feed lifecycle.
      if (!this.feed._isRunning()) {
        this.done = true;
        return { done: true, value: undefined };
      }

      // --- Reading from a rotated segment ---
      if (!this.readingActive) {
        const segments = this.feed._getSegments();
        if (this.currentSegArrayIdx >= segments.length) {
          // All rotated segments consumed — transition to active.
          this.readingActive = true;
          this.currentByteOffset = 0;
          this.observedGeneration = this.feed._getRotationGeneration();
          continue;
        }

        const seg = segments[this.currentSegArrayIdx]!;

        // Segment may have been pruned while we were reading.
        if (!this.feed._isSegmentValid(seg.index)) {
          this.done = true;
          throw new CursorEvictedError(
            encodeCursor(seg.index, this.currentByteOffset),
          );
        }

        const { mutations, newOffset } = await this.feed._readFrom(
          seg.filePath,
          seg.index,
          this.currentByteOffset,
        );

        if (mutations.length > 0) {
          this.buffer = mutations;
          this.bufferIdx = 0;
          this.currentByteOffset = newOffset;
          continue;
        }

        // Segment exhausted — move to next.
        this.currentSegArrayIdx++;
        this.currentByteOffset = 0;
        continue;
      }

      // --- Tailing the active segment ---

      // Check if a rotation happened since we last looked.
      const currentGen = this.feed._getRotationGeneration();
      if (currentGen > this.observedGeneration) {
        // One or more rotations happened. The data we were reading from
        // active.log is now in a rotated segment. Switch back to segment
        // mode starting from the segment(s) we missed.
        const segments = this.feed._getSegments();
        // Our byte offset into the old active.log maps to the segment
        // that was most recently rotated when we last observed. We need
        // to find the first segment whose index > what we've consumed.
        // The safest approach: the segment at position
        // (segments.length - (currentGen - observedGeneration)) is where
        // our data went. Simplification: read from
        // segments.length - (currentGen - observedGeneration) forward.
        const missedCount = currentGen - this.observedGeneration;
        const resumeArrayIdx = segments.length - missedCount;

        this.readingActive = false;
        this.currentSegArrayIdx = Math.max(0, resumeArrayIdx);
        // Keep currentByteOffset — it's our position in the first
        // segment (which used to be active.log).
        this.observedGeneration = currentGen;
        continue;
      }

      // No rotation — try reading new data from active.
      const activeFile = this.feed._getActiveFilePath();
      const { mutations, newOffset } = await this.feed._readFrom(
        activeFile,
        0, // active segment index is always 0
        this.currentByteOffset,
      );

      if (mutations.length > 0) {
        this.buffer = mutations;
        this.bufferIdx = 0;
        this.currentByteOffset = newOffset;
        continue;
      }

      // Nothing new — wait for a publish() or stop() to wake us.
      if (!this.feed._isRunning()) {
        this.done = true;
        return { done: true, value: undefined };
      }

      await new Promise<void>((resolve) => {
        const w: Waiter = { resolve };
        this.waiter = w;
        this.feed._addWaiter(w);
      });
      if (this.waiter !== null) {
        this.feed._removeWaiter(this.waiter);
        this.waiter = null;
      }
      // Loop back — will re-check generation and read again.
    }

    return { done: true, value: undefined };
  }

  async return(): Promise<IteratorResult<MutationWithCursor<K, V>>> {
    this.done = true;
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      this.feed._removeWaiter(w);
      w.resolve();
    }
    return { done: true, value: undefined };
  }

  async throw(err?: unknown): Promise<IteratorResult<MutationWithCursor<K, V>>> {
    this.done = true;
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      this.feed._removeWaiter(w);
      w.resolve();
    }
    throw err;
  }
}
