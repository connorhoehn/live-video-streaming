import { WALSnapshotVersionStore } from '../../../persistence/snapshot';
import type { RaftSnapshot, RaftClusterConfig, ClientSession } from '../types';
import type { EntitySnapshot } from '../../entity/types';

export class RaftSnapshotManager {
  private store: WALSnapshotVersionStore<RaftSnapshot>;
  private entriesSinceSnapshot = 0;
  private isInitialized = false;

  constructor(
    private readonly dataDir: string,
    private readonly snapshotThreshold: number,
  ) {
    this.store = new WALSnapshotVersionStore<RaftSnapshot>(
      `${dataDir}/raft-snapshots.wal`,
    );
  }

  async initialize(): Promise<void> {
    await this.store.initialize();
    this.isInitialized = true;
  }

  /**
   * Take a snapshot of the current state.
   * Called by RaftNode when shouldTakeSnapshot() returns true.
   */
  async takeSnapshot(
    lastIncludedIndex: number,
    lastIncludedTerm: number,
    state: EntitySnapshot,
    clusterConfig: RaftClusterConfig,
    sessions: Record<string, ClientSession>,
  ): Promise<RaftSnapshot> {
    const snapshot: RaftSnapshot = {
      lastIncludedIndex,
      lastIncludedTerm,
      state,
      clusterConfig,
      sessions,
    };
    await this.store.store('raft-snapshot', snapshot, {
      type: 'checkpoint',
    });
    this.entriesSinceSnapshot = 0;
    return snapshot;
  }

  /**
   * Load the latest snapshot from disk.
   * Returns null if no snapshot exists.
   */
  async loadLatest(): Promise<RaftSnapshot | null> {
    const entry = await this.store.getLatest('raft-snapshot');
    return entry?.data ?? null;
  }

  /**
   * Check if a snapshot should be taken based on entries applied since last snapshot.
   */
  shouldTakeSnapshot(): boolean {
    return this.entriesSinceSnapshot >= this.snapshotThreshold;
  }

  /**
   * Increment the counter of entries since last snapshot.
   * Called by RaftNode after each entry is applied.
   */
  recordAppliedEntry(): void {
    this.entriesSinceSnapshot++;
  }

  /**
   * Reset counter (called after snapshot taken or loaded).
   */
  resetCounter(): void {
    this.entriesSinceSnapshot = 0;
  }

  async close(): Promise<void> {
    if (this.isInitialized) {
      await this.store.close();
    }
  }
}
