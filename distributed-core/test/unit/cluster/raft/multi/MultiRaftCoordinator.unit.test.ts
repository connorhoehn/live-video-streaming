/**
 * MultiRaftCoordinator unit tests.
 *
 * Exercises lifecycle, group creation/destruction, storage isolation,
 * and event emission. Uses a real RaftNode + RaftLog +
 * RaftPersistentStateStore + RaftSnapshotManager pipeline so the
 * coordinator's wiring is exercised end-to-end. RPC traffic is dropped
 * by a stub PeerMessaging — these tests do not exercise RPC behaviour,
 * which is owned by the RaftNode unit tests and F2b's router tests.
 */

import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { MultiRaftCoordinator } from '../../../../../src/cluster/raft/multi/MultiRaftCoordinator';
import { RaftGroup } from '../../../../../src/cluster/raft/multi/RaftGroup';
import { RaftRpcRouter } from '../../../../../src/cluster/raft/rpc/RaftRpcRouter';
import { RaftStateMachineBase } from '../../../../../src/cluster/raft/state/RaftStateMachineBase';
import type {
  RaftConfig,
  RaftLogEntry,
} from '../../../../../src/cluster/raft/types';
import type { ClusterManager } from '../../../../../src/cluster/ClusterManager';
import type { Transport } from '../../../../../src/transport/Transport';

jest.setTimeout(15_000);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type CounterCmd =
  | { type: 'increment'; delta: number }
  | { type: 'reset' };

class CounterStateMachine extends RaftStateMachineBase<CounterCmd, number> {
  private value = 0;
  protected applyCommand(
    command: CounterCmd,
    _entry: RaftLogEntry<CounterCmd>,
  ): number {
    if (command.type === 'increment') {
      this.value += command.delta;
    } else {
      this.value = 0;
    }
    return this.value;
  }
  protected exportUserState(): unknown {
    return { value: this.value };
  }
  protected importUserState(state: unknown): void {
    this.value = (state as { value: number }).value;
  }
  getValue(): number {
    return this.value;
  }
}

/**
 * Stub PeerMessaging — the coordinator does not require functioning
 * RPCs to construct/destroy groups. requestPeer rejects so any
 * accidental network-dependent path fails loudly.
 */
class StubPeerMessaging {
  async requestPeer(): Promise<unknown> {
    throw new Error('stub PeerMessaging: requestPeer should not be called');
  }
  onPeerRequest(): () => void {
    return () => undefined;
  }
}

function makeRouter(): RaftRpcRouter {
  // The real RaftRpcRouter only touches PeerMessaging at start/stop and
  // when requestPeer is invoked; for these tests neither happens.
  return new RaftRpcRouter(
    new StubPeerMessaging() as never,
    'node-1',
  );
}

function defaultConfig(): RaftConfig {
  return {
    timerConfig: {
      // Long timers to keep elections from firing during the test —
      // the coordinator is single-noded here so quorum is unreachable
      // anyway, but a tight timer would still produce noisy logs.
      electionTimeoutMinMs: 60_000,
      electionTimeoutMaxMs: 120_000,
      heartbeatIntervalMs: 30_000,
    },
    snapshotThreshold: 10_000,
    maxBatchSize: 100,
    preVoteEnabled: false,
    leaseReadEnabled: false,
    dataDir: '/will-be-overridden-per-group',
    maxClockDriftMs: 50,
    staleReadsAllowed: false,
    proposalTimeoutMs: 5_000,
  };
}

async function makeCoordinator(): Promise<{
  coord: MultiRaftCoordinator;
  rootDir: string;
}> {
  const rootDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `multi-raft-coord-${randomUUID()}-`),
  );
  const coord = new MultiRaftCoordinator(
    'node-1',
    {} as Transport,
    {} as ClusterManager,
    makeRouter(),
    {
      defaultRaftConfig: defaultConfig(),
      dataDir: rootDir,
    },
  );
  await coord.start();
  return { coord, rootDir };
}

