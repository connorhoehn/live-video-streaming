/**
 * RaftEntityRegistry unit tests.
 *
 * Uses a mock RaftNode whose `propose`/`proposeWithDedup` immediately apply
 * the command to an in-memory entity map, simulating what the Raft state
 * machine would do after commit. This lets us test the registry's error
 * handling, event forwarding, leader/follower routing, and dedup sequencing
 * without a real Raft cluster.
 */

import { EventEmitter } from 'eventemitter3';
import { RaftEntityRegistry } from '../../../../src/cluster/raft/RaftEntityRegistry';
import { NotLeaderError } from '../../../../src/cluster/raft/errors';
import {
  EntityAlreadyExistsError,
  EntityNotFoundError,
  NotOwnedByNodeError,
} from '../../../../src/common/errors';
import type { EntityRecord } from '../../../../src/cluster/entity/types';
import type { RaftCommand } from '../../../../src/cluster/raft/types';

jest.setTimeout(10_000);

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

const NODE_ID = 'node-1';

function createMockStateMachine() {
  const entities = new Map<string, EntityRecord>();
  const emitter = new EventEmitter();

  return {
    entities,
    emitter,

    getEntity: (id: string) => entities.get(id) ?? null,
    getEntityHost: (id: string) => entities.get(id)?.ownerNodeId ?? null,
    getAllKnownEntities: () => Array.from(entities.values()),
    getLocalEntities: () => Array.from(entities.values()).filter((e) => e.ownerNodeId === NODE_ID),
    getEntitiesByNode: (nodeId: string) =>
      Array.from(entities.values()).filter((e) => e.ownerNodeId === nodeId),
    getEntitiesByPrefix: (prefix: string) =>
      Array.from(entities.values()).filter((e) => e.entityId.startsWith(prefix)),
    exportSnapshot: () => ({
      timestamp: Date.now(),
      version: 1,
      entities: Object.fromEntries(entities),
      nodeId: NODE_ID,
    }),
    importSnapshot: jest.fn(),
    on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
    off: (event: string, listener: (...args: unknown[]) => void) => emitter.off(event, listener),
  };
}

