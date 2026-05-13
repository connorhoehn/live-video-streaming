import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { randomUUID } from 'crypto';
import { RaftPersistentStateStore } from '../../../../../src/cluster/raft/state/RaftPersistentStateStore';

jest.setTimeout(15000);

function makeTmpDir(): string {
  return path.join(os.tmpdir(), `raft-state-test-${randomUUID()}`);
}

describe('RaftPersistentStateStore', () => {
  let dataDir: string;
  let store: RaftPersistentStateStore;

  beforeEach(async () => {
    dataDir = makeTmpDir();
    await fs.mkdir(dataDir, { recursive: true });
    store = new RaftPersistentStateStore(dataDir);
    await store.initialize();
  });

  afterEach(async () => {
    await store.close().catch(() => {});
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('initializes with default state when no prior state exists', () => {
    const state = store.get();
    expect(state.currentTerm).toBe(0);
    expect(state.votedFor).toBeNull();
  });

  it('save and load roundtrip', async () => {
    await store.save({ currentTerm: 5, votedFor: 'node-A' });

    const loaded = await store.load();
    expect(loaded.currentTerm).toBe(5);
    expect(loaded.votedFor).toBe('node-A');

    // get() should also reflect the saved state
    const cached = store.get();
    expect(cached.currentTerm).toBe(5);
    expect(cached.votedFor).toBe('node-A');
  });

  it('incrementTerm increments and clears votedFor', async () => {
    await store.save({ currentTerm: 3, votedFor: 'node-B' });

    const newTerm = await store.incrementTerm();
    expect(newTerm).toBe(4);

    const state = store.get();
    expect(state.currentTerm).toBe(4);
    expect(state.votedFor).toBeNull();
  });

  it('recordVote sets votedFor for current term', async () => {
    await store.save({ currentTerm: 7, votedFor: null });

    await store.recordVote('node-C');

    const state = store.get();
    expect(state.currentTerm).toBe(7);
    expect(state.votedFor).toBe('node-C');
  });

  it('crash recovery: save, create new instance, load returns saved state', async () => {
    await store.save({ currentTerm: 10, votedFor: 'node-X' });
    await store.close();

    // Simulate restart — new instance against the same directory
    const store2 = new RaftPersistentStateStore(dataDir);
    try {
      await store2.initialize();

      const state = store2.get();
      expect(state.currentTerm).toBe(10);
      expect(state.votedFor).toBe('node-X');
    } finally {
      await store2.close();
    }
  });

  it('multiple incrementTerm calls accumulate correctly', async () => {
    expect(store.get().currentTerm).toBe(0);

    const t1 = await store.incrementTerm();
    expect(t1).toBe(1);

    const t2 = await store.incrementTerm();
    expect(t2).toBe(2);

    const t3 = await store.incrementTerm();
    expect(t3).toBe(3);

    expect(store.get().currentTerm).toBe(3);
    expect(store.get().votedFor).toBeNull();
  });

  it('recordVote after incrementTerm preserves the new term', async () => {
    await store.incrementTerm(); // term = 1
    await store.recordVote('candidate-1');

    const state = store.get();
    expect(state.currentTerm).toBe(1);
    expect(state.votedFor).toBe('candidate-1');
  });

  it('get() returns a snapshot and does not read from disk', async () => {
    await store.save({ currentTerm: 42, votedFor: 'cached-node' });

    // get() should work without any async operation
    const state = store.get();
    expect(state.currentTerm).toBe(42);
    expect(state.votedFor).toBe('cached-node');
  });
});
