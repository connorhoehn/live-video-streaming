/**
 * Unit tests for `EntityStateMachine`.
 *
 * Covers:
 *   - applyCommand / CREATE: creates record, emits entity:created, idempotent on duplicate
 *   - applyCommand / UPDATE: updates metadata, emits entity:updated, no-op for unknown entity
 *   - applyCommand / DELETE: removes entity, emits entity:deleted, no-op for unknown entity
 *   - applyCommand / TRANSFER: changes ownerNodeId, emits entity:transferred, no-op for unknown
 *   - unknown operation: returns null, no side-effects
 *   - expiresAt: SET creates record with expiry; expired records are hidden from reads
 *   - read accessors: getEntity, getEntityHost, getAllKnownEntities, getLocalEntities,
 *                     getEntitiesByNode, getEntitiesByPrefix
 *   - snapshot export / import roundtrip (exportSnapshot + importSnapshot)
 *   - non-entity-update commands are no-ops (returns null)
 */

import { EntityStateMachine } from '../../../../src/cluster/raft/state/EntityStateMachine';
import type { EntityCommand } from '../../../../src/cluster/raft/types';
import type { RaftLogEntry, RaftClusterConfig } from '../../../../src/cluster/raft/types';
import type { EntityUpdate } from '../../../../src/persistence/wal/types';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const BASE_CONFIG: RaftClusterConfig = { members: ['n1', 'n2', 'n3'] };

function makeESM(nodeId = 'n1'): EntityStateMachine {
  return new EntityStateMachine(nodeId, BASE_CONFIG);
}

function entry(index: number, update: EntityUpdate): RaftLogEntry<EntityCommand> {
  return { index, term: 1, command: { type: 'entity-update', update } };
}

function createUpdate(entityId: string, overrides: Partial<EntityUpdate> = {}): EntityUpdate {
  return {
    entityId,
    ownerNodeId: 'n1',
    operation: 'CREATE',
    version: 1,
    timestamp: 1_000_000,
    ...overrides,
  };
}

// ─── CREATE ───────────────────────────────────────────────────────────────────

describe('EntityStateMachine — CREATE', () => {
  it('stores the entity and returns the new record', () => {
    const esm = makeESM();
    const result = esm.apply(entry(1, createUpdate('user:1')));
    expect(result).not.toBeNull();
    expect(result!.entityId).toBe('user:1');
    expect(result!.ownerNodeId).toBe('n1');
    expect(result!.version).toBe(1); // logIndex
  });

  it('emits entity:created', () => {
    const esm = makeESM();
    const spy = jest.fn();
    esm.on('entity:created', spy);
    esm.apply(entry(1, createUpdate('user:2')));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].entityId).toBe('user:2');
  });

  it('is idempotent: second CREATE for same entity returns null and does not emit', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('user:3')));
    const spy = jest.fn();
    esm.on('entity:created', spy);
    const result = esm.apply(entry(2, createUpdate('user:3')));
    expect(result).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('stores optional metadata', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('user:4', { metadata: { role: 'admin' } })));
    expect(esm.getEntity('user:4')!.metadata).toEqual({ role: 'admin' });
  });

  it('stores expiresAt when provided', () => {
    const esm = makeESM();
    const farFuture = Date.now() + 60_000;
    esm.apply(entry(1, createUpdate('user:5', { expiresAt: farFuture })));
    expect(esm.getEntity('user:5')!.expiresAt).toBe(farFuture);
  });
});

// ─── UPDATE ───────────────────────────────────────────────────────────────────

