/**
 * Coverage-gap tests for RaftEntityRegistry
 * (src/cluster/raft/RaftEntityRegistry.ts).
 *
 * The existing test covers proposeEntity, releaseEntity, updateEntity,
 * transferEntity, event forwarding, leader/follower routing, and dedup.
 *
 * This file covers:
 *   - setZoneTopology() (line 172)
 *   - proposeEntity/updateEntity/transferEntity: waitForEntity returns null
 *     → throws error (lines 207, 257, 283)
 *   - transferToZone(): all branches (lines 305-331)
 *   - readLocal(): leader fast path, legacy facade fallback, bounded
 *     staleness (lines 352-411)
 *   - applyRemoteUpdate: catch branch (line 454)
 *   - waitForEntity: polling + timeout paths (lines 540-544)
 */

import { EventEmitter } from 'eventemitter3';
import { RaftEntityRegistry } from '../../../../src/cluster/raft/RaftEntityRegistry';
import {
  ZoneTopologyMissingError,
  NoHealthyNodeInZoneError,
  NotFreshEnoughError,
} from '../../../../src/cluster/raft/errors';
import { EntityNotFoundError } from '../../../../src/common/errors';
import type { EntityRecord } from '../../../../src/cluster/entity/types';
import type { RaftCommand } from '../../../../src/cluster/raft/types';
import type { ZoneTopology } from '../../../../src/cluster/topology/ZoneTopology';

jest.setTimeout(15_000);

// ---------------------------------------------------------------------------
// Mock helpers (mirrors the existing test)
// ---------------------------------------------------------------------------

const NODE_ID = 'node-1';

function createMockStateMachine(entities: Map<string, EntityRecord> = new Map()) {
  const emitter = new EventEmitter();
  return {
    entities,
    getEntity: (id: string) => entities.get(id) ?? null,
    getEntityHost: (id: string) => entities.get(id)?.ownerNodeId ?? null,
    getAllKnownEntities: () => Array.from(entities.values()),
    getLocalEntities: () => Array.from(entities.values()).filter((e) => e.ownerNodeId === NODE_ID),
    getEntitiesByNode: (nodeId: string) => Array.from(entities.values()).filter((e) => e.ownerNodeId === nodeId),
    getEntitiesByPrefix: (prefix: string) => Array.from(entities.values()).filter((e) => e.entityId.startsWith(prefix)),
    exportSnapshot: () => ({ timestamp: Date.now(), version: 1, entities: Object.fromEntries(entities), nodeId: NODE_ID }),
    importSnapshot: jest.fn(),
    on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
    off: (event: string, listener: (...args: unknown[]) => void) => emitter.off(event, listener),
  };
}

function createMockRaftNode(
  sm = createMockStateMachine(),
  isLeader = true,
) {
  const applyCommand = (cmd: RaftCommand) => {
    if (cmd.type !== 'entity-update') return;
    const u = cmd.update;
    const now = Date.now();
    switch (u.operation) {
      case 'CREATE': {
        const record: EntityRecord = {
          entityId: u.entityId,
          ownerNodeId: u.ownerNodeId ?? NODE_ID,
          version: 1, createdAt: now, lastUpdated: now,
          metadata: u.metadata,
          ...(u.expiresAt != null ? { expiresAt: u.expiresAt } : {}),
        };
        sm.entities.set(u.entityId, record);
        break;
      }
      case 'DELETE': sm.entities.delete(u.entityId); break;
      case 'UPDATE': {
        const ex = sm.entities.get(u.entityId);
        if (ex) {
          sm.entities.set(u.entityId, {
            ...ex, version: ex.version + 1, lastUpdated: now,
            metadata: { ...ex.metadata, ...u.metadata },
          });
        }
        break;
      }
      case 'TRANSFER': {
        const ex = sm.entities.get(u.entityId);
        if (ex) sm.entities.set(u.entityId, { ...ex, ownerNodeId: u.ownerNodeId!, version: ex.version + 1, lastUpdated: now });
        break;
      }
    }
  };

  return {
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    propose: jest.fn().mockImplementation(async (cmd: RaftCommand) => { applyCommand(cmd); return { index: 1, result: null }; }),
    proposeWithDedup: jest.fn().mockImplementation(async (_sid: string, _seq: number, cmd: RaftCommand) => {
      applyCommand(cmd); return { index: 1, result: null };
    }),
    readIndex: jest.fn().mockResolvedValue(1),
    isLeader: jest.fn().mockReturnValue(isLeader),
    getLeaderId: jest.fn().mockReturnValue(NODE_ID),
    getStateMachine: () => sm,
  };
}

