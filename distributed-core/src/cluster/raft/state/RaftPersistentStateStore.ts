import path from 'path';
import { WALSnapshotVersionStore } from '../../../persistence/snapshot';
import type { RaftPersistentState } from '../types';

const STATE_KEY = 'raft-state';

const DEFAULT_STATE: RaftPersistentState = {
  currentTerm: 0,
  votedFor: null,
};

/**
 * Durably persists Raft's `currentTerm` and `votedFor` to disk via a
 * WAL-backed snapshot store.  This MUST be persisted before responding
 * to any RPC (Raft safety requirement).
 */
export class RaftPersistentStateStore {
  private store: WALSnapshotVersionStore<RaftPersistentState>;
  private current: RaftPersistentState;

  constructor(dataDir: string) {
    const filePath = path.join(dataDir, 'raft-persistent-state.wal');
    this.store = new WALSnapshotVersionStore<RaftPersistentState>(filePath);
    this.current = { ...DEFAULT_STATE };
  }

  async initialize(): Promise<void> {
    await this.store.initialize();
    this.current = await this.load();
  }

  async save(state: RaftPersistentState): Promise<void> {
    await this.store.store(STATE_KEY, state);
    this.current = { ...state };
  }

  async load(): Promise<RaftPersistentState> {
    const entry = await this.store.getLatest(STATE_KEY);
    if (entry === null) {
      return { ...DEFAULT_STATE };
    }
    return entry.data;
  }

  /** Return cached current state (no disk read). */
  get(): RaftPersistentState {
    return this.current;
  }

  /** Increment currentTerm, clear votedFor, persist, return new term. */
  async incrementTerm(): Promise<number> {
    const newTerm = this.current.currentTerm + 1;
    const newState: RaftPersistentState = {
      currentTerm: newTerm,
      votedFor: null,
    };
    await this.save(newState);
    return newTerm;
  }

  /** Set votedFor = candidateId for current term, persist. */
  async recordVote(candidateId: string): Promise<void> {
    const newState: RaftPersistentState = {
      currentTerm: this.current.currentTerm,
      votedFor: candidateId,
    };
    await this.save(newState);
  }

  async close(): Promise<void> {
    await this.store.close();
  }
}