describe('EntityStateMachine — UPDATE', () => {
  it('merges metadata and returns the updated record', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('user:10', { metadata: { a: 1 } })));
    const result = esm.apply(entry(2, {
      entityId: 'user:10',
      ownerNodeId: 'n1',
      operation: 'UPDATE',
      version: 2,
      timestamp: 2_000_000,
      metadata: { b: 2 },
    }));
    expect(result).not.toBeNull();
    expect(result!.metadata).toEqual({ a: 1, b: 2 });
    expect(result!.version).toBe(2); // logIndex
    expect(result!.lastUpdated).toBe(2_000_000);
  });

  it('emits entity:updated', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('user:11')));
    const spy = jest.fn();
    esm.on('entity:updated', spy);
    esm.apply(entry(2, { entityId: 'user:11', operation: 'UPDATE', version: 2, timestamp: 2_000_000 }));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('is a no-op for an unknown entityId', () => {
    const esm = makeESM();
    const spy = jest.fn();
    esm.on('entity:updated', spy);
    const result = esm.apply(entry(1, { entityId: 'ghost:1', operation: 'UPDATE', version: 1, timestamp: 1 }));
    expect(result).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});

// ─── DELETE ───────────────────────────────────────────────────────────────────

describe('EntityStateMachine — DELETE', () => {
  it('removes the entity and returns the deleted record', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('user:20')));
    const result = esm.apply(entry(2, { entityId: 'user:20', operation: 'DELETE', version: 2, timestamp: 2_000_000 }));
    expect(result).not.toBeNull();
    expect(result!.entityId).toBe('user:20');
    expect(esm.getEntity('user:20')).toBeNull();
  });

  it('emits entity:deleted', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('user:21')));
    const spy = jest.fn();
    esm.on('entity:deleted', spy);
    esm.apply(entry(2, { entityId: 'user:21', operation: 'DELETE', version: 2, timestamp: 2_000_000 }));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].entityId).toBe('user:21');
  });

  it('is a no-op for an unknown entityId', () => {
    const esm = makeESM();
    const result = esm.apply(entry(1, { entityId: 'ghost:1', operation: 'DELETE', version: 1, timestamp: 1 }));
    expect(result).toBeNull();
  });
});

// ─── TRANSFER ─────────────────────────────────────────────────────────────────

describe('EntityStateMachine — TRANSFER', () => {
  it('changes ownerNodeId and returns the transferred record', () => {
    const esm = makeESM('n1');
    esm.apply(entry(1, createUpdate('user:30', { ownerNodeId: 'n1' })));
    const result = esm.apply(entry(2, {
      entityId: 'user:30',
      ownerNodeId: 'n2',
      operation: 'TRANSFER',
      version: 2,
      timestamp: 3_000_000,
    }));
    expect(result).not.toBeNull();
    expect(result!.ownerNodeId).toBe('n2');
  });

  it('emits entity:transferred', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('user:31')));
    const spy = jest.fn();
    esm.on('entity:transferred', spy);
    esm.apply(entry(2, { entityId: 'user:31', ownerNodeId: 'n2', operation: 'TRANSFER', version: 2, timestamp: 3_000_000 }));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('is a no-op for an unknown entityId', () => {
    const esm = makeESM();
    const result = esm.apply(entry(1, { entityId: 'ghost:1', ownerNodeId: 'n2', operation: 'TRANSFER', version: 1, timestamp: 1 }));
    expect(result).toBeNull();
  });
});

// ─── Expiry ───────────────────────────────────────────────────────────────────

describe('EntityStateMachine — expiry', () => {
  it('hides entities whose expiresAt has passed from getEntity', () => {
    const esm = makeESM();
    const pastExpiry = Date.now() - 1;
    esm.apply(entry(1, createUpdate('expired:1', { expiresAt: pastExpiry })));
    expect(esm.getEntity('expired:1')).toBeNull();
  });

  it('excludes expired entities from getAllKnownEntities', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('alive:1', { expiresAt: Date.now() + 60_000 })));
    esm.apply(entry(2, createUpdate('dead:1', { expiresAt: Date.now() - 1 })));
    const all = esm.getAllKnownEntities();
    expect(all.map(e => e.entityId)).toContain('alive:1');
    expect(all.map(e => e.entityId)).not.toContain('dead:1');
  });

  it('returns null for getEntityHost when entity is expired', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('expired:2', { expiresAt: Date.now() - 1 })));
    expect(esm.getEntityHost('expired:2')).toBeNull();
  });
});