async function makeRegistry(node: ReturnType<typeof createMockRaftNode>): Promise<RaftEntityRegistry> {
  const reg = new RaftEntityRegistry(NODE_ID, node);
  await reg.start();
  return reg;
}

// ---------------------------------------------------------------------------
// setZoneTopology (line 172)
// ---------------------------------------------------------------------------

describe('RaftEntityRegistry.setZoneTopology()', () => {
  it('wires the topology without throwing', async () => {
    const node = createMockRaftNode();
    const reg = await makeRegistry(node);
    const topo = { getLocalZone: () => 'a', getZoneFor: () => 'a', getAllZones: () => ['a'], getMinZonesForQuorum: () => 1 } as unknown as ZoneTopology;
    expect(() => reg.setZoneTopology(topo)).not.toThrow();
    await reg.stop();
  });
});

// ---------------------------------------------------------------------------
// proposeEntity/updateEntity/transferEntity: waitForEntity returns null
// (lines 207, 257, 283) — short-circuit waitForEntity via mock
// ---------------------------------------------------------------------------

describe('RaftEntityRegistry — waitForEntity returns null (error branches)', () => {
  it('proposeEntity throws when entity never appears after proposal (line 207)', async () => {
    const sm = createMockStateMachine();
    const node = createMockRaftNode(sm);
    // Override getEntity to always return null (entity never appears)
    (sm as any).getEntity = jest.fn().mockReturnValue(null);
    const reg = await makeRegistry(node);
    // Override waitForEntity so the test runs quickly
    (reg as any).waitForEntity = jest.fn().mockResolvedValue(null);

    await expect(reg.proposeEntity('ghost')).rejects.toThrow(/not found after proposal/);
    await reg.stop();
  });

  it('updateEntity throws EntityNotFoundError when entity disappears after update (line 257)', async () => {
    const sm = createMockStateMachine();
    // Seed entity so the ownership check passes
    sm.entities.set('existing', {
      entityId: 'existing', ownerNodeId: NODE_ID, version: 1,
      createdAt: Date.now(), lastUpdated: Date.now(), metadata: {},
    });
    const node = createMockRaftNode(sm);
    const reg = await makeRegistry(node);
    (reg as any).waitForEntity = jest.fn().mockResolvedValue(null);

    await expect(reg.updateEntity('existing', { x: 1 })).rejects.toThrow(EntityNotFoundError);
    await reg.stop();
  });

  it('transferEntity throws EntityNotFoundError when entity disappears after transfer (line 283)', async () => {
    const sm = createMockStateMachine();
    sm.entities.set('transferable', {
      entityId: 'transferable', ownerNodeId: NODE_ID, version: 1,
      createdAt: Date.now(), lastUpdated: Date.now(), metadata: {},
    });
    const node = createMockRaftNode(sm);
    const reg = await makeRegistry(node);
    (reg as any).waitForEntity = jest.fn().mockResolvedValue(null);

    await expect(reg.transferEntity('transferable', 'node-2')).rejects.toThrow(EntityNotFoundError);
    await reg.stop();
  });
});

// ---------------------------------------------------------------------------
// waitForEntity: polling + timeout (lines 540-544)
// ---------------------------------------------------------------------------

describe('RaftEntityRegistry — waitForEntity polling + timeout', () => {
  it('polls until entity appears (covers the setTimeout line)', async () => {
    const sm = createMockStateMachine();
    const node = createMockRaftNode(sm);
    const reg = await makeRegistry(node);

    // Return null for the first 2 calls, then return a record.
    // This guarantees at least one iteration of the polling loop runs.
    const entityId = 'polled-entity';
    const fakeRecord: EntityRecord = {
      entityId, ownerNodeId: NODE_ID, version: 1,
      createdAt: Date.now(), lastUpdated: Date.now(), metadata: {},
    };
    let callCount = 0;
    jest.spyOn(sm, 'getEntity').mockImplementation((id: string) => {
      if (id === entityId && callCount++ >= 2) return fakeRecord;
      return null;
    });

    const result = await (reg as any).waitForEntity(entityId, 500);
    expect(result).not.toBeNull();
    expect(result!.entityId).toBe(entityId);
    await reg.stop();
  });

  it('returns null after timeout when entity never appears (line 544)', async () => {
    const sm = createMockStateMachine();
    // Override getEntity to always return null
    (sm as any).getEntity = jest.fn().mockReturnValue(null);
    const node = createMockRaftNode(sm);
    const reg = await makeRegistry(node);

    // Timeout=0 skips the polling loop and falls through to final return
    const result = await (reg as any).waitForEntity('never-exists', 0);
    expect(result).toBeNull();
    await reg.stop();
  });
});

