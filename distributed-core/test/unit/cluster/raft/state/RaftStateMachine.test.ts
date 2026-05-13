import { RaftStateMachine } from '../../../../../src/cluster/raft/state/RaftStateMachine';
import type { RaftLogEntry, RaftClusterConfig, RaftSnapshot } from '../../../../../src/cluster/raft/types';
import type { EntityRecord, EntitySnapshot } from '../../../../../src/cluster/entity/types';

jest.setTimeout(15000);

const NODE_ID = 'node-1';

function makeConfig(members: string[] = [NODE_ID]): RaftClusterConfig {
  return { members };
}

function makeCreateEntry(
  index: number,
  term: number,
  entityId: string,
  ownerNodeId: string = NODE_ID,
  metadata: Record<string, any> = {},
  expiresAt?: number,
): RaftLogEntry {
  return {
    index,
    term,
    command: {
      type: 'entity-update',
      update: {
        entityId,
        ownerNodeId,
        version: index,
        timestamp: Date.now(),
        operation: 'CREATE',
        metadata,
        ...(expiresAt != null ? { expiresAt } : {}),
      },
    },
  };
}

function makeUpdateEntry(
  index: number,
  term: number,
  entityId: string,
  metadata: Record<string, any> = {},
  expiresAt?: number,
): RaftLogEntry {
  return {
    index,
    term,
    command: {
      type: 'entity-update',
      update: {
        entityId,
        version: index,
        timestamp: Date.now(),
        operation: 'UPDATE',
        metadata,
        ...(expiresAt != null ? { expiresAt } : {}),
      },
    },
  };
}

function makeDeleteEntry(
  index: number,
  term: number,
  entityId: string,
): RaftLogEntry {
  return {
    index,
    term,
    command: {
      type: 'entity-update',
      update: {
        entityId,
        version: index,
        timestamp: Date.now(),
        operation: 'DELETE',
      },
    },
  };
}

function makeTransferEntry(
  index: number,
  term: number,
  entityId: string,
  targetNodeId: string,
): RaftLogEntry {
  return {
    index,
    term,
    command: {
      type: 'entity-update',
      update: {
        entityId,
        ownerNodeId: targetNodeId,
        version: index,
        timestamp: Date.now(),
        operation: 'TRANSFER',
      },
    },
  };
}

function makeNoopEntry(index: number, term: number): RaftLogEntry {
  return { index, term, command: { type: 'noop' } };
}

function makeConfigChangeEntry(
  index: number,
  term: number,
  config: RaftClusterConfig,
): RaftLogEntry {
  return { index, term, command: { type: 'config-change', config } };
}

