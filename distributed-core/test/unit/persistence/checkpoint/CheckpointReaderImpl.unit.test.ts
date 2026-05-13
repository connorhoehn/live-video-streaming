/**
 * Unit tests for `CheckpointReaderImpl`.
 *
 * Covers:
 *   - readLatest: missing dir → null, latest.json present → snapshot
 *   - readByLSN: missing file → null, file present → snapshot
 *   - listSnapshots: missing dir → [], mixed files → sorted LSNs only
 *   - findNearestSnapshot: empty → null, all above target → null,
 *                           nearest below/exact match
 *   - getConfig: defaults applied, filePath matches checkpointPath
 */

import fs from 'fs/promises';
import path from 'path';
import { CheckpointReaderImpl } from '../../../../src/persistence/checkpoint/CheckpointReader';
import { CheckpointSnapshot } from '../../../../src/persistence/checkpoint/types';
import { tmpDir } from '../../../helpers/fsHelpers';

function snapshot(lsn: number): CheckpointSnapshot {
  return { lsn, entities: {}, timestamp: 1_000_000, version: '1' };
}

async function writeCheckpoint(dir: string, lsn: number): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const filename = `checkpoint-lsn-${lsn.toString().padStart(8, '0')}.json`;
  await fs.writeFile(path.join(dir, filename), JSON.stringify(snapshot(lsn)));
}

async function writeLatest(dir: string, lsn: number): Promise<void> {
  await writeCheckpoint(dir, lsn);
  const filename = `checkpoint-lsn-${lsn.toString().padStart(8, '0')}.json`;
  await fs.writeFile(
    path.join(dir, 'latest.json'),
    JSON.stringify({ lsn, filename, timestamp: 1_000_000 }),
  );
}

describe('CheckpointReaderImpl', () => {
  let dir: string;
  let reader: CheckpointReaderImpl;

  beforeEach(() => {
    dir = tmpDir();
    reader = new CheckpointReaderImpl({ checkpointPath: dir });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe('readLatest', () => {
    it('returns null when the checkpoint directory does not exist', async () => {
      expect(await reader.readLatest()).toBeNull();
    });

    it('reads the snapshot referenced by latest.json', async () => {
      await writeLatest(dir, 42);
      const snap = await reader.readLatest();
      expect(snap).not.toBeNull();
      expect(snap!.lsn).toBe(42);
    });
  });

  describe('readByLSN', () => {
    it('returns null when no checkpoint file exists for the given LSN', async () => {
      await fs.mkdir(dir, { recursive: true });
      expect(await reader.readByLSN(99)).toBeNull();
    });

    it('reads the snapshot at the exact LSN', async () => {
      await writeCheckpoint(dir, 7);
      const snap = await reader.readByLSN(7);
      expect(snap).not.toBeNull();
      expect(snap!.lsn).toBe(7);
    });
  });

  describe('listSnapshots', () => {
    it('returns an empty array when the directory does not exist', async () => {
      expect(await reader.listSnapshots()).toEqual([]);
    });

    it('returns sorted LSNs and ignores non-checkpoint files', async () => {
      await fs.mkdir(dir, { recursive: true });
      await writeCheckpoint(dir, 30);
      await writeCheckpoint(dir, 10);
      await writeCheckpoint(dir, 20);
      // Extra files that should be ignored
      await fs.writeFile(path.join(dir, 'latest.json'), '{}');
      await fs.writeFile(path.join(dir, 'other.txt'), 'noise');

      const lsns = await reader.listSnapshots();
      expect(lsns).toEqual([10, 20, 30]);
    });
  });

  describe('findNearestSnapshot', () => {
    it('returns null when there are no snapshots', async () => {
      expect(await reader.findNearestSnapshot(100)).toBeNull();
    });

    it('returns null when all snapshots are above the target LSN', async () => {
      await writeCheckpoint(dir, 50);
      await writeCheckpoint(dir, 100);
      expect(await reader.findNearestSnapshot(10)).toBeNull();
    });

    it('returns the highest snapshot at or below the target LSN', async () => {
      await writeCheckpoint(dir, 10);
      await writeCheckpoint(dir, 30);
      await writeCheckpoint(dir, 50);
      const snap = await reader.findNearestSnapshot(40);
      expect(snap!.lsn).toBe(30);
    });

    it('returns the exact snapshot when target matches an LSN', async () => {
      await writeCheckpoint(dir, 25);
      await writeCheckpoint(dir, 50);
      const snap = await reader.findNearestSnapshot(25);
      expect(snap!.lsn).toBe(25);
    });
  });

  describe('getConfig', () => {
    it('applies defaults and exposes filePath equal to checkpointPath', () => {
      const cfg = reader.getConfig();
      expect(cfg.checkpointPath).toBe(dir);
      expect(cfg.filePath).toBe(dir);
      expect(cfg.keepHistory).toBe(5);
      expect(cfg.compressionEnabled).toBe(false);
    });
  });
});