// ---------------------------------------------------------------------------
// transferToZone (lines 305-331)
// ---------------------------------------------------------------------------

function makeZoneTopology(nodeZones: Record<string, string>, zoneState: Record<string, 'healthy' | 'degraded' | 'down'> = {}): ZoneTopology {
  return {
    getLocalZone: () => 'zone-a',
    getZoneFor: (nodeId: string) => nodeZones[nodeId] ?? null,
    getAllZones: () => Array.from(new Set(Object.values(nodeZones))),
    getMinZonesForQuorum: () => 1,
    getZoneState: (zone: string) => zoneState[zone] ?? 'healthy',
    getNodesInZone: (zone: string) => Object.entries(nodeZones).filter(([, z]) => z === zone).map(([id]) => id),
    on: jest.fn(), off: jest.fn(), emit: jest.fn(),
  } as unknown as ZoneTopology;
}

describe('RaftEntityRegistry.transferToZone()', () => {
  it('throws ZoneTopologyMissingError when no topology is wired', async () => {
    const node = createMockRaftNode();
    const reg = await makeRegistry(node);
    await expect(reg.transferToZone('e1', 'zone-b')).rejects.toThrow(ZoneTopologyMissingError);
    await reg.stop();
  });

  it('throws NoHealthyNodeInZoneError when target zone is down', async () => {
    const node = createMockRaftNode();
    const reg = await makeRegistry(node);
    reg.setZoneTopology(makeZoneTopology({ 'node-2': 'zone-b' }, { 'zone-b': 'down' }));
    await expect(reg.transferToZone('e1', 'zone-b')).rejects.toThrow(NoHealthyNodeInZoneError);
    await reg.stop();
  });

  it('throws NoHealthyNodeInZoneError when no candidates after filtering', async () => {
    const node = createMockRaftNode();
    const reg = await makeRegistry(node);
    // All nodes in zone-b are excluded
    reg.setZoneTopology(makeZoneTopology({ 'node-2': 'zone-b' }));
    await expect(
      reg.transferToZone('e1', 'zone-b', { excludeNodes: ['node-2'] }),
    ).rejects.toThrow(NoHealthyNodeInZoneError);
    await reg.stop();
  });

  it('transfers entity to the first alphabetic candidate in the target zone', async () => {
    const sm = createMockStateMachine();
    sm.entities.set('e1', {
      entityId: 'e1', ownerNodeId: NODE_ID, version: 1,
      createdAt: Date.now(), lastUpdated: Date.now(), metadata: {},
    });
    const node = createMockRaftNode(sm);
    const reg = await makeRegistry(node);
    reg.setZoneTopology(makeZoneTopology({ 'node-2': 'zone-b', 'node-3': 'zone-b' }));

    const result = await reg.transferToZone('e1', 'zone-b');
    expect(result.ownerNodeId).toBe('node-2'); // alphabetically first
    await reg.stop();
  });
});

// ---------------------------------------------------------------------------
// readLocal (lines 352-411)
// ---------------------------------------------------------------------------

