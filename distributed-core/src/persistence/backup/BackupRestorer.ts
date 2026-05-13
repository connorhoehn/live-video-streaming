/**
 * Backup module — `BackupRestorer` (Handoff 4).
 *
 * Replays backup segments from a `BackupSink` into a `KVStore`, supporting
 * full restore and point-in-time recovery (PITR).
 *
 * Segments are read in cursor order and mutations are applied sequentially.
 * Processing is batched to bound memory usage during large restores.
 */

import type { Cursor } from '../../cluster/changefeed/ChangeFeed';
import type { PartitionId } from '../../cluster/partition';
import type { KVStore } from '../kv/KVStore';
import type { BackupSink } from './BackupSink';
import type { BackupRestorerOptions } from './types';

const DEFAULT_BATCH_SIZE = 10_000;

interface SerializedMutation {
  t: 'put' | 'delete';
  k: unknown;
  v?: unknown;
  ts: number;
  c: string;
}

export class BackupRestorer<K, V> {
  private readonly sink: BackupSink;
  private readonly store: KVStore<K, V>;
  private readonly batchSize: number;
  private readonly deserializeKey: (raw: unknown) => K;
  private readonly deserializeValue: (raw: unknown) => V;

  constructor(
    sink: BackupSink,
    store: KVStore<K, V>,
    options?: BackupRestorerOptions & {
      deserializeKey: (raw: unknown) => K;
      deserializeValue: (raw: unknown) => V;
    },
  ) {
    this.sink = sink;
    this.store = store;
    this.batchSize = options?.batchSize ?? DEFAULT_BATCH_SIZE;
    this.deserializeKey = options?.deserializeKey ?? ((raw) => raw as K);
    this.deserializeValue = options?.deserializeValue ?? ((raw) => raw as V);
  }

  /**
   * Restore all segments for a partition into the KVStore.
   *
   * @param partitionId - Partition to restore.
   * @param opts.upToCursor - Stop processing when a mutation's cursor exceeds
   *   this value (point-in-time recovery). If omitted, all segments are
   *   replayed fully.
   *
   * @returns Summary of the restore: mutations applied, segments read.
   */
  async restore(
    partitionId: PartitionId,
    opts?: { upToCursor?: Cursor },
  ): Promise<{ mutationsApplied: number; segmentsRead: number }> {
    const upToCursor = opts?.upToCursor ?? null;
    let mutationsApplied = 0;
    let segmentsRead = 0;
    let done = false;

    for await (const meta of this.sink.list(partitionId)) {
      if (done) break;

      // If the entire segment is beyond our target cursor, skip it
      if (upToCursor !== null && meta.startCursor > upToCursor) {
        break;
      }

      const segmentData = await this.sink.read(meta.id);
      segmentsRead++;

      // Parse and apply mutations line by line
      const lines = segmentData.toString('utf-8').split('\n');
      let batch: SerializedMutation[] = [];

      for (const line of lines) {
        if (line.length === 0) continue;

        const record: SerializedMutation = JSON.parse(line);

        // PITR: stop if this mutation's cursor exceeds the target
        if (upToCursor !== null && record.c > upToCursor) {
          done = true;
          break;
        }

        batch.push(record);

        // Flush batch when it reaches batchSize
        if (batch.length >= this.batchSize) {
          await this.applyBatch(batch);
          mutationsApplied += batch.length;
          batch = [];
        }
      }

      // Flush remaining batch
      if (batch.length > 0) {
        await this.applyBatch(batch);
        mutationsApplied += batch.length;
      }
    }

    return { mutationsApplied, segmentsRead };
  }

  private async applyBatch(batch: SerializedMutation[]): Promise<void> {
    for (const record of batch) {
      const key = this.deserializeKey(record.k);
      if (record.t === 'put') {
        const value = this.deserializeValue(record.v);
        await this.store.put(key, value);
      } else {
        await this.store.delete(key);
      }
    }
  }
}
