/**
 * Backup module — `BackupShipper` (Handoff 4).
 *
 * Tails a `ChangeFeed<K,V>` and ships mutation segments to a `BackupSink`.
 * Provides continuous, incremental backup with configurable size and time
 * thresholds for segment flushing.
 *
 * Segment serialization format (JSON Lines):
 * ```
 * {"t":"put","k":...,"v":...,"ts":...,"c":"cursor-value"}\n
 * {"t":"delete","k":...,"ts":...,"c":"cursor-value"}\n
 * ```
 *
 * The shipper automatically resumes from the last shipped cursor on restart
 * (via `sink.latestCursor()`), providing exactly-once delivery semantics
 * when the sink's `append` is idempotent.
 */

import { randomBytes } from 'crypto';

import type { ChangeFeed, Cursor, MutationWithCursor } from '../../cluster/changefeed/ChangeFeed';
import type { PartitionId } from '../../cluster/partition';
import type { BackupSink } from './BackupSink';
import type { BackupShipperOptions, SegmentMeta } from './types';

const DEFAULT_SEGMENT_SIZE_BYTES = 64 * 1024 * 1024; // 64MB
const DEFAULT_FLUSH_INTERVAL_MS = 60_000; // 1 minute

interface BufferedMutation<K, V> {
  readonly mutation: MutationWithCursor<K, V>;
  readonly serialized: string;
}

export class BackupShipper<K, V> {
  private readonly feed: ChangeFeed<K, V>;
  private readonly sink: BackupSink;
  private readonly partitionId: PartitionId;
  private readonly segmentSizeBytes: number;
  private readonly flushIntervalMs: number;

  private buffer: BufferedMutation<K, V>[] = [];
  private bufferBytes = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private subscriptionIterator: AsyncIterator<MutationWithCursor<K, V>> | null = null;
  private running = false;
  private tailPromise: Promise<void> | null = null;

  constructor(
    feed: ChangeFeed<K, V>,
    sink: BackupSink,
    partitionId: PartitionId,
    options?: BackupShipperOptions,
  ) {
    this.feed = feed;
    this.sink = sink;
    this.partitionId = partitionId;
    this.segmentSizeBytes = options?.segmentSizeBytes ?? DEFAULT_SEGMENT_SIZE_BYTES;
    this.flushIntervalMs = options?.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  }

  /**
   * Start tailing the change feed and shipping segments to the sink.
   * Resumes from the last successfully shipped cursor.
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // Determine resume point
    const resumeCursor = await this.sink.latestCursor(this.partitionId);

    // Subscribe to the feed from the resume cursor
    const iterable = this.feed.subscribe(resumeCursor);
    this.subscriptionIterator = iterable[Symbol.asyncIterator]();

    // Start the flush timer
    this.resetFlushTimer();

    // Start tailing in the background
    this.tailPromise = this.tailLoop();
  }

  /**
   * Stop the shipper. Flushes any buffered mutations to the sink before
   * returning.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    // Clear the flush timer
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    // Cancel the subscription by calling return() on the iterator
    if (this.subscriptionIterator) {
      await this.subscriptionIterator.return?.();
      this.subscriptionIterator = null;
    }

    // Wait for the tail loop to finish
    if (this.tailPromise) {
      await this.tailPromise;
      this.tailPromise = null;
    }

    // Flush any remaining buffer
    if (this.buffer.length > 0) {
      await this.flush();
    }
  }

  // --- Internals -----------------------------------------------------------

  private async tailLoop(): Promise<void> {
    if (!this.subscriptionIterator) return;

    try {
      while (this.running) {
        const result = await this.subscriptionIterator.next();
        if (result.done) break;

        const mutation = result.value;
        const serialized = this.serializeMutation(mutation);
        const lineBytes = Buffer.byteLength(serialized, 'utf-8');

        this.buffer.push({ mutation, serialized });
        this.bufferBytes += lineBytes;

        // Check size threshold
        if (this.bufferBytes >= this.segmentSizeBytes) {
          await this.flush();
          this.resetFlushTimer();
        }
      }
    } catch {
      // Subscription ended (e.g. iterator returned or feed stopped)
      // Non-fatal — stop() will flush remaining buffer
    }
  }

  private async flush(): Promise<void> {
    if (this.buffer.length === 0) return;

    const mutations = this.buffer;
    const bytes = this.bufferBytes;

    // Clear buffer before async work so new mutations go into a fresh buffer
    this.buffer = [];
    this.bufferBytes = 0;

    const firstMutation = mutations[0]!.mutation;
    const lastMutation = mutations[mutations.length - 1]!.mutation;

    // Build segment data (JSON Lines)
    const segmentData = Buffer.from(
      mutations.map((m) => m.serialized).join(''),
      'utf-8',
    );

    // Generate segment id
    const suffix = randomBytes(4).toString('hex');
    const segmentId = `${this.partitionId}-${Date.now()}-${suffix}`;

    const meta: SegmentMeta = {
      id: segmentId,
      partitionId: this.partitionId,
      startCursor: firstMutation.cursor,
      endCursor: lastMutation.cursor,
      sizeBytes: segmentData.length,
      createdAt: Date.now(),
      mutationCount: mutations.length,
    };

    await this.sink.append(segmentData, meta);
  }

  private serializeMutation(mutation: MutationWithCursor<K, V>): string {
    const record: Record<string, unknown> = {
      t: mutation.type,
      k: mutation.key,
      ts: mutation.timestamp,
      c: mutation.cursor,
    };
    if (mutation.type === 'put') {
      record.v = mutation.value;
    }
    return JSON.stringify(record) + '\n';
  }

  private resetFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      if (this.running && this.buffer.length > 0) {
        void this.flush().then(() => {
          if (this.running) this.resetFlushTimer();
        });
      }
    }, this.flushIntervalMs);

    // Unref so the timer doesn't keep the event loop alive
    if (this.flushTimer && typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }
}
