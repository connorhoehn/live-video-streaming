import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { RaftSnapshotManager } from '../../../../../src/cluster/raft/snapshot/RaftSnapshotManager';
import type { EntitySnapshot } from '../../../../../src/cluster/entity/types';
import type { RaftClusterConfig, ClientSession } from '../../../../../src/cluster/raft/types';

function makeEntitySnapshot(overrides?: Partial<EntitySnapshot>): EntitySnapshot {
  return {
    timestamp: Date.now(),
    version: 1,
    entities: {
      'entity-1': {
        entityId: 'entity-1',
        ownerNodeId: 'node-a',
        version: 1,
        createdAt: Date.now(),
        lastUpdated: Date.now(),
        metadata: { role: 'primary' },
      },
    },
    nodeId: 'node-a',
    ...overrides,
  };
}

function makeClusterConfig(overrides?: Partial<RaftClusterConfig>): RaftClusterConfig {
  return {
    members: ['node-a', 'node-b', 'node-c'],
    ...overrides,
  };
}

function makeSessions(): Record<string, ClientSession> {
  return {
    'session-1': {
      sessionId: 'session-1',
      lastSequenceNumber: 5,
      lastResponse: { ok: true },
    },
    'session-2': {
      sessionId: 'session-2',
      lastSequenceNumber: 12,
      lastResponse: null,
    },
  };
}

