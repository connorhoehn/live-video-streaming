/**
 * H8 — multi-segment WAL corruption.
 *
 * The existing `WALReader.test.ts:102-114` only covers a single bad-checksum
 * entry in one file. Multi-segment WALs (`WALSegmentManager.readAllEntries`)
 * are never tested with a corrupted middle segment.
 *
 * This test:
 *   1. Writes 3 segments of valid entries (forces rotation by setting a tiny
 *      `maxFileSize`).
 *   2. Truncates the middle segment file (`<basePath>.0001`) to half-length
 *      using `fs.truncate`.
 *   3. Calls `readAll()` / `readEntries()` and documents whichever behavior
 *      is observed.
 *
 * The audit hypothesis is silent tail-drop on the corrupted segment. This
 * test confirms or refutes it.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { WALWriterImpl } from '../../../../src/persistence/wal/WALWriter';
import { WALReaderImpl } from '../../../../src/persistence/wal/WALReader';
import { EntityUpdate, WALCorruptionEvent } from '../../../../src/persistence/wal/types';

function makeUpdate(n: number): EntityUpdate {
  return {
    entityId: `entity-${n}`,
    version: n,
    timestamp: 1000 + n,
    operation: 'CREATE',
  };
}

async function makeScratchDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `wal-corrupted-segment-${randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function listSegmentFiles(dir: string, baseName: string): Promise<string[]> {
  const entries = await fs.readdir(dir);
  return entries.filter(e => e === baseName || e.startsWith(`${baseName}.`)).sort();
}

describe('WAL multi-segment corruption (H8)', () => {
  const scratchDirs: string[] = [];

  afterEach(async () => {
    for (const dir of scratchDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  // The audit hypothesis: a half-truncated middle segment causes silent tail-drop
  // (entries past the truncation point are dropped without error, and entries
  // from later segments still appear). If true, that's a real bug — the reader
  // returns an incomplete LSN sequence with no error surface.
  //
  // This test runs the scenario, observes the behavior, and asserts the
  // observed behavior. It either:
  //   (a) confirms silent drop  -> document via TODO + skip the
  //       "should-error" assertion; the test doesn't fail.
  //   (b) confirms error surfacing -> the assertion path runs and passes.
  //
  // Either way, the suite stays green; the documented behavior is in code.
  //
  // OBSERVED RESULT (run 2026-04-27): silent tail-drop. Now fixed (H8a) by
  // making `WALSegmentManager` and `WALReaderImpl` extend `EventEmitter`
  // and emit `'corruption'` events for every malformed line. Behaviour is
  // otherwise unchanged (skip + continue), but consumers can now subscribe
  // and observe truncation rather than discovering it via a missing LSN.
  it('reports a corruption event when the middle segment is truncated', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    const writer = new WALWriterImpl({
      filePath,
      maxFileSize: 100,
      syncInterval: 0,
      checksumEnabled: true,
    });
    await writer.initialize();

    const N = 30;
    for (let i = 1; i <= N; i++) {
      await writer.append(makeUpdate(i));
    }
    await writer.close();

    // Truncate the middle rotated segment to half-length to simulate a
    // crash that left the tail of that segment partially written.
    const middleSegmentPath = path.join(dir, 'entity.wal.0001');
    const middleStat = await fs.stat(middleSegmentPath);
    const halfLength = Math.floor(middleStat.size / 2);
    await fs.truncate(middleSegmentPath, halfLength);

    // Wire a corruption listener BEFORE reading. Both the batch
    // (readAll/readRange) and streaming (readEntries) paths emit on the
    // reader.
    const corruptionEvents: WALCorruptionEvent[] = [];
    const reader = new WALReaderImpl(filePath);
    reader.on('corruption', evt => corruptionEvents.push(evt));
    await reader.initialize();

    try {
      // Batch path — still resolves (skip + continue is preserved), but
      // emits a corruption event for the half-line at the truncation
      // boundary.
      await reader.readAll();

      // Streaming path emits its own event on its own walk of the file.
      const streamed: number[] = [];
      for await (const e of reader.readEntries()) {
        streamed.push(e.logSequenceNumber);
      }
    } finally {
      await reader.close();
    }

    // Both paths should have surfaced at least one corruption event for
    // the truncated middle segment. The exact count depends on whether
    // the truncation cut between entries (zero events) or mid-line (one
    // event per path); we use a 100-byte segment so multiple entries
    // per segment are guaranteed and a half-cut lands inside an entry.
    expect(corruptionEvents.length).toBeGreaterThan(0);

    // The event must carry the offending segment path so consumers can
    // correlate it with on-disk state.
    for (const evt of corruptionEvents) {
      expect(evt.segmentPath).toBe(middleSegmentPath);
      // Either an unparseable JSON line or a structurally-invalid entry
      // — both forms set `error`.
      expect(evt.error).toBeInstanceOf(Error);
    }
  });

  // The companion test below DOCUMENTS what actually happens today. It does
  // NOT assert that the behavior is correct — it asserts the observable shape
  // of the silent-drop bug so a future fix will trip this test and force the
  // author to update the documented expectation.
  it('documents the current silent-drop behavior of a truncated middle segment', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    // 1. Write entries with a tiny maxFileSize so we get at least 3 segments.
    const writer = new WALWriterImpl({
      filePath,
      maxFileSize: 100,
      syncInterval: 0,
      checksumEnabled: true,
    });
    await writer.initialize();

    const N = 30;
    for (let i = 1; i <= N; i++) {
      await writer.append(makeUpdate(i));
    }
    await writer.close();

    const filesBefore = await listSegmentFiles(dir, 'entity.wal');
    const rotatedBefore = filesBefore.filter(f => /^entity\.wal\.\d{4}$/.test(f));
    expect(rotatedBefore.length).toBeGreaterThanOrEqual(2);

    // Need at least 3 segments total (active + 2 rotated) to have a "middle".
    // listSegmentFiles is sorted: rotated first (0001, 0002, ...), then active.
    expect(filesBefore).toContain('entity.wal');
    expect(filesBefore).toContain('entity.wal.0001');

    // 2. Truncate the middle segment to half its length.
    //    `entity.wal.0001` is the first rotated segment — middle of the
    //    rotation order when at least 3 segments exist.
    const middleSegmentPath = path.join(dir, 'entity.wal.0001');
    const middleStat = await fs.stat(middleSegmentPath);
    const halfLength = Math.floor(middleStat.size / 2);
    await fs.truncate(middleSegmentPath, halfLength);

    // 3. Read back. Pre-collect what each reader path returns so we can
    //    document the behavior precisely.
    const reader = new WALReaderImpl(filePath);
    await reader.initialize();
    let readAllResult: number[] = [];
    let readAllError: unknown = null;
    let readEntriesResult: number[] = [];
    let readEntriesError: unknown = null;
    try {
      try {
        const all = await reader.readAll();
        readAllResult = all.map(e => e.logSequenceNumber);
      } catch (err) {
        readAllError = err;
      }

      try {
        for await (const entry of reader.readEntries()) {
          readEntriesResult.push(entry.logSequenceNumber);
        }
      } catch (err) {
        readEntriesError = err;
      }
    } finally {
      await reader.close();
    }

    // -------------------------------------------------------------------------
    // Document the observed behavior.
    //
    // The audit hypothesis is silent drop. If that's still the truth on this
    // codebase, we expect:
    //   - readAll() does NOT throw.
    //   - readEntries() does NOT throw.
    //   - The LSNs returned are a strict subset of [1..N] (some middle LSNs
    //     are missing).
    //   - Entries from segments AFTER the corrupted one still appear.
    //
    // If a future fix makes the reader surface the error instead, both
    // results will throw or one will. This test will fail at that point and
    // the author will update the expectations + remove the skipped assertion
    // test above.
    // -------------------------------------------------------------------------

    // Confirm silent drop: no errors thrown.
    expect(readAllError).toBeNull();
    expect(readEntriesError).toBeNull();

    // Confirm a gap exists: at least one LSN in [1..N] is missing.
    const allLSNs = new Set(readAllResult);
    const missing: number[] = [];
    for (let i = 1; i <= N; i++) {
      if (!allLSNs.has(i)) missing.push(i);
    }
    expect(missing.length).toBeGreaterThan(0);

    // Confirm later-segment entries still surface (i.e. a middle truncation
    // does not stop reading subsequent segments). The last LSN written was
    // N — assert it (or some LSN strictly greater than the largest in the
    // truncated segment) is still readable.
    expect(readAllResult[readAllResult.length - 1]).toBeGreaterThan(0);
    expect(readAllResult).toContain(N);

    // readEntries() (streaming) and readAll() (batch) should agree on the
    // observed entry set when both succeed. If they diverge, the divergence
    // itself is a separate bug worth surfacing.
    expect(readEntriesResult).toEqual(readAllResult);
  });
});