describe('RaftEntityRegistry.readLocal()', () => {
  it('leader fast path: returns entity directly without checking staleness', async () => {
    const sm = createMockStateMachine();
    sm.entities.set('r1', {
      entityId: 'r1', ownerNodeId: NODE_ID, version: 1,
      createdAt: Date.now(), lastUpdated: Date.now(), metadata: {},
    });
    const node = createMockRaftNode(sm, /* isLeader= */ true);
    const reg = await makeRegistry(node);

    const result = await reg.readLocal('r1', { maxStalenessMs: 100 });
    expect(result?.entityId).toBe('r1');
    // readIndex should NOT be called on the leader fast path
    expect(node.readIndex).not.toHaveBeenCalled();
    await reg.stop();
  });

  it('follower: legacy facade → fallbackToLeader=true uses readIndex', async () => {
    const sm = createMockStateMachine();
    sm.entities.set('r2', {
      entityId: 'r2', ownerNodeId: NODE_ID, version: 1,
      createdAt: Date.now(), lastUpdated: Date.now(), metadata: {},
    });
    // Follower node WITHOUT the extended accessors (legacy facade)
    const node = {
      ...createMockRaftNode(sm, false),
      getLastLeaderHeartbeatAtMs: undefined,
      getLastKnownLeaderCommit: undefined,
      getLastApplied: undefined,
    };
    const reg = await makeRegistry(node as any);

    const result = await reg.readLocal('r2', { maxStalenessMs: 100, fallbackToLeader: true });
    expect(result?.entityId).toBe('r2');
    expect(node.readIndex).toHaveBeenCalled();
    await reg.stop();
  });

  it('follower: legacy facade → fallbackToLeader=false throws NotFreshEnoughError', async () => {
    const sm = createMockStateMachine();
    const node = {
      ...createMockRaftNode(sm, false),
      getLastLeaderHeartbeatAtMs: undefined,
      getLastKnownLeaderCommit: undefined,
      getLastApplied: undefined,
    };
    const reg = await makeRegistry(node as any);

    await expect(
      reg.readLocal('any', { maxStalenessMs: 100, fallbackToLeader: false }),
    ).rejects.toThrow(NotFreshEnoughError);
    await reg.stop();
  });

  it('follower with fresh state: serves from local without readIndex', async () => {
    const sm = createMockStateMachine();
    sm.entities.set('fresh', {
      entityId: 'fresh', ownerNodeId: NODE_ID, version: 1,
      createdAt: Date.now(), lastUpdated: Date.now(), metadata: {},
    });
    const now = Date.now();
    const node = {
      ...createMockRaftNode(sm, false),
      getLastLeaderHeartbeatAtMs: jest.fn().mockReturnValue(now - 10), // 10ms ago — fresh
      getLastKnownLeaderCommit: jest.fn().mockReturnValue(5),
      getLastApplied: jest.fn().mockReturnValue(5),
    };
    const reg = await makeRegistry(node as any);

    const result = await reg.readLocal('fresh', { maxStalenessMs: 5000 }); // generous staleness
    expect(result?.entityId).toBe('fresh');
    expect(node.readIndex).not.toHaveBeenCalled();
    await reg.stop();
  });

  it('follower: stale state → fallbackToLeader=true falls back via readIndex', async () => {
    const sm = createMockStateMachine();
    sm.entities.set('stale-entity', {
      entityId: 'stale-entity', ownerNodeId: NODE_ID, version: 1,
      createdAt: Date.now(), lastUpdated: Date.now(), metadata: {},
    });
    const now = Date.now();
    const node = {
      ...createMockRaftNode(sm, false),
      getLastLeaderHeartbeatAtMs: jest.fn().mockReturnValue(now - 5000), // 5s ago — stale
      getLastKnownLeaderCommit: jest.fn().mockReturnValue(5),
      getLastApplied: jest.fn().mockReturnValue(5),
    };
    const reg = await makeRegistry(node as any);

    const result = await reg.readLocal('stale-entity', { maxStalenessMs: 100, fallbackToLeader: true });
    expect(result?.entityId).toBe('stale-entity');
    expect(node.readIndex).toHaveBeenCalled();
    await reg.stop();
  });

  it('follower: stale state → fallbackToLeader=false throws NotFreshEnoughError', async () => {
    const sm = createMockStateMachine();
    const now = Date.now();
    const node = {
      ...createMockRaftNode(sm, false),
      getLastLeaderHeartbeatAtMs: jest.fn().mockReturnValue(now - 5000),
      getLastKnownLeaderCommit: jest.fn().mockReturnValue(5),
      getLastApplied: jest.fn().mockReturnValue(5),
    };
    const reg = await makeRegistry(node as any);

    await expect(
      reg.readLocal('any', { maxStalenessMs: 100, fallbackToLeader: false }),
    ).rejects.toThrow(NotFreshEnoughError);
    await reg.stop();
  });
});

// ---------------------------------------------------------------------------
// applyRemoteUpdate: catch branch (line 454)
// ---------------------------------------------------------------------------

describe('RaftEntityRegistry.applyRemoteUpdate()', () => {
  it('returns false when proposeUpdate throws', async () => {
    const node = createMockRaftNode();
    // Make proposeWithDedup always throw
    node.proposeWithDedup.mockRejectedValue(new Error('raft unavailable'));
    const reg = await makeRegistry(node);

    const result = await reg.applyRemoteUpdate({
      entityId: 'x', ownerNodeId: NODE_ID, version: 0,
      timestamp: Date.now(), operation: 'UPDATE', metadata: {},
    });
    expect(result).toBe(false);
    await reg.stop();
  });

  it('returns true when proposeUpdate succeeds', async () => {
    const node = createMockRaftNode();
    const reg = await makeRegistry(node);
    const result = await reg.applyRemoteUpdate({
      entityId: 'y', ownerNodeId: NODE_ID, version: 0,
      timestamp: Date.now(), operation: 'CREATE',
    });
    expect(result).toBe(true);
    await reg.stop();
  });
});