describe('RaftSnapshotManager', () => {
  let manager: RaftSnapshotManager;
  let tmpDir: string;

  beforeEach(async () => {
    jest.useFakeTimers();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'raft-snap-test-'));
    manager = new RaftSnapshotManager(tmpDir, 100);
    await manager.initialize();
  });

  afterEach(async () => {
    await manager.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    jest.useRealTimers();
  });

  test('takeSnapshot creates snapshot, stores via WAL, returns correct shape', async () => {
    const state = makeEntitySnapshot();
    const config = makeClusterConfig();
    const sessions = makeSessions();

    const snapshot = await manager.takeSnapshot(10, 2, state, config, sessions);

    expect(snapshot.lastIncludedIndex).toBe(10);
    expect(snapshot.lastIncludedTerm).toBe(2);
    expect(snapshot.state).toEqual(state);
    expect(snapshot.clusterConfig).toEqual(config);
    expect(snapshot.sessions).toEqual(sessions);
  });

  test('loadLatest returns null when no snapshot exists', async () => {
    const result = await manager.loadLatest();
    expect(result).toBeNull();
  });

  test('loadLatest returns most recent snapshot after multiple takes', async () => {
    const state1 = makeEntitySnapshot({ version: 1 });
    const state2 = makeEntitySnapshot({ version: 2 });
    const config = makeClusterConfig();
    const sessions = makeSessions();

    await manager.takeSnapshot(5, 1, state1, config, sessions);
    await jest.advanceTimersByTimeAsync(5);
    await manager.takeSnapshot(10, 2, state2, config, sessions);

    const latest = await manager.loadLatest();
    expect(latest).not.toBeNull();
    expect(latest!.lastIncludedIndex).toBe(10);
    expect(latest!.lastIncludedTerm).toBe(2);
    expect(latest!.state.version).toBe(2);
  });

  test('shouldTakeSnapshot returns false when under threshold', () => {
    expect(manager.shouldTakeSnapshot()).toBe(false);

    for (let i = 0; i < 50; i++) {
      manager.recordAppliedEntry();
    }
    expect(manager.shouldTakeSnapshot()).toBe(false);
  });

  test('shouldTakeSnapshot returns true when at threshold', () => {
    for (let i = 0; i < 100; i++) {
      manager.recordAppliedEntry();
    }
    expect(manager.shouldTakeSnapshot()).toBe(true);
  });

  test('shouldTakeSnapshot returns true when over threshold', () => {
    for (let i = 0; i < 150; i++) {
      manager.recordAppliedEntry();
    }
    expect(manager.shouldTakeSnapshot()).toBe(true);
  });

  test('recordAppliedEntry increments counter', () => {
    expect(manager.shouldTakeSnapshot()).toBe(false);

    // Use a manager with threshold of 3 for easy testing
    const smallManager = new RaftSnapshotManager(tmpDir, 3);
    // No need to initialize for counter tests — shouldTakeSnapshot is pure logic
    smallManager.recordAppliedEntry();
    smallManager.recordAppliedEntry();
    expect(smallManager.shouldTakeSnapshot()).toBe(false);

    smallManager.recordAppliedEntry();
    expect(smallManager.shouldTakeSnapshot()).toBe(true);
  });

  test('resetCounter resets to 0', () => {
    for (let i = 0; i < 100; i++) {
      manager.recordAppliedEntry();
    }
    expect(manager.shouldTakeSnapshot()).toBe(true);

    manager.resetCounter();
    expect(manager.shouldTakeSnapshot()).toBe(false);
  });

  test('takeSnapshot resets the counter', async () => {
    for (let i = 0; i < 100; i++) {
      manager.recordAppliedEntry();
    }
    expect(manager.shouldTakeSnapshot()).toBe(true);

    await manager.takeSnapshot(
      10, 1,
      makeEntitySnapshot(),
      makeClusterConfig(),
      makeSessions(),
    );

    expect(manager.shouldTakeSnapshot()).toBe(false);
  });

  test('snapshot roundtrip: take snapshot, create new manager, loadLatest returns same data', async () => {
    const state = makeEntitySnapshot();
    const config = makeClusterConfig({ jointMembers: ['node-d'] });
    const sessions = makeSessions();

    await manager.takeSnapshot(42, 7, state, config, sessions);
    await manager.close();

    const manager2 = new RaftSnapshotManager(tmpDir, 100);
    await manager2.initialize();
    try {
      const loaded = await manager2.loadLatest();
      expect(loaded).not.toBeNull();
      expect(loaded!.lastIncludedIndex).toBe(42);
      expect(loaded!.lastIncludedTerm).toBe(7);
      expect(loaded!.state).toEqual(state);
      expect(loaded!.clusterConfig).toEqual(config);
      expect(loaded!.sessions).toEqual(sessions);
    } finally {
      await manager2.close();
    }
  });

  test('multiple snapshots: latest always returns most recent', async () => {
    const config = makeClusterConfig();
    const sessions = makeSessions();

    for (let i = 1; i <= 5; i++) {
      const state = makeEntitySnapshot({ version: i });
      await manager.takeSnapshot(i * 10, i, state, config, sessions);
      await jest.advanceTimersByTimeAsync(5);
    }

    const latest = await manager.loadLatest();
    expect(latest).not.toBeNull();
    expect(latest!.lastIncludedIndex).toBe(50);
    expect(latest!.lastIncludedTerm).toBe(5);
    expect(latest!.state.version).toBe(5);
  });

  test('snapshot content: verifies all fields', async () => {
    const state = makeEntitySnapshot({
      timestamp: 1700000000000,
      version: 99,
      nodeId: 'node-x',
      entities: {
        'ent-a': {
          entityId: 'ent-a',
          ownerNodeId: 'node-x',
          version: 3,
          createdAt: 1700000000000,
          lastUpdated: 1700000000000,
          metadata: { key: 'value' },
        },
        'ent-b': {
          entityId: 'ent-b',
          ownerNodeId: 'node-y',
          version: 7,
          createdAt: 1700000000000,
          lastUpdated: 1700000000000,
        },
      },
    });
    const config: RaftClusterConfig = {
      members: ['node-x', 'node-y', 'node-z'],
      jointMembers: ['node-w'],
    };
    const sessions: Record<string, ClientSession> = {
      'sess-abc': {
        sessionId: 'sess-abc',
        lastSequenceNumber: 42,
        lastResponse: { data: [1, 2, 3] },
      },
    };

    const snapshot = await manager.takeSnapshot(100, 10, state, config, sessions);

    // Verify returned snapshot
    expect(snapshot.lastIncludedIndex).toBe(100);
    expect(snapshot.lastIncludedTerm).toBe(10);
    expect(snapshot.state.timestamp).toBe(1700000000000);
    expect(snapshot.state.version).toBe(99);
    expect(snapshot.state.nodeId).toBe('node-x');
    expect(Object.keys(snapshot.state.entities)).toEqual(['ent-a', 'ent-b']);
    expect(snapshot.state.entities['ent-a'].metadata).toEqual({ key: 'value' });
    expect(snapshot.clusterConfig.members).toEqual(['node-x', 'node-y', 'node-z']);
    expect(snapshot.clusterConfig.jointMembers).toEqual(['node-w']);
    expect(snapshot.sessions['sess-abc'].lastSequenceNumber).toBe(42);
    expect(snapshot.sessions['sess-abc'].lastResponse).toEqual({ data: [1, 2, 3] });

    // Verify loaded snapshot matches
    const loaded = await manager.loadLatest();
    expect(loaded).toEqual(snapshot);
  });

  test('close is safe to call without initialize', async () => {
    const uninitManager = new RaftSnapshotManager(tmpDir, 100);
    // Should not throw
    await uninitManager.close();
  });
});
