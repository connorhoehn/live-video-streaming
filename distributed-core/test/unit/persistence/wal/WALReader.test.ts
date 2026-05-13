import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as crypto from 'crypto';
import { randomUUID } from 'crypto';
import { WALReaderImpl } from '../../../../src/persistence/wal/WALReader';
import { WALFileImpl } from '../../../../src/persistence/wal/WALFile';
import { WALEntry, EntityUpdate } from '../../../../src/persistence/wal/types';

// NB: this test exercises WALReader against the real filesystem.  Following
// DC-3.3 the reader spans multiple segments via WALSegmentManager which
// reads directory listings from disk, so the previous WALFile mock-based
// approach no longer reflects realistic behaviour.

function tempPath(): string {
  return path.join(os.tmpdir(), `wal-reader-${randomUUID()}.wal`);
}

function makeUpdate(lsn: number): EntityUpdate {
  return {
    entityId: `entity-${lsn}`,
    version: lsn,
    timestamp: 1000 + lsn,
    operation: 'CREATE',
  };
}

function makeWALEntry(lsn: number, overrides: Partial<WALEntry> = {}): WALEntry {
  const update = makeUpdate(lsn);
  const checksum = crypto.createHash('sha256').update(JSON.stringify(update)).digest('hex');
  return {
    logSequenceNumber: lsn,
    timestamp: 1000 + lsn,
    data: update,
    checksum,
    ...overrides,
  };
}

async function writeEntriesTo(filePath: string, entries: WALEntry[]): Promise<void> {
  const file = new WALFileImpl(filePath);
  await file.open();
  try {
    for (const entry of entries) {
      await file.append(entry);
    }
  } finally {
    await file.close();
  }
}

describe('WALReaderImpl', () => {
  const created: string[] = [];

  afterEach(async () => {
    for (const p of created.splice(0)) {
      // Clean up the active file plus any rotated segments next to it.
      const dir = path.dirname(p);
      const base = path.basename(p);
      try {
        const entries = await fs.readdir(dir);
        await Promise.all(
          entries
            .filter(e => e === base || e.startsWith(`${base}.`))
            .map(e => fs.unlink(path.join(dir, e)).catch(() => undefined)),
        );
      } catch {
        /* dir may not exist */
      }
    }
  });

  describe('constructor', () => {
    test('should instantiate without error given a file path', () => {
      const reader = new WALReaderImpl('/some/path.wal');
      expect(reader).toBeInstanceOf(WALReaderImpl);
    });
  });

  describe('readAll', () => {
    test('should return an empty array when no segments exist', async () => {
      const p = tempPath();
      // do not create — directory exists (os.tmpdir) but file does not
      const reader = new WALReaderImpl(p);
      const entries = await reader.readAll();
      expect(entries).toEqual([]);
    });

    test('should return valid entries from the active segment', async () => {
      const p = tempPath();
      created.push(p);
      await writeEntriesTo(p, [makeWALEntry(1), makeWALEntry(2)]);

      const reader = new WALReaderImpl(p);
      const entries = await reader.readAll();

      expect(entries).toHaveLength(2);
      expect(entries[0].logSequenceNumber).toBe(1);
      expect(entries[1].logSequenceNumber).toBe(2);
    });

    test('should filter out entries with invalid checksums', async () => {
      const p = tempPath();
      created.push(p);
      const validEntry = makeWALEntry(1);
      const invalidEntry: WALEntry = { ...makeWALEntry(2), checksum: 'bad-checksum' };
      await writeEntriesTo(p, [validEntry, invalidEntry]);

      const reader = new WALReaderImpl(p);
      const entries = await reader.readAll();

      expect(entries).toHaveLength(1);
      expect(entries[0].logSequenceNumber).toBe(1);
    });
  });

  describe('getLastSequenceNumber', () => {
    test('should return 0 for an empty/missing WAL', async () => {
      const reader = new WALReaderImpl(tempPath());
      const lsn = await reader.getLastSequenceNumber();
      expect(lsn).toBe(0);
    });

    test('should return the last LSN from the file', async () => {
      const p = tempPath();
      created.push(p);
      await writeEntriesTo(p, [makeWALEntry(1), makeWALEntry(42)]);

      const reader = new WALReaderImpl(p);
      const lsn = await reader.getLastSequenceNumber();

      expect(lsn).toBe(42);
    });
  });

  describe('readFrom', () => {
    test('should yield only valid entries from the specified LSN onward', async () => {
      const p = tempPath();
      created.push(p);
      await writeEntriesTo(p, [makeWALEntry(1), makeWALEntry(2), makeWALEntry(3)]);

      const reader = new WALReaderImpl(p);
      const yielded: WALEntry[] = [];

      for await (const entry of reader.readFrom(2)) {
        yielded.push(entry);
      }

      expect(yielded.map(e => e.logSequenceNumber)).toEqual([2, 3]);
    });

    test('should yield nothing when no segments exist', async () => {
      const reader = new WALReaderImpl(tempPath());
      const yielded: WALEntry[] = [];

      for await (const entry of reader.readFrom(0)) {
        yielded.push(entry);
      }

      expect(yielded).toHaveLength(0);
    });

    test('skips invalid-checksum entries via coordinator.validateEntry', async () => {
      const p = tempPath();
      created.push(p);
      // Write one valid and one invalid-checksum entry.
      const validEntry = makeWALEntry(10);
      const badEntry: WALEntry = { ...makeWALEntry(20), checksum: 'wrong' };
      await writeEntriesTo(p, [validEntry, badEntry]);

      const reader = new WALReaderImpl(p);
      const yielded: WALEntry[] = [];
      for await (const entry of reader.readFrom(0)) {
        yielded.push(entry);
      }

      // Only the valid entry passes coordinator.validateEntry.
      expect(yielded.map(e => e.logSequenceNumber)).toEqual([10]);
    });
  });

  describe('replay', () => {
    test('should call handler for each valid entry', async () => {
      const p = tempPath();
      created.push(p);
      await writeEntriesTo(p, [makeWALEntry(1), makeWALEntry(2)]);

      const reader = new WALReaderImpl(p);
      const processed: WALEntry[] = [];

      await reader.replay(async (entry) => {
        processed.push(entry);
      });

      expect(processed).toHaveLength(2);
      expect(processed[0].logSequenceNumber).toBe(1);
      expect(processed[1].logSequenceNumber).toBe(2);
    });

    test('should continue replay even if handler throws for one entry', async () => {
      const p = tempPath();
      created.push(p);
      await writeEntriesTo(p, [makeWALEntry(1), makeWALEntry(2)]);

      const reader = new WALReaderImpl(p);
      const processed: number[] = [];

      await reader.replay(async (entry) => {
        if (entry.logSequenceNumber === 1) {
          throw new Error('handler error');
        }
        processed.push(entry.logSequenceNumber);
      });

      expect(processed).toEqual([2]);
    });
  });

  describe('close', () => {
    test('should close without crashing', async () => {
      const reader = new WALReaderImpl(tempPath());
      await expect(reader.close()).resolves.toBeUndefined();
    });
  });
});
