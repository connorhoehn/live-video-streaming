import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import {
  WALSegmentManager,
  formatSegmentSuffix,
  SEGMENT_SUFFIX_WIDTH,
} from '../../../../src/persistence/wal/WALSegmentManager';
import { WALFileImpl } from '../../../../src/persistence/wal/WALFile';
import { WALCorruptionEvent, WALEntry } from '../../../../src/persistence/wal/types';

function entryLine(lsn: number): string {
  const e: Partial<WALEntry> = { logSequenceNumber: lsn, timestamp: lsn, data: {} as WALEntry['data'] };
  return JSON.stringify(e) + '\n';
}

function makeEntry(lsn: number): WALEntry {
  return { logSequenceNumber: lsn, timestamp: lsn, data: {} as WALEntry['data'] };
}

async function makeTempDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `wal-segmgr-test-${randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

describe('WALSegmentManager — uncovered branches', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await makeTempDir();
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // listSegmentPaths(): non-ENOENT readdir error propagates (line 75)
  //
  // Strategy: make `dir` a regular file so readdir(dir) fails with ENOTDIR.
  // -------------------------------------------------------------------------
  it('listSegmentPaths() rethrows non-ENOENT readdir errors', async () => {
    // Create a file where the WAL directory should be
    const dirAsFile = path.join(testDir, 'waldir');
    await fs.writeFile(dirAsFile, 'not-a-directory');
    // basePath inside that "directory" → dir = dirAsFile (a file, not dir)
    const mgr = new WALSegmentManager(path.join(dirAsFile, 'wal'));
    await expect(mgr.listSegmentPaths()).rejects.toThrow();
  });

  // -------------------------------------------------------------------------
  // readSegmentEntries (via readAllEntries): non-ENOENT readFile error (lines 216-217)
  //
  // Strategy: create a rotated segment path as a DIRECTORY so readFile(path)
  // fails with EISDIR (not ENOENT).
  // -------------------------------------------------------------------------
  it('readAllEntries() rethrows non-ENOENT readFile errors', async () => {
    const walPath = path.join(testDir, 'wal');
    // Create 'wal.0001' as a directory so readFile('wal.0001') throws EISDIR
    const rotatedDir = path.join(testDir, 'wal.0001');
    await fs.mkdir(rotatedDir, { recursive: true });

    const mgr = new WALSegmentManager(walPath);
    await expect(mgr.readAllEntries()).rejects.toThrow();
  });

  // -------------------------------------------------------------------------
  // Valid JSON but invalid WALEntry → "missing numeric logSequenceNumber" block
  //
  // Istanbul tracks two branches inside this block:
  //   lsn: typeof rawLsn === 'number' ? rawLsn : undefined
  //   - FALSE: rawLsn is not a number (e.g. string) → lsn: undefined
  //   - TRUE:  rawLsn is a number but !isFinite     → lsn: the value (Infinity)
  // -------------------------------------------------------------------------

  it('emits corruption event with lsn=undefined when logSequenceNumber is a string', async () => {
    const walPath = path.join(testDir, 'wal');
    // logSequenceNumber is a string → rawLsn is a string → typeof !== 'number' → lsn: undefined
    await fs.writeFile(walPath, JSON.stringify({ logSequenceNumber: 'bad', timestamp: 1, data: {} }) + '\n');

    const mgr = new WALSegmentManager(walPath);
    const events: WALCorruptionEvent[] = [];
    mgr.on('corruption', (evt: WALCorruptionEvent) => events.push(evt));

    const entries = await mgr.readAllEntries();
    expect(entries).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0].lsn).toBeUndefined();
    expect(events[0].error?.message).toContain('logSequenceNumber');
  });

  it('emits corruption event with numeric lsn when logSequenceNumber overflows to Infinity', async () => {
    const walPath = path.join(testDir, 'wal');
    // 1e309 > MAX_FLOAT64 → JSON.parse gives Infinity (typeof === 'number', !isFinite)
    // → enters the invalid-WALEntry block → ternary TRUE branch → lsn: Infinity
    await fs.writeFile(walPath, '{"logSequenceNumber":1e309,"timestamp":1,"data":{}}\n');

    const mgr = new WALSegmentManager(walPath);
    const events: WALCorruptionEvent[] = [];
    mgr.on('corruption', (evt: WALCorruptionEvent) => events.push(evt));

    const entries = await mgr.readAllEntries();
    expect(entries).toHaveLength(0);
    expect(events).toHaveLength(1);
    // rawLsn is Infinity (a number) → ternary true branch → lsn is set
    expect(typeof events[0].lsn).toBe('number');
    expect(events[0].error?.message).toContain('logSequenceNumber');
  });

  // -------------------------------------------------------------------------
  // JSON.parse SyntaxError → corruption event (lines 234-240, the parseError catch)
  // -------------------------------------------------------------------------
  it('emits corruption event when a line is not valid JSON', async () => {
    const walPath = path.join(testDir, 'wal');
    // First line is valid JSON; second line is unparseable garbage; third line valid.
    // We expect 2 entries returned and 1 corruption event for the middle line.
    const content = entryLine(1) + 'not-valid-json{\n' + entryLine(2);
    await fs.writeFile(walPath, content);

    const mgr = new WALSegmentManager(walPath);
    const events: WALCorruptionEvent[] = [];
    mgr.on('corruption', (evt: WALCorruptionEvent) => events.push(evt));

    const entries = await mgr.readAllEntries();
    expect(entries).toHaveLength(2);
    expect(entries.map(e => e.logSequenceNumber)).toEqual([1, 2]);
    expect(events).toHaveLength(1);
    expect(events[0].segmentPath).toBe(walPath);
    expect(events[0].line).toBe('not-valid-json{');
    // JSON.parse throws SyntaxError → instanceof Error TRUE branch → error preserved
    expect(events[0].error).toBeInstanceOf(SyntaxError);
  });

  // -------------------------------------------------------------------------
  // LSN range filter — startLSN drops entries below the bound (line 259)
  // -------------------------------------------------------------------------
  it('readAllEntries(startLSN) skips entries with LSN < startLSN', async () => {
    const walPath = path.join(testDir, 'wal');
    await fs.writeFile(walPath, entryLine(1) + entryLine(5) + entryLine(10));

    const mgr = new WALSegmentManager(walPath);
    const entries = await mgr.readAllEntries(5);
    expect(entries.map(e => e.logSequenceNumber)).toEqual([5, 10]);
  });

  // -------------------------------------------------------------------------
  // LSN range filter — endLSN drops entries above the bound (line 260)
  // -------------------------------------------------------------------------
  it('readAllEntries(undefined, endLSN) skips entries with LSN > endLSN', async () => {
    const walPath = path.join(testDir, 'wal');
    await fs.writeFile(walPath, entryLine(1) + entryLine(5) + entryLine(10));

    const mgr = new WALSegmentManager(walPath);
    const entries = await mgr.readAllEntries(undefined, 5);
    expect(entries.map(e => e.logSequenceNumber)).toEqual([1, 5]);
  });

  // -------------------------------------------------------------------------
  // formatSegmentSuffix exported helper (line 26)
  // -------------------------------------------------------------------------
  it('formatSegmentSuffix zero-pads to SEGMENT_SUFFIX_WIDTH', () => {
    expect(SEGMENT_SUFFIX_WIDTH).toBe(4);
    expect(formatSegmentSuffix(1)).toBe('0001');
    expect(formatSegmentSuffix(42)).toBe('0042');
    expect(formatSegmentSuffix(9999)).toBe('9999');
    // Wider numbers are not truncated; padStart leaves them as-is.
    expect(formatSegmentSuffix(12345)).toBe('12345');
  });

  // -------------------------------------------------------------------------
  // nextRotationNumber — empty directory → 1 (lines 107-117)
  // -------------------------------------------------------------------------
  it('nextRotationNumber returns 1 when no rotated segments exist', async () => {
    const walPath = path.join(testDir, 'wal');
    const mgr = new WALSegmentManager(walPath);
    expect(await mgr.nextRotationNumber()).toBe(1);
  });

  // -------------------------------------------------------------------------
  // nextRotationNumber — picks max suffix + 1 (lines 107-117)
  // -------------------------------------------------------------------------
  it('nextRotationNumber returns max(rotated) + 1 when rotations exist', async () => {
    const walPath = path.join(testDir, 'wal');
    // Pre-create the active segment + two rotated segments out of numeric order
    // to confirm the manager picks max(suffix), not directory order.
    await fs.writeFile(walPath, '');
    await fs.writeFile(`${walPath}.0003`, '');
    await fs.writeFile(`${walPath}.0001`, '');
    // A non-matching sibling in the same dir must be ignored.
    await fs.writeFile(`${walPath}.tmp`, '');

    const mgr = new WALSegmentManager(walPath);
    expect(await mgr.nextRotationNumber()).toBe(4);
  });

  // -------------------------------------------------------------------------
  // getLastLSN — empty (no segments) → 0 (lines 165-178)
  // -------------------------------------------------------------------------
  it('getLastLSN returns 0 when no segments exist on disk', async () => {
    const walPath = path.join(testDir, 'wal');
    const mgr = new WALSegmentManager(walPath);
    expect(await mgr.getLastLSN()).toBe(0);
  });

  // -------------------------------------------------------------------------
  // getLastLSN — aggregates across rotated + active segments (lines 165-178)
  // -------------------------------------------------------------------------
  it('getLastLSN aggregates the highest LSN across all segments', async () => {
    const walPath = path.join(testDir, 'wal');
    // Highest LSN lives in the rotated segment, not the active one — so a
    // naive "active only" implementation would return 7 instead of 42.
    await fs.writeFile(`${walPath}.0001`, entryLine(7) + entryLine(42));
    await fs.writeFile(walPath, entryLine(3));

    const mgr = new WALSegmentManager(walPath);
    expect(await mgr.getLastLSN()).toBe(42);
  });

  // -------------------------------------------------------------------------
  // rotate() happy path (lines 129-156): the supplied active file is closed,
  // the rotated suffix has the original entries, the returned WALFile is
  // open + accepts new appends.
  // -------------------------------------------------------------------------
  it('rotate() renames active to .0001 and returns a fresh writable WALFile', async () => {
    const walPath = path.join(testDir, 'wal');
    const active = new WALFileImpl(walPath);
    await active.open();
    await active.append(makeEntry(1));
    await active.append(makeEntry(2));

    const mgr = new WALSegmentManager(walPath);
    const fresh = await mgr.rotate(active);

    // Rotated segment contains the pre-rotation entries.
    const rotatedContent = await fs.readFile(`${walPath}.0001`, 'utf-8');
    const rotatedLines = rotatedContent.split('\n').filter(l => l.trim());
    expect(rotatedLines).toHaveLength(2);
    expect(JSON.parse(rotatedLines[0]!).logSequenceNumber).toBe(1);
    expect(JSON.parse(rotatedLines[1]!).logSequenceNumber).toBe(2);

    // New active segment exists at the original path and is empty.
    const activeStat = await fs.stat(walPath);
    expect(activeStat.size).toBe(0);

    // Returned WALFile is open + accepts new appends; aggregate getLastLSN()
    // still sees the highest LSN across both segments.
    await fresh.append(makeEntry(3));
    await fresh.flush();
    expect(await mgr.getLastLSN()).toBe(3);
    await fresh.close();
  });

  // -------------------------------------------------------------------------
  // Sequential rotations: nextRotationNumber advances through the suffixes
  // (lines 129-156 + the suffix derivation in 135).
  // -------------------------------------------------------------------------
  it('rotate() twice produces .0001 and .0002 with the right contents', async () => {
    const walPath = path.join(testDir, 'wal');
    const mgr = new WALSegmentManager(walPath);

    // First rotation: entries 1, 2 → wal.0001
    let active = new WALFileImpl(walPath);
    await active.open();
    await active.append(makeEntry(1));
    await active.append(makeEntry(2));
    active = await mgr.rotate(active);

    // Second rotation: entries 3, 4 → wal.0002
    await active.append(makeEntry(3));
    await active.append(makeEntry(4));
    active = await mgr.rotate(active);
    await active.close();

    // Check both rotated suffixes exist with the right entries.
    const seg1 = (await fs.readFile(`${walPath}.0001`, 'utf-8'))
      .split('\n').filter(l => l.trim()).map(l => JSON.parse(l).logSequenceNumber);
    const seg2 = (await fs.readFile(`${walPath}.0002`, 'utf-8'))
      .split('\n').filter(l => l.trim()).map(l => JSON.parse(l).logSequenceNumber);
    expect(seg1).toEqual([1, 2]);
    expect(seg2).toEqual([3, 4]);

    // Manager-level enumeration sees both rotated + the new empty active.
    const segments = await mgr.listSegmentPaths();
    expect(segments).toEqual([
      `${walPath}.0001`,
      `${walPath}.0002`,
      walPath,
    ]);
    expect(await mgr.nextRotationNumber()).toBe(3);
  });
});
