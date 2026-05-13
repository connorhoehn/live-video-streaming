/**
 * Coordinates WAL flushing before checkpoint/snapshot operations.
 * Ensures all buffered writes are persisted before the snapshot boundary.
 */

export interface Flushable {
  flush(): Promise<void>;
}

export class CheckpointFencer {
  private readonly walWriter: Flushable;

  constructor(walWriter: Flushable) {
    this.walWriter = walWriter;
  }

  /**
   * Flushes the WAL, then runs the checkpoint callback.
   * Guarantees all buffered writes are persisted before the callback executes.
   * If flush fails, the callback is never called.
   */
  async fencedCheckpoint<T>(callback: () => Promise<T>): Promise<T> {
    await this.walWriter.flush();
    return await callback();
  }

  /**
   * Static convenience for one-shot usage.
   */
  static async fencedSnapshot<T>(walWriter: Flushable, snapshotFn: () => Promise<T>): Promise<T> {
    await walWriter.flush();
    return await snapshotFn();
  }
}
