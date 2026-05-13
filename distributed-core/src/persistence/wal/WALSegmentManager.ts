import fs from 'fs/promises';
import path from 'path';
import { EventEmitter } from 'events';
import { WALEntry, WALCorruptionEvent } from './types';
import { WALFileImpl } from './WALFile';

/**
 * Width of the zero-padded segment suffix.  Segments are named
 * `<basePath>.0001`, `<basePath>.0002`, ... up to `9999`.  The current
 * (active) segment lives at `<basePath>` with no suffix and becomes
 * `<basePath>.NNNN` on rotation.
 */
export const SEGMENT_SUFFIX_WIDTH = 4;

/**
 * Matches `<basePath>.<digits>` where digits are exactly SEGMENT_SUFFIX_WIDTH.
 * Used by enumeration to discover rotated segments alongside the active file.
 */
const ROTATED_SUFFIX_RE = new RegExp(`^\\.(\\d{${SEGMENT_SUFFIX_WIDTH}})$`);

/**
 * Format a numeric segment index as the zero-padded suffix used on disk.
 * Exposed for tests that want to construct segment paths deterministically.
 */
export function formatSegmentSuffix(n: number): string {
  return n.toString().padStart(SEGMENT_SUFFIX_WIDTH, '0');
}

/**
 * Manages the on-disk layout of a multi-segment WAL.
 *
 *   <basePath>          — active segment (always present once initialized)
 *   <basePath>.0001     — oldest rotated segment
 *   <basePath>.0002     — next rotated segment
 *   ...
 *
 * Rotation is triggered by the writer when the active segment exceeds the
 * configured size.  The rename `<basePath> -> <basePath>.NNNN` is atomic on
 * a POSIX filesystem; the writer then opens a fresh active segment.
 *
 * Reader iteration order is oldest-rotated-first, then active — which is
 * also LSN order for an append-only WAL.
 *
 * H8a (audit 2026-04-27 §8) — extends EventEmitter so consumers can observe
 * `'corruption'` events when malformed entries are skipped during reads.
 * Picked Option A (additive EventEmitter) so existing call sites that read
 * via the standard `readAll()` / `readEntries()` shape (notably EventBus)
 * keep working unchanged. New optional export: `WALCorruptionEvent`
 * (consumers wiring listeners need the event payload type).
 */
export class WALSegmentManager extends EventEmitter {
  private readonly basePath: string;
  private readonly dir: string;
  private readonly baseName: string;

  constructor(basePath: string) {
    super();
    this.basePath = basePath;
    this.dir = path.dirname(basePath);
    this.baseName = path.basename(basePath);
  }

  /**
   * Returns all segment paths in LSN order: rotated segments by ascending
   * suffix number, followed by the active segment if it exists.  Missing
   * directory or missing active segment are both tolerated and produce
   * a (possibly empty) sorted list of whichever segments do exist.
   */
  async listSegmentPaths(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.dir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    const rotated: { num: number; filePath: string }[] = [];
    let activeExists = false;

    for (const entry of entries) {
      if (entry === this.baseName) {
        activeExists = true;
        continue;
      }
      if (!entry.startsWith(`${this.baseName}.`)) continue;
      const suffix = entry.slice(this.baseName.length);
      const m = ROTATED_SUFFIX_RE.exec(suffix);
      if (!m) continue; // ignore .tmp, .pid.tmp, etc.
      rotated.push({ num: parseInt(m[1]!, 10), filePath: path.join(this.dir, entry) });
    }

    rotated.sort((a, b) => a.num - b.num);

    const result = rotated.map(r => r.filePath);
    if (activeExists) result.push(this.basePath);
    return result;
  }

  /**
   * Returns the next available rotation suffix number — i.e. one greater
   * than the highest existing rotated segment, or 1 if no rotations have
   * happened yet.  Stable across crashes because it's derived from the
   * directory listing, not in-memory state.
   */
  async nextRotationNumber(): Promise<number> {
    const paths = await this.listSegmentPaths();
    let max = 0;
    for (const p of paths) {
      if (p === this.basePath) continue;
      const suffix = path.basename(p).slice(this.baseName.length);
      const m = ROTATED_SUFFIX_RE.exec(suffix);
      if (!m) continue;
      const n = parseInt(m[1]!, 10);
      if (n > max) max = n;
    }
    return max + 1;
  }

