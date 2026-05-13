/**
 * Backup module — `FileSystemBackupSink` (Handoff 4).
 *
 * Reference implementation of `BackupSink` using the local filesystem.
 * Suitable for local dev, NFS mounts, and FUSE-based cloud storage adapters.
 *
 * On-disk layout:
 * ```
 * {baseDir}/{partitionId}/{segmentId}.segment
 * {baseDir}/{partitionId}/{segmentId}.meta.json
 * ```
 *
 * Both files are written atomically via `atomicWriteFile` from the
 * persistence layer. The segment id encodes its partition, so lookups by
 * id across partitions are possible without a scan.
 */

import * as fs from 'fs/promises';
import * as path from 'path';

import type { PartitionId } from '../../cluster/partition';
import type { Cursor } from '../../cluster/changefeed/ChangeFeed';
import { atomicWriteFile } from '../atomicWrite';
import type { BackupSink } from './BackupSink';
import type { SegmentMeta } from './types';

export interface FileSystemBackupSinkOptions {
  baseDir: string;
}

export class FileSystemBackupSink implements BackupSink {
  private readonly baseDir: string;

  constructor(opts: FileSystemBackupSinkOptions) {
    this.baseDir = opts.baseDir;
  }

  async append(segment: Buffer, meta: SegmentMeta): Promise<void> {
    const partDir = path.join(this.baseDir, meta.partitionId);
    await fs.mkdir(partDir, { recursive: true });

    const segmentPath = path.join(partDir, `${meta.id}.segment`);
    const metaPath = path.join(partDir, `${meta.id}.meta.json`);

    // Write segment data atomically
    await atomicWriteFile(segmentPath, async (tmp) => {
      await fs.writeFile(tmp, segment);
    });

    // Write meta sidecar atomically
    await atomicWriteFile(metaPath, async (tmp) => {
      await fs.writeFile(tmp, JSON.stringify(meta, null, 2));
    });
  }

  async *list(
    partitionId: PartitionId,
    opts?: { after?: Cursor; limit?: number },
  ): AsyncIterable<SegmentMeta> {
    const partDir = path.join(this.baseDir, partitionId);

    let entries: string[];
    try {
      entries = await fs.readdir(partDir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }

    // Filter to .meta.json files and sort by creation time encoded in segment id
    const metaFiles = entries
      .filter((f) => f.endsWith('.meta.json'))
      .sort(); // lexicographic sort on segment id (timestamp-based ids sort correctly)

    const afterCursor = opts?.after ?? null;
    const limit = opts?.limit ?? Infinity;
    let yielded = 0;

    for (const metaFile of metaFiles) {
      if (yielded >= limit) break;

      const metaPath = path.join(partDir, metaFile);
      const raw = await fs.readFile(metaPath, 'utf-8');
      const meta: SegmentMeta = JSON.parse(raw);

      // Filter: only yield segments whose startCursor is strictly after `afterCursor`
      if (afterCursor !== null && meta.startCursor <= afterCursor) {
        continue;
      }

      yield meta;
      yielded++;
    }
  }

  async read(segmentId: string): Promise<Buffer> {
    // Segment id format: `${partitionId}-${timestamp}-${suffix}`
    // Extract partition id (everything before the second-to-last hyphen group)
    const partitionId = this.extractPartitionId(segmentId);
    const segmentPath = path.join(this.baseDir, partitionId, `${segmentId}.segment`);
    return fs.readFile(segmentPath);
  }

  async delete(segmentId: string): Promise<void> {
    const partitionId = this.extractPartitionId(segmentId);
    const partDir = path.join(this.baseDir, partitionId);
    const segmentPath = path.join(partDir, `${segmentId}.segment`);
    const metaPath = path.join(partDir, `${segmentId}.meta.json`);

    await fs.unlink(segmentPath).catch(ignoreEnoent);
    await fs.unlink(metaPath).catch(ignoreEnoent);
  }

  async latestCursor(partitionId: PartitionId): Promise<Cursor | null> {
    const partDir = path.join(this.baseDir, partitionId);

    let entries: string[];
    try {
      entries = await fs.readdir(partDir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }

    const metaFiles = entries
      .filter((f) => f.endsWith('.meta.json'))
      .sort();

    if (metaFiles.length === 0) return null;

    // Read the last (most recent) meta file
    const lastMetaPath = path.join(partDir, metaFiles[metaFiles.length - 1]!);
    const raw = await fs.readFile(lastMetaPath, 'utf-8');
    const meta: SegmentMeta = JSON.parse(raw);
    return meta.endCursor;
  }

  /**
   * Extract the partition id from a segment id.
   *
   * Segment id format: `${partitionId}-${timestamp}-${suffix}`
   * The timestamp is a numeric string (Date.now()) and the suffix is a
   * short random hex string. We split from the right to handle partition
   * ids that contain hyphens.
   */
  private extractPartitionId(segmentId: string): string {
    // Split on '-', take all but last two parts (timestamp + suffix)
    const parts = segmentId.split('-');
    if (parts.length < 3) {
      throw new Error(
        `FileSystemBackupSink: cannot extract partitionId from segment id '${segmentId}'`,
      );
    }
    // Last part is the random suffix, second-to-last is the timestamp
    return parts.slice(0, -2).join('-');
  }
}

function ignoreEnoent(err: unknown): void {
  if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
  throw err;
}