async function rmDir(p: string): Promise<void> {
  await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MultiRaftCoordinator', () => {
  let coord: MultiRaftCoordinator;
  let rootDir: string;

  beforeEach(async () => {
    ({ coord, rootDir } = await makeCoordinator());
  });

  afterEach(async () => {
    await coord.stop();
    await rmDir(rootDir);
  });

  // --- Lifecycle ---

  it('start() creates the data directory and groups subdir', async () => {
    const stat = await fs.stat(path.join(rootDir, 'groups'));
    expect(stat.isDirectory()).toBe(true);
  });

  it('start() is idempotent', async () => {
    await coord.start();
    await coord.start();
    expect(coord.running).toBe(true);
  });

  it('stop() is idempotent', async () => {
    await coord.stop();
    await coord.stop();
    expect(coord.running).toBe(false);
  });

  // --- createGroup ---

  it('createGroup wires a RaftNode and registers the group', async () => {
    const sm = new CounterStateMachine({ members: ['node-1'] });
    const group = await coord.createGroup<CounterCmd, number | null>({
      groupId: 'counters',
      members: ['node-1'],
      stateMachine: sm,
    });

    expect(group).toBeInstanceOf(RaftGroup);
    expect(group.groupId).toBe('counters');
    expect(coord.getGroup('counters')).toBe(group);
    expect(coord.getGroupCount()).toBe(1);
    expect(coord.getAllGroups()).toHaveLength(1);
  });

  it('createGroup creates an isolated per-group data directory', async () => {
    const sm = new CounterStateMachine({ members: ['node-1'] });
    await coord.createGroup<CounterCmd, number | null>({
      groupId: 'g-iso',
      members: ['node-1'],
      stateMachine: sm,
    });

    const dir = path.join(rootDir, 'groups', 'g-iso');
    const stat = await fs.stat(dir);
    expect(stat.isDirectory()).toBe(true);

    // RaftLog opens (or creates) the WAL eagerly on start().
    const wal = await fs.stat(path.join(dir, 'raft.wal'));
    expect(wal.isFile()).toBe(true);
  });

  it('createGroup honours per-group config overrides except dataDir', async () => {
    const sm = new CounterStateMachine({ members: ['node-1'] });
    const group = await coord.createGroup<CounterCmd, number | null>({
      groupId: 'override',
      members: ['node-1'],
      stateMachine: sm,
      config: {
        // dataDir override here is intentionally ignored to keep
        // storage isolation enforceable by the coordinator.
        dataDir: '/totally-bogus-path',
        proposalTimeoutMs: 1234,
      },
    });

    // The underlying node should have used the coordinator-derived
    // path; this is observable via the WAL existing on disk.
    const wal = await fs.stat(
      path.join(rootDir, 'groups', 'override', 'raft.wal'),
    );
    expect(wal.isFile()).toBe(true);
    expect(group.groupId).toBe('override');
  });

  it('rejects duplicate groupId', async () => {
    const sm1 = new CounterStateMachine({ members: ['node-1'] });
    const sm2 = new CounterStateMachine({ members: ['node-1'] });
    await coord.createGroup<CounterCmd, number | null>({
      groupId: 'dup',
      members: ['node-1'],
      stateMachine: sm1,
    });
    await expect(
      coord.createGroup<CounterCmd, number | null>({
        groupId: 'dup',
        members: ['node-1'],
        stateMachine: sm2,
      }),
    ).rejects.toThrow(/already exists/i);
  });

  it('rejects an empty groupId', async () => {
    const sm = new CounterStateMachine({ members: ['node-1'] });
    await expect(
      coord.createGroup<CounterCmd, number | null>({
        groupId: '',
        members: ['node-1'],
        stateMachine: sm,
      }),
    ).rejects.toThrow(/groupId is required/i);
  });

  it('createGroup throws when coordinator is not running', async () => {
    await coord.stop();
    const sm = new CounterStateMachine({ members: ['node-1'] });
    await expect(
      coord.createGroup<CounterCmd, number | null>({
        groupId: 'late',
        members: ['node-1'],
        stateMachine: sm,
      }),
    ).rejects.toThrow(/not started/i);
  });

  it('emits group-created on createGroup', async () => {
    const sm = new CounterStateMachine({ members: ['node-1'] });
    const seen: string[] = [];
    coord.on('group-created', (e) => seen.push(e.groupId));
    await coord.createGroup<CounterCmd, number | null>({
      groupId: 'evt',
      members: ['node-1'],
      stateMachine: sm,
    });
    expect(seen).toEqual(['evt']);
  });

  // --- getGroup / getAllGroups ---

  it('getGroup returns null for unknown ids', () => {
    expect(coord.getGroup('nope')).toBeNull();
  });

  it('getAllGroups iterates registered groups', async () => {
    const a = new CounterStateMachine({ members: ['node-1'] });
    const b = new CounterStateMachine({ members: ['node-1'] });
    await coord.createGroup({
      groupId: 'a',
      members: ['node-1'],
      stateMachine: a,
    });
    await coord.createGroup({
      groupId: 'b',
      members: ['node-1'],
      stateMachine: b,
    });
    const ids = coord.getAllGroups().map((g) => g.groupId).sort();
    expect(ids).toEqual(['a', 'b']);
  });

  // --- destroyGroup ---

  it('destroyGroup stops the node, removes the data dir, and emits', async () => {
    const sm = new CounterStateMachine({ members: ['node-1'] });
    await coord.createGroup<CounterCmd, number | null>({
      groupId: 'gone',
      members: ['node-1'],
      stateMachine: sm,
    });
    const dir = path.join(rootDir, 'groups', 'gone');

    const seen: string[] = [];
    coord.on('group-destroyed', (e) => seen.push(e.groupId));

    await coord.destroyGroup('gone');

    expect(coord.getGroup('gone')).toBeNull();
    expect(coord.getGroupCount()).toBe(0);
    expect(seen).toEqual(['gone']);

    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('destroyGroup is a no-op for unknown ids', async () => {
    await expect(coord.destroyGroup('nonexistent')).resolves.toBeUndefined();
  });

  it('destroyGroup with removeData:false preserves the data dir', async () => {
    const sm = new CounterStateMachine({ members: ['node-1'] });
    await coord.createGroup<CounterCmd, number | null>({
      groupId: 'keep',
      members: ['node-1'],
      stateMachine: sm,
    });
    await coord.destroyGroup('keep', { removeData: false });
    const dir = path.join(rootDir, 'groups', 'keep');
    const stat = await fs.stat(dir);
    expect(stat.isDirectory()).toBe(true);
  });

  it('create + destroy + create same groupId leaves no resource leak', async () => {
    const sm1 = new CounterStateMachine({ members: ['node-1'] });
    await coord.createGroup<CounterCmd, number | null>({
      groupId: 'cycle',
      members: ['node-1'],
      stateMachine: sm1,
    });
    await coord.destroyGroup('cycle');

    // Recreating reuses the id without complaint.
    const sm2 = new CounterStateMachine({ members: ['node-1'] });
    const group = await coord.createGroup<CounterCmd, number | null>({
      groupId: 'cycle',
      members: ['node-1'],
      stateMachine: sm2,
    });
    expect(group).toBeInstanceOf(RaftGroup);
    expect(coord.getGroup('cycle')).toBe(group);
  });

  // --- stop() tears down all groups ---

  it('stop() destroys every still-registered group', async () => {
    const a = new CounterStateMachine({ members: ['node-1'] });
    const b = new CounterStateMachine({ members: ['node-1'] });
    await coord.createGroup({
      groupId: 'sa',
      members: ['node-1'],
      stateMachine: a,
    });
    await coord.createGroup({
      groupId: 'sb',
      members: ['node-1'],
      stateMachine: b,
    });
    expect(coord.getGroupCount()).toBe(2);

    await coord.stop();

    expect(coord.getGroupCount()).toBe(0);
    expect(coord.running).toBe(false);
  });

  // --- groupId plumbed through to RaftNode ---

  it('underlying RaftNode reports the configured groupId', async () => {
    const sm = new CounterStateMachine({ members: ['node-1'] });
    const group = await coord.createGroup<CounterCmd, number | null>({
      groupId: 'plumbing',
      members: ['node-1'],
      stateMachine: sm,
    });
    expect(group.getRaftNode().getGroupId()).toBe('plumbing');
  });
});
