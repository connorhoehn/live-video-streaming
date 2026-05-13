import { WALWriter, WALFile, WALCoordinator, EntityUpdate, WALConfig } from './types';
import { WALFileImpl } from './WALFile';
import { WALCoordinatorImpl } from './WALCoordinator';
import { WALSegmentManager } from './WALSegmentManager';

/**
 * H9a (audit 2026-04-27 §8) — appends are serialized through an internal
 * queue so the rotation gate `getSize() > maxFileSize` observes
 * post-flush sizes. Without serialization, `Promise.all([...append])`
 * lets all callers read a stale size before any flush, so rotation
 * never triggers and the active segment grows past `maxFileSize`. LSN
 * integrity was preserved by `createEntry` being synchronous, but the
 * size cap was effectively soft. This change makes the cap honest at a
 * cost of trading parallel appends for serial ones — which is the
 * correct semantics for an LSN-ordered WAL anyway.
 */
export class WALWriterImpl implements WALWriter {
  private walFile: WALFile;
  private segmentManager: WALSegmentManager;
  private coordinator: WALCoordinator;
  private config: Required<WALConfig>;
  private syncTimer: NodeJS.Timeout | null = null;
  /**
   * Tail of the append queue. Each `append()` chains its work onto this
   * promise so subsequent calls only run after the previous append has
   * finished writing AND any rotation has completed. Initialised to a
   * resolved promise so the first append runs immediately.
   */
  private appendTail: Promise<unknown> = Promise.resolve();

  constructor(config: WALConfig = {}) {
    this.config = {
      filePath: config.filePath || './data/entity.wal',
      maxFileSize: config.maxFileSize || 100 * 1024 * 1024, // 100MB
      syncInterval: config.syncInterval !== undefined ? config.syncInterval : 1000, // 1 second
      compressionEnabled: config.compressionEnabled || false,
      checksumEnabled: config.checksumEnabled || true
    };

    this.walFile = new WALFileImpl(this.config.filePath);
    this.segmentManager = new WALSegmentManager(this.config.filePath);
    this.coordinator = new WALCoordinatorImpl();

    this.setupPeriodicSync();
  }

  async initialize(): Promise<void> {
    await (this.walFile as WALFileImpl).open();

    // Initialize LSN from highest entry across all segments (active + rotated)
    // so we don't collide with LSNs that already exist on disk after a restart.
    const lastLSN = await this.segmentManager.getLastLSN();
    if (lastLSN > 0) {
      (this.coordinator as WALCoordinatorImpl).resetLSN(lastLSN);
    }
  }

  async append(update: EntityUpdate): Promise<number> {
    // Serialize through `appendTail` so concurrent `append()` callers run
    // sequentially. This is what makes the size-gate honest: each enqueued
    // task observes `getSize()` AFTER the prior task's append has been
    // written, so rotation actually triggers when the active segment
    // crosses `maxFileSize`. See H9a in audit 2026-04-27 §8.
    //
    // We chain via `.then` so a rejection in one append doesn't poison the
    // queue for subsequent callers. The chained `.catch(() => undefined)`
    // turns the rejection into a resolution at the tail level only — the
    // original caller still receives the rejection through `task`.
    const task = this.appendTail.then(() => this.appendInternal(update));
    this.appendTail = task.catch((_err: unknown) => {
      // Intentional: convert rejection to resolution at the tail level
      // only — the original caller still receives the rejection through `task`.
    });
    return task;
  }

  private async appendInternal(update: EntityUpdate): Promise<number> {
    // Create WAL entry
    const entry = this.coordinator.createEntry(update);

    // Validate if checksums are enabled
    if (this.config.checksumEnabled && !this.coordinator.validateEntry(entry)) {
      throw new Error('Invalid checksum for WAL entry');
    }

    // Rotate if the active segment has exceeded the configured size.  This
    // replaces the previous behaviour of throwing — a long-running consumer
    // will now seamlessly cycle through new segments instead of crashing.
    const currentSize = await this.walFile.getSize();
    if (currentSize > this.config.maxFileSize) {
      await this.rotate();
    }

    // Append to file
    await this.walFile.append(entry);

    return entry.logSequenceNumber;
  }

  /**
   * Rotates the active WAL segment.  The current file is closed and renamed
   * to `<filePath>.NNNN` (zero-padded 4-digit suffix); a fresh active file is
   * opened in its place.  The rename is atomic on POSIX filesystems so a
   * crash mid-rotation leaves either the old file or the rotated file
   * intact — never both, never neither.
   */
  private async rotate(): Promise<void> {
    this.walFile = await this.segmentManager.rotate(this.walFile as WALFileImpl);
  }

  async flush(): Promise<void> {
    await (this.walFile as WALFileImpl).flush();
  }

  async sync(): Promise<void> {
    await this.flush();
  }

  async close(): Promise<void> {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }

    // Drain the append queue before flush+close so any in-flight appends
    // finish writing first. The tail is itself rejection-safe so we don't
    // need a try/catch here — but caller-visible rejections are still
    // surfaced through their original `append()` promises.
    await this.appendTail;

    await this.flush();
    await this.walFile.close();
  }

  private setupPeriodicSync(): void {
    if (this.config.syncInterval > 0) {
      this.syncTimer = setInterval(async () => {
        try {
          await this.sync();
           
        } catch (_error: unknown) {
          // Periodic sync failure is non-fatal — the next interval will retry.
        }
      }, this.config.syncInterval);
      this.syncTimer.unref(); // Allow process to exit if only sync timer is running
    }
  }

  // Additional utility methods
  async truncateBefore(lsn: number): Promise<void> {
    await this.walFile.truncate(lsn);

    // Update coordinator LSN if needed
    const lastLSN = await this.walFile.getLastLSN();
    if (lastLSN < this.coordinator.getCurrentLSN()) {
      (this.coordinator as WALCoordinatorImpl).resetLSN(lastLSN);
    }
  }

  getCurrentLSN(): number {
    return this.coordinator.getCurrentLSN();
  }
}