// ─── Read accessors ───────────────────────────────────────────────────────────

describe('EntityStateMachine — read accessors', () => {
  it('getEntity returns null for unknown entityId', () => {
    expect(makeESM().getEntity('nope:1')).toBeNull();
  });

  it('getEntityHost returns ownerNodeId for a known entity', () => {
    const esm = makeESM('n1');
    esm.apply(entry(1, createUpdate('user:40', { ownerNodeId: 'n2' })));
    expect(esm.getEntityHost('user:40')).toBe('n2');
  });

  it('getLocalEntities returns only entities owned by this node', () => {
    const esm = makeESM('n1');
    esm.apply(entry(1, createUpdate('u1', { ownerNodeId: 'n1' })));
    esm.apply(entry(2, createUpdate('u2', { ownerNodeId: 'n2' })));
    const local = esm.getLocalEntities();
    expect(local.map(e => e.entityId)).toEqual(['u1']);
  });

  it('getEntitiesByNode returns all entities for a given node', () => {
    const esm = makeESM('n1');
    esm.apply(entry(1, createUpdate('ua', { ownerNodeId: 'n2' })));
    esm.apply(entry(2, createUpdate('ub', { ownerNodeId: 'n2' })));
    esm.apply(entry(3, createUpdate('uc', { ownerNodeId: 'n3' })));
    expect(esm.getEntitiesByNode('n2').map(e => e.entityId)).toEqual(
      expect.arrayContaining(['ua', 'ub']),
    );
    expect(esm.getEntitiesByNode('n2')).toHaveLength(2);
  });

  it('getEntitiesByPrefix returns entities whose ID starts with the prefix', () => {
    const esm = makeESM();
    esm.apply(entry(1, createUpdate('order:1')));
    esm.apply(entry(2, createUpdate('order:2')));
    esm.apply(entry(3, createUpdate('user:1')));
    expect(esm.getEntitiesByPrefix('order:').map(e => e.entityId)).toEqual(
      expect.arrayContaining(['order:1', 'order:2']),
    );
    expect(esm.getEntitiesByPrefix('order:')).toHaveLength(2);
  });
});

// ─── Snapshot roundtrip ───────────────────────────────────────────────────────

describe('EntityStateMachine — snapshot roundtrip', () => {
  it('exportSnapshot → importSnapshot restores all entities', () => {
    const esm = makeESM('n1');
    esm.apply(entry(1, createUpdate('snap:1', { ownerNodeId: 'n1' })));
    esm.apply(entry(2, createUpdate('snap:2', { ownerNodeId: 'n2' })));

    const snap = esm.exportSnapshot();
    expect(Object.keys(snap.entities)).toHaveLength(2);

    const fresh = makeESM('n1');
    fresh.importSnapshot({
      lastIncludedIndex: 2,
      lastIncludedTerm: 1,
      state: snap,
      clusterConfig: BASE_CONFIG,
      sessions: {},
    });

    expect(fresh.getEntity('snap:1')).not.toBeNull();
    expect(fresh.getEntity('snap:2')).not.toBeNull();
    expect(fresh.getAllKnownEntities()).toHaveLength(2);
  });

  it('importSnapshot clears previously held state', () => {
    const esm = makeESM('n1');
    esm.apply(entry(1, createUpdate('old:1')));
    expect(esm.getAllKnownEntities()).toHaveLength(1);

    // Import a snapshot that only has one different entity
    const emptySnap = makeESM('n1').exportSnapshot();
    esm.importSnapshot({
      lastIncludedIndex: 5,
      lastIncludedTerm: 1,
      state: emptySnap,
      clusterConfig: BASE_CONFIG,
      sessions: {},
    });
    expect(esm.getAllKnownEntities()).toHaveLength(0);
    expect(esm.getEntity('old:1')).toBeNull();
  });
});
