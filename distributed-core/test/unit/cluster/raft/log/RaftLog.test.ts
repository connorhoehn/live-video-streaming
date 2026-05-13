import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { randomUUID } from 'crypto';
import { RaftLog } from '../../../../../src/cluster/raft/log/RaftLog';
import type { RaftLogEntry } from '../../../../../src/cluster/raft/types';

jest.setTimeout(15_000);

function tmpDir(): string {
  return path.join(os.tmpdir(), `raft-log-test-${randomUUID()}`);
}

function noop(index: number, term: number): RaftLogEntry {
  return { index, term, command: { type: 'noop' } };
}

function entityUpdate(index: number, term: number, entityId = 'e1'): RaftLogEntry {
  return {
    index,
    term,
    command: {
      type: 'entity-update',
      update: {
        entityId,
        version: index,
        timestamp: Date.now(),
        operation: 'CREATE',
      },
    },
  };
}

describe('RaftLog', () => {
  let dataDir: string;
  let log: RaftLog;

  beforeEach(async () => {
    dataDir = tmpDir();
    log = new RaftLog(dataDir);
    await log.start();
  });

  afterEach(async () => {
    await log.stop().catch(() => {});
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Basic append + read
  // -------------------------------------------------------------------------

  it('appends a single entry and reads it back', async () => {
    const entry = noop(1, 1);
    await log.append([entry]);

    const read = await log.getEntry(1);
    expect(read).not.toBeNull();
    expect(read!.index).toBe(1);
    expect(read!.term).toBe(1);
    expect(read!.command).toEqual({ type: 'noop' });
  });

  it('appends multiple entries and reads them back', async () => {
    await log.append([noop(1, 1), noop(2, 1), entityUpdate(3, 2)]);

    expect(await log.getEntry(1)).toEqual(expect.objectContaining({ index: 1, term: 1 }));
    expect(await log.getEntry(2)).toEqual(expect.objectContaining({ index: 2, term: 1 }));
    const e3 = await log.getEntry(3);
    expect(e3).not.toBeNull();
    expect(e3!.term).toBe(2);
    expect(e3!.command.type).toBe('entity-update');
  });

  // -------------------------------------------------------------------------
  // getLastEntry
  // -------------------------------------------------------------------------

  it('returns { index: 0, term: 0 } for an empty log', async () => {
    const last = await log.getLastEntry();
    expect(last).toEqual({ index: 0, term: 0 });
  });

  it('returns the last entry after appends', async () => {
    await log.append([noop(1, 1), noop(2, 3)]);
    const last = await log.getLastEntry();
    expect(last).toEqual({ index: 2, term: 3 });
  });

  // -------------------------------------------------------------------------
  // getTerm
  // -------------------------------------------------------------------------

  it('returns correct term for any index', async () => {
    await log.append([noop(1, 5), noop(2, 7), noop(3, 7)]);

    expect(await log.getTerm(1)).toBe(5);
    expect(await log.getTerm(2)).toBe(7);
    expect(await log.getTerm(3)).toBe(7);
  });

  it('returns 0 for a non-existent index', async () => {
    expect(await log.getTerm(42)).toBe(0);
  });

  // -------------------------------------------------------------------------
  // getEntries (range read)
  // -------------------------------------------------------------------------

  it('returns entries within the given range (inclusive)', async () => {
    await log.append([noop(1, 1), noop(2, 1), noop(3, 2), noop(4, 2)]);

    const range = await log.getEntries(2, 3);
    expect(range).toHaveLength(2);
    expect(range[0].index).toBe(2);
    expect(range[1].index).toBe(3);
  });

  it('returns empty array for a range with no entries', async () => {
    await log.append([noop(1, 1)]);
    const range = await log.getEntries(10, 20);
    expect(range).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // truncateFrom
  // -------------------------------------------------------------------------

  it('removes entries at and after the given index', async () => {
    await log.append([noop(1, 1), noop(2, 1), noop(3, 2), noop(4, 2)]);
    await log.truncateFrom(3);

    expect(await log.getEntry(1)).not.toBeNull();
    expect(await log.getEntry(2)).not.toBeNull();
    expect(await log.getEntry(3)).toBeNull();
    expect(await log.getEntry(4)).toBeNull();
    expect(log.getEntryCount()).toBe(2);
  });

  it('is a no-op when truncating from an index beyond the log', async () => {
    await log.append([noop(1, 1)]);
    await log.truncateFrom(100);
    expect(log.getEntryCount()).toBe(1);
  });

  // -------------------------------------------------------------------------
  // truncateBefore
  // -------------------------------------------------------------------------

  it('removes entries before the given index', async () => {
    await log.append([noop(1, 1), noop(2, 1), noop(3, 2), noop(4, 2)]);
    await log.truncateBefore(3);

    expect(await log.getEntry(1)).toBeNull();
    expect(await log.getEntry(2)).toBeNull();
    expect(await log.getEntry(3)).not.toBeNull();
    expect(await log.getEntry(4)).not.toBeNull();
    expect(log.getEntryCount()).toBe(2);
  });

  // -------------------------------------------------------------------------
  // Conflict resolution
  // -------------------------------------------------------------------------

  it('truncates suffix when appending entry at existing index with different term', async () => {
    await log.append([noop(1, 1), noop(2, 1), noop(3, 1)]);

    // Append entry at index 2 with term 2 -- should remove index 2 and 3
    // from the old term and replace with the new entry.
    await log.append([noop(2, 2)]);

    expect(log.getEntryCount()).toBe(2);
    expect(await log.getTerm(1)).toBe(1);
    expect(await log.getTerm(2)).toBe(2);
    expect(await log.getEntry(3)).toBeNull();
  });

  it('does not truncate when appending entry at same index with same term (idempotent)', async () => {
    await log.append([noop(1, 1), noop(2, 1)]);
    await log.append([noop(2, 1)]); // same index, same term

    expect(log.getEntryCount()).toBe(2);
    expect(await log.getTerm(2)).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Crash recovery: stop, restart, verify persistence
  // -------------------------------------------------------------------------

  it('survives stop + restart (entries persist on disk)', async () => {
    await log.append([noop(1, 1), entityUpdate(2, 1), noop(3, 2)]);
    await log.stop();

    // Create a fresh RaftLog instance pointing at the same directory.
    const log2 = new RaftLog(dataDir);
    await log2.start();
    try {
      expect(log2.getEntryCount()).toBe(3);
      expect(await log2.getTerm(1)).toBe(1);
      expect(await log2.getTerm(3)).toBe(2);

      const e2 = await log2.getEntry(2);
      expect(e2).not.toBeNull();
      expect(e2!.command.type).toBe('entity-update');

      const last = await log2.getLastEntry();
      expect(last).toEqual({ index: 3, term: 2 });
    } finally {
      await log2.stop();
    }
  });

  // -------------------------------------------------------------------------
  // getFirstIndex
  // -------------------------------------------------------------------------

  it('returns 0 for an empty log', async () => {
    expect(await log.getFirstIndex()).toBe(0);
  });

  it('returns 1 for a log starting at index 1', async () => {
    await log.append([noop(1, 1), noop(2, 1)]);
    expect(await log.getFirstIndex()).toBe(1);
  });

  it('returns correct value after prefix truncation', async () => {
    await log.append([noop(1, 1), noop(2, 1), noop(3, 1)]);
    await log.truncateBefore(2);
    expect(await log.getFirstIndex()).toBe(2);
  });

  // -------------------------------------------------------------------------
  // getEntryCount
  // -------------------------------------------------------------------------

  it('tracks entry count across appends and truncations', async () => {
    expect(log.getEntryCount()).toBe(0);
    await log.append([noop(1, 1), noop(2, 1)]);
    expect(log.getEntryCount()).toBe(2);
    await log.truncateFrom(2);
    expect(log.getEntryCount()).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Error handling
  // -------------------------------------------------------------------------

  it('throws if not started', async () => {
    const unstartedLog = new RaftLog(tmpDir());
    await expect(unstartedLog.append([noop(1, 1)])).rejects.toThrow('not started');
  });
});