function createMockRaftNode(sm = createMockStateMachine()) {
  const applyCommand = (cmd: RaftCommand) => {
    if (cmd.type !== 'entity-update') return;
    const u = cmd.update;
    const now = Date.now();
    switch (u.operation) {
      case 'CREATE': {
        const record: EntityRecord = {
          entityId: u.entityId,
          ownerNodeId: u.ownerNodeId ?? NODE_ID,
          version: 1,
          createdAt: now,
          lastUpdated: now,
          metadata: u.metadata,
          ...(u.expiresAt != null ? { expiresAt: u.expiresAt } : {}),
        };
        sm.entities.set(u.entityId, record);
        sm.emitter.emit('entity:created', record);
        break;
      }
      case 'DELETE':
        sm.entities.delete(u.entityId);
        break;
      case 'UPDATE': {
        const existing = sm.entities.get(u.entityId);
        if (existing) {
          const updated: EntityRecord = {
            ...existing,
            version: existing.version + 1,
            lastUpdated: now,
            metadata: { ...existing.metadata, ...u.metadata },
            ...(u.expiresAt != null ? { expiresAt: u.expiresAt } : {}),
          };
          sm.entities.set(u.entityId, updated);
          sm.emitter.emit('entity:updated', updated);
        }
        break;
      }
      case 'TRANSFER': {
        const existing = sm.entities.get(u.entityId);
        if (existing) {
          const transferred: EntityRecord = {
            ...existing,
            ownerNodeId: u.ownerNodeId!,
            version: existing.version + 1,
            lastUpdated: now,
          };
          sm.entities.set(u.entityId, transferred);
          sm.emitter.emit('entity:transferred', transferred);
        }
        break;
      }
    }
  };

  return {
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    propose: jest.fn().mockImplementation(async (cmd: RaftCommand) => {
      applyCommand(cmd);
      return { index: 1, result: null };
    }),
    proposeWithDedup: jest.fn().mockImplementation(
      async (_sid: string, _seq: number, cmd: RaftCommand) => {
        applyCommand(cmd);
        return { index: 1, result: null };
      },
    ),
    readIndex: jest.fn().mockResolvedValue(1),
    isLeader: jest.fn().mockReturnValue(true),
    getLeaderId: jest.fn().mockReturnValue(NODE_ID),
    getStateMachine: () => sm,
    _sm: sm, // expose for test inspection
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RaftEntityRegistry', () => {
  let registry: RaftEntityRegistry;
  let raftNode: ReturnType<typeof createMockRaftNode>;

  beforeEach(async () => {
    raftNode = createMockRaftNode();
    registry = new RaftEntityRegistry(NODE_ID, raftNode);
    await registry.start();
  });

  afterEach(async () => {
    await registry.stop();
  });

  // -------------------------------------------------------------------------
  // proposeEntity
  // -------------------------------------------------------------------------

  describe('proposeEntity', () => {
    it('creates an entity and returns the record', async () => {
      const record = await registry.proposeEntity('entity-1', { role: 'worker' });

      expect(record.entityId).toBe('entity-1');
      expect(record.ownerNodeId).toBe(NODE_ID);
      expect(record.metadata).toEqual({ role: 'worker' });
      expect(raftNode.proposeWithDedup).toHaveBeenCalledTimes(1);
    });

    it('throws EntityAlreadyExistsError when entity exists', async () => {
      await registry.proposeEntity('dup-1');

      await expect(registry.proposeEntity('dup-1')).rejects.toThrow(EntityAlreadyExistsError);
    });

    it('passes TTL through as expiresAt', async () => {
      const before = Date.now();
      const record = await registry.proposeEntity('ttl-entity', {}, { ttlMs: 5000 });

      expect(record.expiresAt).toBeDefined();
      expect(record.expiresAt!).toBeGreaterThanOrEqual(before + 5000);
    });
  });

  // -------------------------------------------------------------------------
  // releaseEntity
  // -------------------------------------------------------------------------

  describe('releaseEntity', () => {
    it('deletes an owned entity', async () => {
      await registry.proposeEntity('rel-1');
      expect(registry.getEntity('rel-1')).not.toBeNull();

      await registry.releaseEntity('rel-1');
      expect(registry.getEntity('rel-1')).toBeNull();
    });

    it('is idempotent for non-existent entities', async () => {
      // Should not throw
      await registry.releaseEntity('does-not-exist');
    });

    it('throws NotOwnedByNodeError when entity is owned by another node', async () => {
      // Manually insert an entity owned by a different node
      raftNode._sm.entities.set('foreign-1', {
        entityId: 'foreign-1',
        ownerNodeId: 'node-other',
        version: 1,
        createdAt: Date.now(),
        lastUpdated: Date.now(),
        metadata: {},
      });

      await expect(registry.releaseEntity('foreign-1')).rejects.toThrow(NotOwnedByNodeError);
    });
  });

  // -------------------------------------------------------------------------
  // updateEntity
  // -------------------------------------------------------------------------

  describe('updateEntity', () => {
    it('updates metadata of an owned entity', async () => {
      await registry.proposeEntity('upd-1', { key: 'old' });
      const updated = await registry.updateEntity('upd-1', { key: 'new', extra: 42 });

      expect(updated.metadata).toEqual({ key: 'new', extra: 42 });
    });

    it('throws EntityNotFoundError when entity does not exist', async () => {
      await expect(registry.updateEntity('missing', { a: 1 })).rejects.toThrow(
        EntityNotFoundError,
      );
    });

    it('throws NotOwnedByNodeError when entity is owned by another node', async () => {
      raftNode._sm.entities.set('foreign-upd', {
        entityId: 'foreign-upd',
        ownerNodeId: 'node-other',
        version: 1,
        createdAt: Date.now(),
        lastUpdated: Date.now(),
        metadata: {},
      });

      await expect(registry.updateEntity('foreign-upd', { a: 1 })).rejects.toThrow(
        NotOwnedByNodeError,
      );
    });
  });

  // -------------------------------------------------------------------------
  // transferEntity
  // -------------------------------------------------------------------------

  describe('transferEntity', () => {
    it('changes the owner to the target node', async () => {
      await registry.proposeEntity('xfer-1', { val: 'data' });
      const record = await registry.transferEntity('xfer-1', 'node-2');

      expect(record.ownerNodeId).toBe('node-2');
      expect(record.entityId).toBe('xfer-1');
    });

    it('throws EntityNotFoundError when entity does not exist', async () => {
      await expect(registry.transferEntity('missing', 'node-2')).rejects.toThrow(
        EntityNotFoundError,
      );
    });

    it('throws NotOwnedByNodeError when entity is owned by another node', async () => {
      raftNode._sm.entities.set('foreign-xfer', {
        entityId: 'foreign-xfer',
        ownerNodeId: 'node-other',
        version: 1,
        createdAt: Date.now(),
        lastUpdated: Date.now(),
        metadata: {},
      });

      await expect(registry.transferEntity('foreign-xfer', 'node-3')).rejects.toThrow(
        NotOwnedByNodeError,
      );
    });
  });

  // -------------------------------------------------------------------------
  // Read methods
  // -------------------------------------------------------------------------

  describe('read operations', () => {
    beforeEach(async () => {
      await registry.proposeEntity('read-1', { a: 1 });
      await registry.proposeEntity('read-2', { b: 2 });

      // Add an entity owned by another node
      raftNode._sm.entities.set('read-other', {
        entityId: 'read-other',
        ownerNodeId: 'node-other',
        version: 1,
        createdAt: Date.now(),
        lastUpdated: Date.now(),
        metadata: {},
      });
    });

    it('getEntity returns the record or null', () => {
      expect(registry.getEntity('read-1')).not.toBeNull();
      expect(registry.getEntity('read-1')!.entityId).toBe('read-1');
      expect(registry.getEntity('nonexistent')).toBeNull();
    });

    it('getEntityHost returns the owner nodeId or null', () => {
      expect(registry.getEntityHost('read-1')).toBe(NODE_ID);
      expect(registry.getEntityHost('nonexistent')).toBeNull();
    });

    it('getAllKnownEntities returns all entities', () => {
      const all = registry.getAllKnownEntities();
      expect(all.length).toBe(3);
    });

    it('getLocalEntities returns only entities owned by this node', () => {
      const local = registry.getLocalEntities();
      expect(local.length).toBe(2);
      expect(local.every((e) => e.ownerNodeId === NODE_ID)).toBe(true);
    });

    it('getEntitiesByNode filters by nodeId', () => {
      expect(registry.getEntitiesByNode(NODE_ID).length).toBe(2);
      expect(registry.getEntitiesByNode('node-other').length).toBe(1);
      expect(registry.getEntitiesByNode('node-absent').length).toBe(0);
    });

    it('getEntitiesByPrefix filters by prefix', () => {
      const results = registry.getEntitiesByPrefix('read-');
      expect(results.length).toBe(3);

      const results2 = registry.getEntitiesByPrefix('read-o');
      expect(results2.length).toBe(1);
      expect(results2[0].entityId).toBe('read-other');
    });
  });

  // -------------------------------------------------------------------------
  // Sync stubs
  // -------------------------------------------------------------------------

  describe('sync stubs', () => {
    it('applyRemoteUpdate proposes through Raft and returns true', async () => {
      const result = await registry.applyRemoteUpdate({
        entityId: 'ext',
        version: 1,
        timestamp: Date.now(),
        operation: 'CREATE',
      });
      expect(result).toBe(true);
    });

    it('getUpdatesAfter returns empty array', () => {
      expect(registry.getUpdatesAfter(0)).toEqual([]);
    });

    it('hasSyncAdapter returns true', () => {
      expect(registry.hasSyncAdapter()).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Snapshotting
  // -------------------------------------------------------------------------

  describe('snapshotting', () => {
    it('exportSnapshot delegates to state machine', async () => {
      await registry.proposeEntity('snap-1');
      const snapshot = registry.exportSnapshot();

      expect(snapshot.nodeId).toBe(NODE_ID);
      expect(snapshot.entities).toHaveProperty('snap-1');
    });

    it('importSnapshot delegates to state machine', async () => {
      const snapshot = {
        timestamp: Date.now(),
        version: 5,
        entities: {},
        nodeId: NODE_ID,
      };

      await registry.importSnapshot(snapshot);
      expect(raftNode._sm.importSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          lastIncludedIndex: 0,
          lastIncludedTerm: 0,
          state: snapshot,
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Event forwarding
  // -------------------------------------------------------------------------

  describe('event forwarding', () => {
    it('emits entity:created when state machine emits', async () => {
      const listener = jest.fn();
      registry.on('entity:created', listener);

      await registry.proposeEntity('evt-1');

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: 'evt-1' }),
      );
    });

    it('emits entity:updated when state machine emits', async () => {
      await registry.proposeEntity('evt-upd', { v: 1 });

      const listener = jest.fn();
      registry.on('entity:updated', listener);

      await registry.updateEntity('evt-upd', { v: 2 });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('emits entity:transferred when state machine emits', async () => {
      await registry.proposeEntity('evt-xfer');

      const listener = jest.fn();
      registry.on('entity:transferred', listener);

      await registry.transferEntity('evt-xfer', 'node-2');
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('stops forwarding events after stop()', async () => {
      const listener = jest.fn();
      registry.on('entity:created', listener);

      await registry.stop();

      // Directly emit on the state machine -- registry should not forward
      raftNode._sm.emitter.emit('entity:created', {
        entityId: 'after-stop',
        ownerNodeId: NODE_ID,
        version: 1,
        createdAt: Date.now(),
        lastUpdated: Date.now(),
      });

      expect(listener).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Follower forwarding
  // -------------------------------------------------------------------------

  describe('follower write forwarding', () => {
    it('forwards to leader via rpcRouter when not leader', async () => {
      const rpcRouter = {
        forwardWrite: jest.fn().mockResolvedValue({ success: true }),
      };
      const followerRegistry = new RaftEntityRegistry(NODE_ID, raftNode, rpcRouter);

      raftNode.isLeader.mockReturnValue(false);
      raftNode.getLeaderId.mockReturnValue('leader-1');

      // The entity won't actually exist after forwarding (mock just returns success),
      // so we need to pre-create it in the state machine for proposeEntity to find it
      // after the forward call returns. Simulate what the leader's commit would do.
      rpcRouter.forwardWrite.mockImplementation(async () => {
        raftNode._sm.entities.set('fwd-1', {
          entityId: 'fwd-1',
          ownerNodeId: NODE_ID,
          version: 1,
          createdAt: Date.now(),
          lastUpdated: Date.now(),
          metadata: {},
        });
        return { success: true };
      });

      const record = await followerRegistry.proposeEntity('fwd-1');

      expect(rpcRouter.forwardWrite).toHaveBeenCalledTimes(1);
      expect(rpcRouter.forwardWrite).toHaveBeenCalledWith(
        'leader-1',
        expect.objectContaining({
          sessionId: expect.any(String),
          sequenceNumber: 1,
          update: expect.objectContaining({
            entityId: 'fwd-1',
            operation: 'CREATE',
          }),
        }),
      );
      expect(record.entityId).toBe('fwd-1');
    });

    it('throws NotLeaderError when no leader is known', async () => {
      const followerRegistry = new RaftEntityRegistry(NODE_ID, raftNode);
      raftNode.isLeader.mockReturnValue(false);
      raftNode.getLeaderId.mockReturnValue(null);

      await expect(followerRegistry.proposeEntity('fail-1')).rejects.toThrow(NotLeaderError);
    });

    it('throws NotLeaderError when not leader and no rpcRouter provided', async () => {
      const followerRegistry = new RaftEntityRegistry(NODE_ID, raftNode);
      raftNode.isLeader.mockReturnValue(false);
      raftNode.getLeaderId.mockReturnValue('leader-2');

      await expect(followerRegistry.proposeEntity('fail-2')).rejects.toThrow(NotLeaderError);
    });

    it('throws NotLeaderError when forwarding returns raft-not-leader error', async () => {
      const rpcRouter = {
        forwardWrite: jest.fn().mockResolvedValue({
          success: false,
          errorCode: 'raft-not-leader',
          leaderId: 'leader-3',
        }),
      };
      const followerRegistry = new RaftEntityRegistry(NODE_ID, raftNode, rpcRouter);
      raftNode.isLeader.mockReturnValue(false);
      raftNode.getLeaderId.mockReturnValue('leader-2');

      await expect(followerRegistry.proposeEntity('fail-3')).rejects.toThrow(NotLeaderError);
    });

    it('throws generic error when forwarding returns non-leader error', async () => {
      const rpcRouter = {
        forwardWrite: jest.fn().mockResolvedValue({
          success: false,
          error: 'internal server error',
        }),
      };
      const followerRegistry = new RaftEntityRegistry(NODE_ID, raftNode, rpcRouter);
      raftNode.isLeader.mockReturnValue(false);
      raftNode.getLeaderId.mockReturnValue('leader-2');

      await expect(followerRegistry.proposeEntity('fail-4')).rejects.toThrow(
        'internal server error',
      );
    });
  });

  // -------------------------------------------------------------------------
  // Session dedup sequencing
  // -------------------------------------------------------------------------

  describe('session dedup', () => {
    it('proposeWithDedup is called with incrementing sequence numbers', async () => {
      await registry.proposeEntity('seq-1');
      await registry.proposeEntity('seq-2');
      await registry.proposeEntity('seq-3');

      expect(raftNode.proposeWithDedup).toHaveBeenCalledTimes(3);

      const calls = raftNode.proposeWithDedup.mock.calls;
      // All calls share the same sessionId
      const sessionId = calls[0][0];
      expect(typeof sessionId).toBe('string');
      expect(sessionId.length).toBeGreaterThan(0);

      expect(calls[0][0]).toBe(sessionId);
      expect(calls[1][0]).toBe(sessionId);
      expect(calls[2][0]).toBe(sessionId);

      // Sequence numbers are strictly incrementing
      expect(calls[0][1]).toBe(1);
      expect(calls[1][1]).toBe(2);
      expect(calls[2][1]).toBe(3);
    });

    it('uses proposeWithDedup (not propose) when leader', async () => {
      await registry.proposeEntity('dedup-check');

      expect(raftNode.proposeWithDedup).toHaveBeenCalledTimes(1);
      expect(raftNode.propose).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Fence entities
  // -------------------------------------------------------------------------

  describe('fence entities', () => {
    it('__fence__:lock-1 works like any normal entity', async () => {
      const fenceId = '__fence__:lock-1';
      const record = await registry.proposeEntity(fenceId, { epoch: 1 });

      expect(record.entityId).toBe(fenceId);
      expect(record.metadata).toEqual({ epoch: 1 });

      // Can look it up
      expect(registry.getEntity(fenceId)).not.toBeNull();
      expect(registry.getEntityHost(fenceId)).toBe(NODE_ID);

      // Shows up in prefix search
      const fences = registry.getEntitiesByPrefix('__fence__:');
      expect(fences.length).toBe(1);
      expect(fences[0].entityId).toBe(fenceId);

      // Can update
      const updated = await registry.updateEntity(fenceId, { epoch: 2 });
      expect(updated.metadata).toEqual({ epoch: 2 });

      // Can release
      await registry.releaseEntity(fenceId);
      expect(registry.getEntity(fenceId)).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  describe('lifecycle', () => {
    it('start() and stop() are idempotent-safe', async () => {
      // Already started in beforeEach; calling again should not throw
      await registry.start();
      await registry.stop();
      await registry.stop();
    });

    it('stop() before start() is a no-op', async () => {
      const fresh = new RaftEntityRegistry(NODE_ID, raftNode);
      await fresh.stop(); // should not throw
    });
  });
});
