import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { WALWriterImpl } from '../../../src/persistence/wal/WALWriter';
import { WALReaderImpl } from '../../../src/persistence/wal/WALReader';
import {
  WALSegmentManager,
  formatSegmentSuffix,
} from '../../../src/persistence/wal/WALSegmentManager';
import { EntityUpdate } from '../../../src/persistence/wal/types';

/**
 * DC-3.3 step 2 — segment rotation.
 *
 * These tests exercise the real filesystem (no mocks).  Each test gets its
 * own scratch directory so concurrent runs do not interfere.
 */

function makeUpdate(n: number): EntityUpdate {
  return {
    entityId: `entity-${n}`,
    version: n,
    timestamp: 1000 + n,
    operation: 'CREATE',
  };
}

async function makeScratchDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `wal-rotation-${randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function listSegmentFiles(dir: string, baseName: string): Promise<string[]> {
  const entries = await fs.readdir(dir);
  return entries.filter(e => e === baseName || e.startsWith(`${baseName}.`)).sort();
}

describe('WAL segment rotation (DC-3.3)', () => {
  const scratchDirs: string[] = [];

  afterEach(async () => {
    for (const dir of scratchDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test('rotation happens when active segment exceeds maxFileSize', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    // 200 bytes — small enough that any single entry overshoots within a
    // handful of appends.  syncInterval=0 disables the periodic timer so the
    // test doesn't leak a handle.
    const writer = new WALWriterImpl({
      filePath,
      maxFileSize: 200,
      syncInterval: 0,
      checksumEnabled: true,
    });
    await writer.initialize();

    // Append more than enough bytes to force at least one rotation.
    for (let i = 1; i <= 10; i++) {
      await writer.append(makeUpdate(i));
    }
    await writer.close();

    // We should now have at least one rotated segment alongside the active.
    const files = await listSegmentFiles(dir, 'entity.wal');
    const rotated = files.filter(f => /^entity\.wal\.\d{4}$/.test(f));
    expect(rotated.length).toBeGreaterThanOrEqual(1);
    // The first rotation must be 0001 (zero-padded 4-digit suffix).
    expect(rotated[0]).toBe('entity.wal.0001');
    // The active segment is still present.
    expect(files).toContain('entity.wal');
  });

  test('append never throws "WAL file size limit exceeded"', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    const writer = new WALWriterImpl({
      filePath,
      maxFileSize: 100,
      syncInterval: 0,
    });
    await writer.initialize();

    // Drive far past the size limit without a throw.
    for (let i = 1; i <= 50; i++) {
      await expect(writer.append(makeUpdate(i))).resolves.toBeGreaterThan(0);
    }
    await writer.close();
  });

  test('reader sees entries from all segments in LSN order', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    const writer = new WALWriterImpl({
      filePath,
      maxFileSize: 250,
      syncInterval: 0,
    });
    await writer.initialize();

    const N = 20;
    for (let i = 1; i <= N; i++) {
      await writer.append(makeUpdate(i));
    }
    await writer.close();

    // Sanity check — at least one rotation must have happened or the test
    // is not actually exercising the multi-segment path.
    const files = await listSegmentFiles(dir, 'entity.wal');
    expect(files.filter(f => f !== 'entity.wal').length).toBeGreaterThanOrEqual(1);

    const reader = new WALReaderImpl(filePath);
    await reader.initialize();
    try {
      const all = await reader.readAll();
      expect(all.map(e => e.logSequenceNumber)).toEqual(
        Array.from({ length: N }, (_, i) => i + 1),
      );
    } finally {
      await reader.close();
    }
  });

  test('multiple rotations produce monotonically increasing zero-padded suffixes', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    // Small limit forces several rotations across this many appends.
    const writer = new WALWriterImpl({
      filePath,
      maxFileSize: 100,
      syncInterval: 0,
    });
    await writer.initialize();

    for (let i = 1; i <= 30; i++) {
      await writer.append(makeUpdate(i));
    }
    await writer.close();

    const files = await listSegmentFiles(dir, 'entity.wal');
    const rotated = files
      .filter(f => /^entity\.wal\.\d{4}$/.test(f))
      .sort();

    expect(rotated.length).toBeGreaterThanOrEqual(2);

    // Suffix numbering must start at 0001 and be contiguous.
    for (let i = 0; i < rotated.length; i++) {
      expect(rotated[i]).toBe(`entity.wal.${formatSegmentSuffix(i + 1)}`);
    }
  });

  test('segment numbering survives writer restart (stable across runs)', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    // First run — produce one rotation.
    {
      const writer = new WALWriterImpl({
        filePath,
        maxFileSize: 150,
        syncInterval: 0,
      });
      await writer.initialize();
      for (let i = 1; i <= 8; i++) {
        await writer.append(makeUpdate(i));
      }
      await writer.close();
    }

    const filesAfterFirstRun = await listSegmentFiles(dir, 'entity.wal');
    const rotatedAfterFirst = filesAfterFirstRun
      .filter(f => /^entity\.wal\.\d{4}$/.test(f))
      .sort();
    expect(rotatedAfterFirst.length).toBeGreaterThanOrEqual(1);
    const lastSuffix = parseInt(
      rotatedAfterFirst[rotatedAfterFirst.length - 1].split('.').pop()!,
      10,
    );

    // Second run — must not reuse an existing suffix and must not collide on
    // LSN with the first run's tail.
    {
      const writer = new WALWriterImpl({
        filePath,
        maxFileSize: 150,
        syncInterval: 0,
      });
      await writer.initialize();
      for (let i = 1; i <= 8; i++) {
        // entityId/version are arbitrary — what matters is more rotations.
        await writer.append(makeUpdate(100 + i));
      }
      await writer.close();
    }

    const filesAfterSecondRun = await listSegmentFiles(dir, 'entity.wal');
    const rotatedAfterSecond = filesAfterSecondRun
      .filter(f => /^entity\.wal\.\d{4}$/.test(f))
      .sort();

    // Strictly more rotated segments than after the first run.
    expect(rotatedAfterSecond.length).toBeGreaterThan(rotatedAfterFirst.length);

    // The new rotation suffixes must continue past the previous max.
    const newSuffixes = rotatedAfterSecond
      .map(f => parseInt(f.split('.').pop()!, 10))
      .filter(n => n > lastSuffix);
    expect(newSuffixes.length).toBeGreaterThanOrEqual(1);

    // LSNs across all segments must remain strictly increasing — i.e. the
    // restart correctly resumed the LSN counter rather than collided.
    const reader = new WALReaderImpl(filePath);
    await reader.initialize();
    try {
      const all = await reader.readAll();
      const lsns = all.map(e => e.logSequenceNumber);
      const sorted = [...lsns].sort((a, b) => a - b);
      expect(lsns).toEqual(sorted);
      expect(new Set(lsns).size).toBe(lsns.length); // no duplicates
    } finally {
      await reader.close();
    }
  });

  test('WALSegmentManager.getLastLSN spans rotated and active segments', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    const writer = new WALWriterImpl({
      filePath,
      maxFileSize: 120,
      syncInterval: 0,
    });
    await writer.initialize();

    let highest = 0;
    for (let i = 1; i <= 12; i++) {
      highest = await writer.append(makeUpdate(i));
    }
    await writer.close();

    const manager = new WALSegmentManager(filePath);
    expect(await manager.getLastLSN()).toBe(highest);
  });

  // ---------------------------------------------------------------------------
  // H9 — concurrent-append rotation race.
  //
  // Drives `Promise.all([...])` of many appends with a tiny `maxFileSize` so
  // every append is racing against the rotation rename. Asserts:
  //   1. Every append resolves to a unique LSN.
  //   2. The set of returned LSNs is contiguous (no gaps, no duplicates).
  //   3. Reading every segment back surfaces the same N entries.
  //
  // If rotation is not safe under concurrency, the most likely failure modes
  // are LSN duplicates (two appends got the same LSN) or LSN gaps (an append
  // resolved with an LSN whose entry was lost during rotation).
  // ---------------------------------------------------------------------------

  test('handles concurrent appends across the rotation boundary', async () => {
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

    const N = 50;

    // All appends fired without awaiting so they overlap. Each entry's
    // entityId payload is padded so the serialised line is large enough to
    // cross the 100-byte limit within a handful of writes — that maximises
    // the number of rotations the test exercises.
    const PAD = 'x'.repeat(40);
    const padded = (n: number): EntityUpdate => ({
      entityId: `entity-${n}-${PAD}`,
      version: n,
      timestamp: 1000 + n,
      operation: 'CREATE',
    });

    const lsns = await Promise.all(
      Array.from({ length: N }, (_, i) => writer.append(padded(i + 1))),
    );
    await writer.close();

    // 1. Unique.
    expect(new Set(lsns).size).toBe(N);

    // 2. Contiguous. Sort and assert [1..N].
    const sorted = [...lsns].sort((a, b) => a - b);
    expect(sorted).toEqual(Array.from({ length: N }, (_, i) => i + 1));

    // H9a (audit 2026-04-27 §8) — appends are now serialized through an
    // internal queue inside `WALWriter`, so each append observes the
    // post-flush size and the rotation gate `getSize() > maxFileSize`
    // trips correctly even under `Promise.all`. We can therefore make a
    // hard assertion that rotations happened.
    //
    // Each padded entry serialises to roughly: a 40-char `xxxxxxxx...`
    // entityId + the surrounding JSON (`{"entityId":"entity-N-...",
    // "version":N,"timestamp":...,"operation":"CREATE"}` plus the
    // terminating newline). Conservatively, each line is well over
    // 100 bytes, so 50 such lines produce a total payload of >5000
    // bytes against a 100-byte segment cap. We expect one rotation
    // per ~one entry once the cap is honoured — i.e. a substantial
    // number of rotated segments.
    const files = await listSegmentFiles(dir, 'entity.wal');
    const rotated = files.filter(f => /^entity\.wal\.\d{4}$/.test(f));

    // Each padded entry serialises to >100 bytes (40-byte pad + JSON
    // envelope), so the very first append already pushes the active
    // segment past the 100-byte cap. Every subsequent append sees the
    // post-flush size and rotates. We therefore expect ~one rotation
    // per write — the floor is N-1 rotated segments. Pre-H9a this
    // race-prone path produced 1 rotated segment max because all 50
    // appends raced past `getSize()` before any flush.
    //
    // We size the assertion off N to make the relationship to the
    // payload explicit (the audit guidance: "verify segment count >=
    // expected based on payload sizing"). A small slack accounts for
    // the very first write happening into an empty file (whose initial
    // getSize() is 0, so no rotation precedes it).
    const expectedRotatedFloor = N - 2;
    expect(rotated.length).toBeGreaterThanOrEqual(expectedRotatedFloor);
    // active + rotated together — same lower bound + 1 for the active
    // segment that's always present.
    expect(files.length).toBeGreaterThanOrEqual(expectedRotatedFloor + 1);

    // 3. Reading back returns all N entries with the same LSN set. Note the
    //    reader returns entries in LSN order across segments, so the LSNs
    //    must be exactly [1..N].
    const reader = new WALReaderImpl(filePath);
    await reader.initialize();
    try {
      const all = await reader.readAll();
      const readLSNs = all.map(e => e.logSequenceNumber);
      expect(readLSNs).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    } finally {
      await reader.close();
    }
  });

  test('readFrom and readEntries(stream) iterate across segments', async () => {
    const dir = await makeScratchDir();
    scratchDirs.push(dir);
    const filePath = path.join(dir, 'entity.wal');

    const writer = new WALWriterImpl({
      filePath,
      maxFileSize: 200,
      syncInterval: 0,
    });
    await writer.initialize();
    for (let i = 1; i <= 15; i++) {
      await writer.append(makeUpdate(i));
    }
    await writer.close();

    const reader = new WALReaderImpl(filePath);
    await reader.initialize();
    try {
      // readFrom is an async iterator — collect.
      const fromFive: number[] = [];
      for await (const entry of reader.readFrom(5)) {
        fromFive.push(entry.logSequenceNumber);
      }
      expect(fromFive).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

      // Streaming reader should also see every entry across segments.
      const streamed: number[] = [];
      for await (const entry of reader.readEntries()) {
        streamed.push(entry.logSequenceNumber);
      }
      expect(streamed).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    } finally {
      await reader.close();
    }
  });
});
