import fs from 'fs/promises';
import { WALFileImpl } from '../../../../src/persistence/wal/WALFile';
import * as atomicWriteModule from '../../../../src/persistence/atomicWrite';
import { WALEntry } from '../../../../src/persistence/wal/types';
import { tmpFilePath } from '../../../helpers/fsHelpers';

function makeEntry(lsn: number): WALEntry {
  return {
    logSequenceNumber: lsn,
    timestamp: Date.now(),
    data: {
      entityId: `entity-${lsn}`,
      version: lsn,
      timestamp: Date.now(),
      operation: 'UPDATE',
    },
    checksum: 'dummy',
  };
}

// ---------------------------------------------------------------------------
// Happy-path smoke tests (ensure the refactor didn't break basic behaviour)
// ---------------------------------------------------------------------------
describe('WALFileImpl', () => {
  let filePath: string;
  let walFile: WALFileImpl;

  beforeEach(async () => {
    filePath = tmpFilePath();
    walFile = new WALFileImpl(filePath);
    await walFile.open();
  });

  afterEach(async () => {
    await walFile.close().catch(() => {});
    await fs.unlink(filePath).catch(() => {});
  });

  test('appends entries and reads them back', async () => {
    await walFile.append(makeEntry(1));
    await walFile.append(makeEntry(2));
    const entries = await walFile.readEntries();
    expect(entries.map(e => e.logSequenceNumber)).toEqual([1, 2]);
  });

  test('truncate keeps only entries >= beforeLSN', async () => {
    for (let i = 1; i <= 5; i++) {
      await walFile.append(makeEntry(i));
    }
    await walFile.truncate(3);
    const entries = await walFile.readEntries();
    expect(entries.map(e => e.logSequenceNumber)).toEqual([3, 4, 5]);
  });

  test('truncate with beforeLSN higher than all entries results in empty file', async () => {
    for (let i = 1; i <= 3; i++) {
      await walFile.append(makeEntry(i));
    }
    await walFile.truncate(100);
    const entries = await walFile.readEntries();
    expect(entries).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Edge cases — uncovered branches
  // ---------------------------------------------------------------------------
  describe('edge cases', () => {
    test('open() is idempotent — second call is a no-op', async () => {
      // already opened in beforeEach; opening again must not throw or double-open
      await expect(walFile.open()).resolves.toBeUndefined();
      // file still usable after double-open
      await walFile.append(makeEntry(1));
      const entries = await walFile.readEntries();
      expect(entries).toHaveLength(1);
    });

    test('append() throws when file is not open', async () => {
      const freshWal = new WALFileImpl(tmpFilePath());
      // never opened
      await expect(freshWal.append(makeEntry(1))).rejects.toThrow('WAL file not open');
    });

    test('readEntries() auto-opens when called on a closed WAL', async () => {
      await walFile.append(makeEntry(10));
      await walFile.close();
      // readEntries should auto-open and still return the entry
      const entries = await walFile.readEntries();
      expect(entries.map(e => e.logSequenceNumber)).toEqual([10]);
    });

    test('readEntries() filters by startLSN', async () => {
      for (let i = 1; i <= 5; i++) await walFile.append(makeEntry(i));
      const entries = await walFile.readEntries(3);
      expect(entries.map(e => e.logSequenceNumber)).toEqual([3, 4, 5]);
    });

    test('readEntries() filters by endLSN', async () => {
      for (let i = 1; i <= 5; i++) await walFile.append(makeEntry(i));
      const entries = await walFile.readEntries(undefined, 3);
      expect(entries.map(e => e.logSequenceNumber)).toEqual([1, 2, 3]);
    });

    test('readEntries() filters by startLSN and endLSN together', async () => {
      for (let i = 1; i <= 7; i++) await walFile.append(makeEntry(i));
      const entries = await walFile.readEntries(3, 5);
      expect(entries.map(e => e.logSequenceNumber)).toEqual([3, 4, 5]);
    });

    test('readEntries() silently skips malformed JSON lines', async () => {
      await walFile.append(makeEntry(1));
      await walFile.close();
      // inject a corrupt line between valid entries
      const existingContent = await fs.readFile(filePath, 'utf-8');
      await fs.writeFile(filePath, existingContent + 'not-valid-json\n');
      const freshWal = new WALFileImpl(filePath);
      const entries = await freshWal.readEntries();
      await freshWal.close();
      // corrupt line is skipped; valid entry is returned
      expect(entries.map(e => e.logSequenceNumber)).toEqual([1]);
    });

    test('readEntries() returns [] for a non-existent file path', async () => {
      const nonExistent = new WALFileImpl(tmpFilePath('no-such-file'));
      const entries = await nonExistent.readEntries();
      expect(entries).toEqual([]);
    });

    test('getSize() returns 0 when file does not exist (ENOENT)', async () => {
      const statSpy = jest.spyOn(fs, 'stat').mockRejectedValueOnce(
        Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }),
      );
      try {
        const size = await walFile.getSize();
        expect(size).toBe(0);
      } finally {
        statSpy.mockRestore();
      }
    });

    test('getSize() rethrows non-ENOENT errors', async () => {
      const statSpy = jest.spyOn(fs, 'stat').mockRejectedValueOnce(
        Object.assign(new Error('EPERM'), { code: 'EPERM' }),
      );
      try {
        await expect(walFile.getSize()).rejects.toThrow('EPERM');
      } finally {
        statSpy.mockRestore();
      }
    });

    test('flush() is a no-op when fileHandle is null (closed WAL)', async () => {
      await walFile.close(); // sets fileHandle to null
      // must not throw
      await expect(walFile.flush()).resolves.toBeUndefined();
    });

    test('getLastLSN() returns 0 for an empty WAL', async () => {
      // nothing written — entries array is empty
      const lsn = await walFile.getLastLSN();
      expect(lsn).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Atomicity regression tests (C1 fix)
  // ---------------------------------------------------------------------------
  describe('atomicity', () => {
    test('temp file does NOT survive a successful truncate', async () => {
      for (let i = 1; i <= 3; i++) {
        await walFile.append(makeEntry(i));
      }
      await walFile.truncate(2);

      // The temp file pattern is <finalPath>.<pid>.tmp
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      await expect(fs.access(tmpPath)).rejects.toThrow();
    });

    test('original file is intact when rename throws mid-operation', async () => {
      // Write entries 1-5 to the live file so there is durable content.
      for (let i = 1; i <= 5; i++) {
        await walFile.append(makeEntry(i));
      }
      await walFile.flush();

      // Capture original content before the failing truncate.
      const originalContent = await fs.readFile(filePath, 'utf-8');

      // Make fs.rename throw — simulating a crash right before the atomic swap.
      const renameSpy = jest.spyOn(fs, 'rename').mockRejectedValueOnce(
        new Error('Simulated rename failure'),
      );

      try {
        await expect(walFile.truncate(3)).rejects.toThrow('Simulated rename failure');
      } finally {
        renameSpy.mockRestore();
      }

      // The original file must still be present and unchanged.
      const afterContent = await fs.readFile(filePath, 'utf-8');
      expect(afterContent).toBe(originalContent);

      // The temp file must have been cleaned up by atomicWriteFile's error handler.
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      await expect(fs.access(tmpPath)).rejects.toThrow();
    });

    test('truncate goes through atomicWriteFile (rename is called exactly once)', async () => {
      for (let i = 1; i <= 2; i++) {
        await walFile.append(makeEntry(i));
      }

      const atomicWriteSpy = jest.spyOn(atomicWriteModule, 'atomicWriteFile');
      try {
        await walFile.truncate(1);
        expect(atomicWriteSpy).toHaveBeenCalledTimes(1);
      } finally {
        atomicWriteSpy.mockRestore();
      }
    });
  });
});
