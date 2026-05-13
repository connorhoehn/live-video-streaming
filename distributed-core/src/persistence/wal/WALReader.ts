import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { createInterface } from 'readline';
import { EventEmitter } from 'events';
import { WALReader, WALFile, WALEntry, WALCoordinator, WALCorruptionEvent } from './types';
import { WALFileImpl } from './WALFile';
import { WALCoordinatorImpl } from './WALCoordinator';
import { WALSegmentManager } from './WALSegmentManager';
import { FrameworkLogger } from '../../common/logger';

/**
 * H8a (audit 2026-04-27 §8) — `WALReaderImpl` extends `EventEmitter` and
 * forwards `'corruption'` events from the underlying `WALSegmentManager`,
 * plus emits its own when the streaming `readEntries()` path hits a
 * malformed line. New optional export: `WALCorruptionEvent` (re-exported
 * from `./types`) — needed by consumers wiring listeners.
 */
export class WALReaderImpl extends EventEmitter implements WALReader {
  private walFile: WALFile;
  private filePath: string;
  private segmentManager: WALSegmentManager;
  private coordinator: WALCoordinator;
  private logger: FrameworkLogger;

  constructor(filePath: string) {
    super();
    this.filePath = filePath;
    this.walFile = new WALFileImpl(filePath);
    this.segmentManager = new WALSegmentManager(filePath);
    this.coordinator = new WALCoordinatorImpl();
    this.logger = new FrameworkLogger({ enableFrameworkLogs: true });

    // Forward corruption events from the segment manager — readAll()/
    // readFrom() / readRange() all read via the segment manager, so
    // every malformed line that path observes shows up here too.
    this.segmentManager.on('corruption', (evt: WALCorruptionEvent) => {
      this.emit('corruption', evt);
    });
  }

  async initialize(): Promise<void> {
    await (this.walFile as WALFileImpl).open();
  }

  async *readFrom(logSequenceNumber: number): AsyncIterableIterator<WALEntry> {
    // Iterate every segment (rotated + active) in LSN order.  An append-only
    // WAL guarantees on-disk order matches LSN order within a segment, and
    // the segment manager returns segments oldest-first.
    const entries = await this.segmentManager.readAllEntries(logSequenceNumber);

    for (const entry of entries) {
      // Validate entry if coordinator supports it
      if (!this.coordinator.validateEntry(entry)) {
        this.logger.warn(`[WALReader] Invalid entry at LSN ${entry.logSequenceNumber}, skipping`);
        continue;
      }

      yield entry;
    }
  }

  /**
   * Streaming reader: yields validated WAL entries one at a time, reading the
   * underlying file line-by-line. Memory cost is O(1) regardless of WAL size.
   *
   * Entries are yielded in on-disk order, which for an append-only WAL is also
   * LSN order. Optional bounds let callers narrow the range without first
   * collecting via readRange().
   *
   * Falls back to yielding nothing when the file is missing (matching the
   * readAll() behavior). Malformed lines emit a `'corruption'` event (H8a)
   * and are then skipped — same shape as the segment-manager batch path.
   *
   * Iterates across every segment (rotated + active) so a long-running
   * consumer that has triggered rotation still observes the full history.
   */
  async *readEntries(startLSN?: number, endLSN?: number): AsyncIterable<WALEntry> {
    const segmentPaths = await this.segmentManager.listSegmentPaths();

    // Fall back to the legacy single-file behaviour when no segments exist —
    // this preserves the "no file yet" semantics callers rely on.
    if (segmentPaths.length === 0) return;

    for (const segmentPath of segmentPaths) {
      try {
        await stat(segmentPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }

      const stream = createReadStream(segmentPath, { encoding: 'utf-8' });
      const rl = createInterface({ input: stream, crlfDelay: Infinity });

      try {
        for await (const rawLine of rl) {
          const line = rawLine.trim();
          if (!line) continue;

          let entry: WALEntry;
          try {
            entry = JSON.parse(line);
          } catch (parseError: unknown) {
            const evt: WALCorruptionEvent = {
              segmentPath,
              line,
              error:
                parseError instanceof Error
                  ? parseError
                  : new Error(String(parseError)),
            };
            this.emit('corruption', evt);
            continue;
          }

          if (
            typeof entry?.logSequenceNumber !== 'number' ||
            !Number.isFinite(entry.logSequenceNumber)
          ) {
            const rawLsn = (entry as unknown as Record<string, unknown> | null)?.logSequenceNumber;
            const evt: WALCorruptionEvent = {
              segmentPath,
              line,
              lsn: typeof rawLsn === 'number' ? rawLsn : undefined,
              error: new Error('WAL entry missing numeric logSequenceNumber'),
            };
            this.emit('corruption', evt);
            continue;
          }

          if (startLSN !== undefined && entry.logSequenceNumber < startLSN) continue;
          if (endLSN !== undefined && entry.logSequenceNumber > endLSN) continue;

          if (!this.coordinator.validateEntry(entry)) {
            this.logger.warn(`[WALReader] Invalid entry at LSN ${entry.logSequenceNumber}, filtering out`);
            continue;
          }

          yield entry;
        }
      } finally {
        rl.close();
        stream.destroy();
      }
    }
  }

  async readAll(): Promise<WALEntry[]> {
    // Aggregate entries across rotated + active segments in LSN order.
    const entries = await this.segmentManager.readAllEntries();

    // Filter out invalid entries
    return entries.filter(entry => {
      const isValid = this.coordinator.validateEntry(entry);
      if (!isValid) {
        this.logger.warn(`[WALReader] Invalid entry at LSN ${entry.logSequenceNumber}, filtering out`);
      }
      return isValid;
    });
  }

  async getLastSequenceNumber(): Promise<number> {
    // Walk every segment so the answer is correct after one or more rotations.
    return await this.segmentManager.getLastLSN();
  }

  async replay(handler: (entry: WALEntry) => Promise<void>): Promise<void> {
    const entries = await this.readAll();

    this.logger.framework(`[WALReader] Replaying ${entries.length} entries`);

    let processed = 0;
    let errors = 0;

    for (const entry of entries) {
      try {
        await handler(entry);
        processed++;
      } catch (error: unknown) {
        errors++;
        this.logger.error(`[WALReader] Failed to replay entry at LSN ${entry.logSequenceNumber}:`, error);

        // Continue with next entry rather than failing completely
        // This allows partial recovery in case of corrupted entries
      }
    }

    this.logger.framework(`[WALReader] Replay completed: ${processed} processed, ${errors} errors`);

    if (errors > 0) {
      this.logger.warn(`[WALReader] ${errors} entries failed during replay - check logs for details`);
    }
  }

  async readRange(startLSN: number, endLSN: number): Promise<WALEntry[]> {
    return await this.segmentManager.readAllEntries(startLSN, endLSN);
  }

  async getEntryCount(): Promise<number> {
    const entries = await this.readAll();
    return entries.length;
  }

  async close(): Promise<void> {
    await this.walFile.close();
  }
}