describe('RaftStateMachine', () => {
  let sm: RaftStateMachine;

  beforeEach(() => {
    sm = new RaftStateMachine(NODE_ID, makeConfig());
  });

  // -----------------------------------------------------------------------
  // Apply CREATE
  // -----------------------------------------------------------------------

  describe('apply CREATE', () => {
    it('creates an entity and emits entity:created', () => {
      const events: EntityRecord[] = [];
      sm.on('entity:created', (r: EntityRecord) => events.push(r));

      const entry = makeCreateEntry(1, 1, 'e1');
      const result = sm.apply(entry);

      expect(result).not.toBeNull();
      expect(result!.entityId).toBe('e1');
      expect(result!.ownerNodeId).toBe(NODE_ID);
      expect(result!.version).toBe(1); // log index

      expect(events).toHaveLength(1);
      expect(events[0].entityId).toBe('e1');

      // Entity is now readable
      const entity = sm.getEntity('e1');
      expect(entity).not.toBeNull();
      expect(entity!.entityId).toBe('e1');
    });

    it('is idempotent — duplicate create is a no-op', () => {
      const events: EntityRecord[] = [];
      sm.on('entity:created', (r: EntityRecord) => events.push(r));

      sm.apply(makeCreateEntry(1, 1, 'e1'));
      const second = sm.apply(makeCreateEntry(2, 1, 'e1'));

      expect(second).toBeNull();
      expect(events).toHaveLength(1); // only the first emitted

      // version should stay at 1 (from the first create)
      const entity = sm.getEntity('e1');
      expect(entity!.version).toBe(1);
    });

    it('stores metadata and expiresAt', () => {
      const expires = Date.now() + 60_000;
      const entry = makeCreateEntry(1, 1, 'e-ttl', NODE_ID, { role: 'worker' }, expires);
      sm.apply(entry);

      const entity = sm.getEntity('e-ttl');
      expect(entity).not.toBeNull();
      expect(entity!.metadata).toEqual({ role: 'worker' });
      expect(entity!.expiresAt).toBe(expires);
    });
  });

  // -----------------------------------------------------------------------
  // Apply UPDATE
  // -----------------------------------------------------------------------

  describe('apply UPDATE', () => {
    it('updates entity metadata and emits entity:updated', () => {
      sm.apply(makeCreateEntry(1, 1, 'e1', NODE_ID, { a: 1 }));

      const events: EntityRecord[] = [];
      sm.on('entity:updated', (r: EntityRecord) => events.push(r));

      const result = sm.apply(makeUpdateEntry(2, 1, 'e1', { b: 2 }));

      expect(result).not.toBeNull();
      expect(result!.version).toBe(2);
      expect(result!.metadata).toEqual({ a: 1, b: 2 });
      expect(events).toHaveLength(1);
    });

    it('skips update if entity does not exist', () => {
      const events: EntityRecord[] = [];
      sm.on('entity:updated', (r: EntityRecord) => events.push(r));

      const result = sm.apply(makeUpdateEntry(1, 1, 'nonexistent', { x: 1 }));
      expect(result).toBeNull();
      expect(events).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // Apply DELETE
  // -----------------------------------------------------------------------

  describe('apply DELETE', () => {
    it('removes entity and emits entity:deleted', () => {
      sm.apply(makeCreateEntry(1, 1, 'e1'));

      const events: EntityRecord[] = [];
      sm.on('entity:deleted', (r: EntityRecord) => events.push(r));

      const result = sm.apply(makeDeleteEntry(2, 1, 'e1'));

      expect(result).not.toBeNull();
      expect(result!.entityId).toBe('e1');
      expect(events).toHaveLength(1);

      // Entity should be gone
      expect(sm.getEntity('e1')).toBeNull();
    });

    it('skips delete if entity does not exist', () => {
      const events: EntityRecord[] = [];
      sm.on('entity:deleted', (r: EntityRecord) => events.push(r));

      const result = sm.apply(makeDeleteEntry(1, 1, 'nonexistent'));
      expect(result).toBeNull();
      expect(events).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // Apply TRANSFER
  // -----------------------------------------------------------------------

  describe('apply TRANSFER', () => {
    it('changes ownerNodeId and emits entity:transferred', () => {
      sm.apply(makeCreateEntry(1, 1, 'e1'));

      const events: EntityRecord[] = [];
      sm.on('entity:transferred', (r: EntityRecord) => events.push(r));

      const result = sm.apply(makeTransferEntry(2, 1, 'e1', 'node-2'));

      expect(result).not.toBeNull();
      expect(result!.ownerNodeId).toBe('node-2');
      expect(result!.version).toBe(2);
      expect(events).toHaveLength(1);
      expect(events[0].ownerNodeId).toBe('node-2');
    });

    it('skips transfer if entity does not exist', () => {
      const events: EntityRecord[] = [];
      sm.on('entity:transferred', (r: EntityRecord) => events.push(r));

      const result = sm.apply(makeTransferEntry(1, 1, 'nonexistent', 'node-2'));
      expect(result).toBeNull();
      expect(events).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // Noop and config-change
  // -----------------------------------------------------------------------

  describe('apply noop', () => {
    it('produces no side effect', () => {
      const result = sm.apply(makeNoopEntry(1, 1));
      expect(result).toBeNull();
      expect(sm.getAllKnownEntities()).toHaveLength(0);
    });
  });

  describe('apply config-change', () => {
    it('updates clusterConfig', () => {
      const newConfig: RaftClusterConfig = { members: ['node-1', 'node-2', 'node-3'] };
      sm.apply(makeConfigChangeEntry(1, 1, newConfig));

      expect(sm.clusterConfig.members).toEqual(['node-1', 'node-2', 'node-3']);
    });

    it('handles jointMembers in config-change', () => {
      const newConfig: RaftClusterConfig = {
        members: ['node-1', 'node-2'],
        jointMembers: ['node-3'],
      };
      sm.apply(makeConfigChangeEntry(1, 1, newConfig));

      expect(sm.clusterConfig.jointMembers).toEqual(['node-3']);
    });
  });

  // -----------------------------------------------------------------------
  // applyBatch
  // -----------------------------------------------------------------------

  describe('applyBatch', () => {
    it('applies entries in order', () => {
      const events: Array<{ event: string; record: EntityRecord }> = [];
      sm.on('entity:created', (r: EntityRecord) => events.push({ event: 'created', record: r }));
      sm.on('entity:updated', (r: EntityRecord) => events.push({ event: 'updated', record: r }));
      sm.on('entity:deleted', (r: EntityRecord) => events.push({ event: 'deleted', record: r }));

      sm.applyBatch([
        makeCreateEntry(1, 1, 'e1', NODE_ID, { step: 1 }),
        makeUpdateEntry(2, 1, 'e1', { step: 2 }),
        makeDeleteEntry(3, 1, 'e1'),
      ]);

      expect(events).toHaveLength(3);
      expect(events[0].event).toBe('created');
      expect(events[1].event).toBe('updated');
      expect(events[2].event).toBe('deleted');

      expect(sm.lastAppliedIndex).toBe(3);
      expect(sm.lastAppliedTerm).toBe(1);
    });
  });

  // -----------------------------------------------------------------------
  // Read methods
  // -----------------------------------------------------------------------

  describe('read methods', () => {
    beforeEach(() => {
      sm.apply(makeCreateEntry(1, 1, 'e1', NODE_ID, { type: 'worker' }));
      sm.apply(makeCreateEntry(2, 1, 'e2', 'node-2', { type: 'manager' }));
      sm.apply(makeCreateEntry(3, 1, 'prefix-a', NODE_ID));
      sm.apply(makeCreateEntry(4, 1, 'prefix-b', 'node-2'));
    });

    it('getEntity returns the entity or null', () => {
      expect(sm.getEntity('e1')).not.toBeNull();
      expect(sm.getEntity('e1')!.entityId).toBe('e1');
      expect(sm.getEntity('nonexistent')).toBeNull();
    });

    it('getEntityHost returns ownerNodeId or null', () => {
      expect(sm.getEntityHost('e1')).toBe(NODE_ID);
      expect(sm.getEntityHost('e2')).toBe('node-2');
      expect(sm.getEntityHost('nonexistent')).toBeNull();
    });

    it('getAllKnownEntities returns all non-expired entities', () => {
      const all = sm.getAllKnownEntities();
      expect(all).toHaveLength(4);
    });

    it('getLocalEntities returns entities owned by this node', () => {
      const local = sm.getLocalEntities();
      expect(local).toHaveLength(2);
      expect(local.every(e => e.ownerNodeId === NODE_ID)).toBe(true);
    });

    it('getEntitiesByNode returns entities for the given node', () => {
      const node2 = sm.getEntitiesByNode('node-2');
      expect(node2).toHaveLength(2);
      expect(node2.every(e => e.ownerNodeId === 'node-2')).toBe(true);
    });

    it('getEntitiesByPrefix returns entities matching the prefix', () => {
      const prefixed = sm.getEntitiesByPrefix('prefix-');
      expect(prefixed).toHaveLength(2);
      expect(prefixed.map(e => e.entityId).sort()).toEqual(['prefix-a', 'prefix-b']);
    });
  });

  // -----------------------------------------------------------------------
  // Expired entity filtering
  // -----------------------------------------------------------------------

  describe('expired entity filtering', () => {
    it('expired entities are filtered from reads', () => {
      const pastTime = Date.now() - 1000;
      sm.apply(makeCreateEntry(1, 1, 'expired-entity', NODE_ID, {}, pastTime));
      sm.apply(makeCreateEntry(2, 1, 'alive-entity', NODE_ID));

      expect(sm.getEntity('expired-entity')).toBeNull();
      expect(sm.getEntity('alive-entity')).not.toBeNull();

      expect(sm.getAllKnownEntities()).toHaveLength(1);
      expect(sm.getLocalEntities()).toHaveLength(1);
      expect(sm.getEntitiesByNode(NODE_ID)).toHaveLength(1);
      expect(sm.getEntitiesByPrefix('expired')).toHaveLength(0);
      expect(sm.getEntityHost('expired-entity')).toBeNull();
    });
  });

  // -----------------------------------------------------------------------
  // Snapshot export / import roundtrip
  // -----------------------------------------------------------------------

  describe('snapshot operations', () => {
    it('exportSnapshot captures current state', () => {
      sm.apply(makeCreateEntry(1, 1, 'e1', NODE_ID, { role: 'primary' }));
      sm.apply(makeCreateEntry(2, 1, 'e2', 'node-2'));

      const snapshot = sm.exportSnapshot();
      expect(snapshot.version).toBe(2); // lastAppliedIndex
      expect(snapshot.nodeId).toBe(NODE_ID);
      expect(Object.keys(snapshot.entities)).toHaveLength(2);
      expect(snapshot.entities['e1'].entityId).toBe('e1');
      expect(snapshot.entities['e2'].entityId).toBe('e2');
    });

    it('importSnapshot restores state from a RaftSnapshot', () => {
      // Apply some initial state
      sm.apply(makeCreateEntry(1, 1, 'initial-entity'));

      // Create a snapshot to import
      const snapshotState: EntitySnapshot = {
        timestamp: Date.now(),
        version: 50,
        entities: {
          'snap-e1': {
            entityId: 'snap-e1',
            ownerNodeId: NODE_ID,
            version: 10,
            createdAt: Date.now(),
            lastUpdated: Date.now(),
            metadata: { imported: true },
          },
          'snap-e2': {
            entityId: 'snap-e2',
            ownerNodeId: 'node-3',
            version: 20,
            createdAt: Date.now(),
            lastUpdated: Date.now(),
            metadata: {},
          },
        },
        nodeId: NODE_ID,
      };

      const raftSnapshot: RaftSnapshot = {
        lastIncludedIndex: 50,
        lastIncludedTerm: 5,
        state: snapshotState,
        clusterConfig: { members: ['node-1', 'node-3'] },
        sessions: {},
      };

      sm.importSnapshot(raftSnapshot);

      // Original entity should be gone
      expect(sm.getEntity('initial-entity')).toBeNull();

      // Imported entities should exist
      expect(sm.getEntity('snap-e1')).not.toBeNull();
      expect(sm.getEntity('snap-e2')).not.toBeNull();

      // Metadata is correct
      expect(sm.lastAppliedIndex).toBe(50);
      expect(sm.lastAppliedTerm).toBe(5);
      expect(sm.clusterConfig.members).toEqual(['node-1', 'node-3']);
    });

    it('exportSnapshot then importSnapshot roundtrip preserves data', () => {
      sm.apply(makeCreateEntry(1, 1, 'e1', NODE_ID, { foo: 'bar' }));
      sm.apply(makeCreateEntry(2, 2, 'e2', 'node-2', { baz: 42 }));

      const exported = sm.exportSnapshot();

      // Create a new state machine and import
      const sm2 = new RaftStateMachine(NODE_ID, makeConfig());
      const raftSnapshot: RaftSnapshot = {
        lastIncludedIndex: sm.lastAppliedIndex,
        lastIncludedTerm: sm.lastAppliedTerm,
        state: exported,
        clusterConfig: sm.clusterConfig,
        sessions: {},
      };
      sm2.importSnapshot(raftSnapshot);

      expect(sm2.getEntity('e1')!.metadata).toEqual({ foo: 'bar' });
      expect(sm2.getEntity('e2')!.metadata).toEqual({ baz: 42 });
      expect(sm2.lastAppliedIndex).toBe(2);
      expect(sm2.lastAppliedTerm).toBe(2);
    });
  });

  // -----------------------------------------------------------------------
  // __fence__:* entities
  // -----------------------------------------------------------------------

  describe('__fence__:* entities', () => {
    it('fence entities can be created, updated, and survive', () => {
      const createEvents: EntityRecord[] = [];
      const updateEvents: EntityRecord[] = [];
      sm.on('entity:created', (r: EntityRecord) => createEvents.push(r));
      sm.on('entity:updated', (r: EntityRecord) => updateEvents.push(r));

      sm.apply(makeCreateEntry(1, 1, '__fence__:leader', NODE_ID, { epoch: 1 }));
      expect(createEvents).toHaveLength(1);
      expect(createEvents[0].entityId).toBe('__fence__:leader');

      sm.apply(makeUpdateEntry(2, 1, '__fence__:leader', { epoch: 2 }));
      expect(updateEvents).toHaveLength(1);

      const fence = sm.getEntity('__fence__:leader');
      expect(fence).not.toBeNull();
      expect(fence!.metadata).toEqual({ epoch: 2 });
      expect(fence!.version).toBe(2);

      // Prefix search
      const fenced = sm.getEntitiesByPrefix('__fence__:');
      expect(fenced).toHaveLength(1);
    });
  });

  // -----------------------------------------------------------------------
  // lastAppliedIndex and lastAppliedTerm tracking
  // -----------------------------------------------------------------------

  describe('lastAppliedIndex and lastAppliedTerm', () => {
    it('starts at 0', () => {
      expect(sm.lastAppliedIndex).toBe(0);
      expect(sm.lastAppliedTerm).toBe(0);
    });

    it('updates correctly after each apply', () => {
      sm.apply(makeCreateEntry(1, 1, 'e1'));
      expect(sm.lastAppliedIndex).toBe(1);
      expect(sm.lastAppliedTerm).toBe(1);

      sm.apply(makeNoopEntry(2, 1));
      expect(sm.lastAppliedIndex).toBe(2);
      expect(sm.lastAppliedTerm).toBe(1);

      sm.apply(makeCreateEntry(3, 2, 'e2'));
      expect(sm.lastAppliedIndex).toBe(3);
      expect(sm.lastAppliedTerm).toBe(2);
    });

    it('updates even for skipped operations (nonexistent entity update)', () => {
      sm.apply(makeUpdateEntry(5, 3, 'nonexistent'));
      expect(sm.lastAppliedIndex).toBe(5);
      expect(sm.lastAppliedTerm).toBe(3);
    });
  });

  // -----------------------------------------------------------------------
  // Event emission order
  // -----------------------------------------------------------------------

  describe('event emission order', () => {
    it('matches apply order in a batch', () => {
      const eventLog: string[] = [];
      sm.on('entity:created', (r: EntityRecord) => eventLog.push(`created:${r.entityId}`));
      sm.on('entity:updated', (r: EntityRecord) => eventLog.push(`updated:${r.entityId}`));
      sm.on('entity:transferred', (r: EntityRecord) => eventLog.push(`transferred:${r.entityId}`));
      sm.on('entity:deleted', (r: EntityRecord) => eventLog.push(`deleted:${r.entityId}`));

      sm.applyBatch([
        makeCreateEntry(1, 1, 'a'),
        makeCreateEntry(2, 1, 'b'),
        makeUpdateEntry(3, 1, 'a', { x: 1 }),
        makeTransferEntry(4, 1, 'b', 'node-2'),
        makeDeleteEntry(5, 1, 'a'),
      ]);

      expect(eventLog).toEqual([
        'created:a',
        'created:b',
        'updated:a',
        'transferred:b',
        'deleted:a',
      ]);
    });
  });
});