  /**
   * Rotate the active segment.  Closes the supplied live WALFile, renames
   * `<basePath>` -> `<basePath>.NNNN` (atomic), then opens a brand-new
   * active segment in place and returns it.  fsyncs the parent directory
   * after the rename so the new directory entry is durable.
   *
   * Caller is responsible for using the returned WALFile for subsequent
   * appends — the input file handle is closed and must not be reused.
   */
  async rotate(activeFile: WALFileImpl): Promise<WALFileImpl> {
    // Make sure all buffered writes are durable before the rename — otherwise
    // the rotated segment could be missing the tail entries.
    await activeFile.flush();
    await activeFile.close();

    const num = await this.nextRotationNumber();
    const rotatedPath = `${this.basePath}.${formatSegmentSuffix(num)}`;

    // Atomic on a POSIX filesystem (same directory rename).
    await fs.rename(this.basePath, rotatedPath);

    // Best-effort dir fsync so the rename survives a crash.  Some filesystems
    // do not support fsyncing a directory fd; treat as advisory.
    const dirHandle = await fs.open(this.dir, 'r').catch((_err: unknown) => null);
    if (dirHandle) {
      try {
        await dirHandle.sync();
      } catch {
        // advisory only
      } finally {
        await dirHandle.close().catch((_err: unknown) => { /* Best-effort: dir handle close */ });
      }
    }

    const fresh = new WALFileImpl(this.basePath);
    await fresh.open();
    return fresh;
  }

  /**
   * Returns the highest LSN observed across every segment (rotated + active).
   * Used by the writer at startup to resume the LSN counter without
   * colliding with already-persisted entries.  Returns 0 if no entries
   * exist anywhere on disk.
   */
  async getLastLSN(): Promise<number> {
    const paths = await this.listSegmentPaths();
    let max = 0;
    for (const p of paths) {
      const file = new WALFileImpl(p);
      await file.open();
      try {
        const lsn = await file.getLastLSN();
        if (lsn > max) max = lsn;
      } finally {
        await file.close();
      }
    }
    return max;
  }

  /**
   * Read entries across all segments, in LSN order.  Optional bounds let
   * callers narrow the range; segments are iterated oldest-first.
   *
   * Malformed lines emit a `'corruption'` event (H8a) instead of being
   * silently skipped — see `WALCorruptionEvent` for the payload shape.
   * Behaviour is otherwise unchanged: we still skip the bad line and
   * continue reading, both within the segment and into subsequent
   * segments. Consumers that want hard failure should listen on
   * `'corruption'` and react accordingly.
   */
  async readAllEntries(startLSN?: number, endLSN?: number): Promise<WALEntry[]> {
    const paths = await this.listSegmentPaths();
    const out: WALEntry[] = [];
    for (const p of paths) {
      const segmentEntries = await this.readSegmentEntries(p, startLSN, endLSN);
      out.push(...segmentEntries);
    }
    return out.sort((a, b) => a.logSequenceNumber - b.logSequenceNumber);
  }

  /**
   * Parse one segment file into entries, emitting `'corruption'` for any
   * malformed line. Pulled out of `readAllEntries` so the parsing knows
   * the segment path it's emitting for. Returns [] for ENOENT.
   */
  private async readSegmentEntries(
    segmentPath: string,
    startLSN?: number,
    endLSN?: number,
  ): Promise<WALEntry[]> {
    let content: string;
    try {
      content = await fs.readFile(segmentPath, 'utf-8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    const entries: WALEntry[] = [];
    // Splitting on newline preserves a possibly-incomplete final line
    // (the half-truncation case from H8a). Empty lines are filtered as
    // before; a non-empty line that fails JSON.parse is the corruption
    // signal we now surface.
    const lines = content.split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      let entry: WALEntry;
      try {
        entry = JSON.parse(line) as WALEntry;
      } catch (parseError: unknown) {
        const evt: WALCorruptionEvent = {
          segmentPath,
          line,
          error: parseError instanceof Error ? parseError : new Error(String(parseError)),
        };
        this.emit('corruption', evt);
        continue;
      }

      if (
        typeof entry?.logSequenceNumber !== 'number' ||
        !Number.isFinite(entry.logSequenceNumber)
      ) {
        // Parseable JSON but not a valid WALEntry — still corruption.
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

      entries.push(entry);
    }
    return entries.sort((a, b) => a.logSequenceNumber - b.logSequenceNumber);
  }
}
