import {
  StateDeltaManager,
  StateDelta,
} from '../../../../src/cluster/delta-sync/StateDelta';
import { LogicalService } from '../../../../src/cluster/introspection/ClusterIntrospection';
import { FingerprintComparison } from '../../../../src/cluster/delta-sync/StateFingerprint';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeService(id: string, version = 1, stats: Record<string, number> = {}): LogicalService {
  return {
    id,
    type: 'chat',
    nodeId: 'node-1',
    metadata: { region: 'us-east-1' },
    stats,
    lastUpdated: 1000,
    vectorClock: { 'node-1': version },
    version,
    checksum: `ck-${id}`,
    conflictPolicy: 'last-writer-wins',
  };
}

function makeComparison(overrides: Partial<FingerprintComparison> = {}): FingerprintComparison {
  return {
    identical: false,
    addedServices: [],
    removedServices: [],
    modifiedServices: [],
    hashDifferences: 0,
    ...overrides,
  };
}

function makeDelta(id: string, services: StateDelta['services'] = []): StateDelta {
  return {
    id,
    sourceNodeId: 'node-1',
    sourceFingerprint: 'fp-root',
    services,
    timestamp: Date.now(),
    version: 1,
    sequenceNumber: 1,
    vectorClockUpdates: {},
    causality: [],
    compressed: false,
    encrypted: false,
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('StateDeltaManager — operations', () => {
  let manager: StateDeltaManager;

  beforeEach(() => {
    manager = new StateDeltaManager();
  });

  // ─── generateDelta ──────────────────────────────────────────────────────────

  describe('generateDelta()', () => {
    it('generates add operations for addedServices', () => {
      const svc = makeService('svc-a');
      const [delta] = manager.generateDelta(
        [svc],
        makeComparison({ addedServices: ['svc-a'] }),
        'node-1',
        'fp-root'
      );
      expect(delta.services).toHaveLength(1);
      expect(delta.services[0].operation).toBe('add');
      expect(delta.services[0].serviceId).toBe('svc-a');
      expect(delta.services[0].service).toBe(svc);
    });

    it('generates modify operations for modifiedServices', () => {
      const svc = makeService('svc-m', 2);
      const [delta] = manager.generateDelta(
        [svc],
        makeComparison({ modifiedServices: ['svc-m'] }),
        'node-1',
        'fp-root'
      );
      expect(delta.services[0].operation).toBe('modify');
      expect(delta.services[0].previousVersion).toBe(1); // version - 1
    });

    it('generates delete operations for removedServices', () => {
      const [delta] = manager.generateDelta(
        [],
        makeComparison({ removedServices: ['svc-del'] }),
        'node-1',
        'fp-root'
      );
      expect(delta.services[0].operation).toBe('delete');
      expect(delta.services[0].serviceId).toBe('svc-del');
    });

    it('returns empty array when comparison has no changes', () => {
      const deltas = manager.generateDelta(
        [],
        makeComparison({ identical: true }),
        'node-1',
        'fp-root'
      );
      expect(deltas).toHaveLength(0);
    });

    it('splits operations into multiple deltas when maxDeltaSize is exceeded', () => {
      const smallManager = new StateDeltaManager({ maxDeltaSize: 2 });
      const services = ['s1', 's2', 's3', 's4'].map(id => makeService(id));
      const deltas = smallManager.generateDelta(
        services,
        makeComparison({ addedServices: ['s1', 's2', 's3', 's4'] }),
        'node-1',
        'fp-root'
      );
      expect(deltas).toHaveLength(2); // 4 ops / 2 per delta
      expect(deltas[0].services).toHaveLength(2);
      expect(deltas[1].services).toHaveLength(2);
    });

    it('uses patch format when includeFullServices is false', () => {
      const patchManager = new StateDeltaManager({ includeFullServices: false });
      const svc = makeService('svc-patch');
      const [delta] = patchManager.generateDelta(
        [svc],
        makeComparison({ addedServices: ['svc-patch'] }),
        'node-1',
        'fp-root'
      );
      expect(delta.services[0].service).toBeUndefined();
      expect(delta.services[0].patch).toBeDefined();
    });

    it('sets targetNodeId when provided', () => {
      const svc = makeService('svc-t');
      const [delta] = manager.generateDelta(
        [svc],
        makeComparison({ addedServices: ['svc-t'] }),
        'node-1',
        'fp-root',
        'node-2'
      );
      expect(delta.targetNodeId).toBe('node-2');
    });

    it('populates causality with previously applied delta IDs', () => {
      const svc = makeService('svc-causal');
      // Apply a delta so its ID enters the tracking list
      const applied = makeDelta('tracked-delta', [{ operation: 'add', serviceId: 'svc-existing', service: makeService('svc-existing'), timestamp: Date.now() }]);
      manager.applyDelta([makeService('svc-existing')], applied);

      const [newDelta] = manager.generateDelta(
        [svc],
        makeComparison({ addedServices: ['svc-causal'] }),
        'node-1',
        'fp-root'
      );
      expect(newDelta.causality).toContain('tracked-delta');
    });
  });

  // ─── applyDelta — patch operations ─────────────────────────────────────────

  describe('applyDelta() with patches', () => {
    it('adds a service from patch when no full service is provided', () => {
      const delta = makeDelta('patch-add', [{
        operation: 'add',
        serviceId: 'from-patch',
        patch: { stats: { count: 5 }, version: 1 },
        timestamp: Date.now(),
      }]);

      const result = manager.applyDelta([], delta);

      expect(result.success).toBe(true);
      expect(result.resultingServices.some(s => s.id === 'from-patch')).toBe(true);
    });

    it('modifies a service using patch when no full service is provided', () => {
      const existing = makeService('svc-patch-mod', 1, { hits: 10 });
      const delta = makeDelta('patch-mod', [{
        operation: 'modify',
        serviceId: 'svc-patch-mod',
        patch: { stats: { hits: 20 }, version: 2 },
        timestamp: Date.now(),
      }]);

      const result = manager.applyDelta([existing], delta);

      expect(result.success).toBe(true);
      const updated = result.resultingServices.find(s => s.id === 'svc-patch-mod');
      expect(updated?.stats.hits).toBe(20);
      expect(updated?.version).toBe(2);
    });

    it('modify conflict: missing-dependency when service does not exist', () => {
      const delta = makeDelta('mod-missing', [{
        operation: 'modify',
        serviceId: 'ghost',
        service: makeService('ghost'),
        timestamp: Date.now(),
      }]);

      const result = manager.applyDelta([], delta);

      expect(result.success).toBe(false);
      expect(result.conflicts[0].conflictType).toBe('missing-dependency');
    });

    it('delete on non-existent service records already-deleted conflict but still succeeds', () => {
      const delta = makeDelta('del-ghost', [{
        operation: 'delete',
        serviceId: 'already-gone',
        timestamp: Date.now(),
      }]);

      const result = manager.applyDelta([], delta);

      // The implementation does not fail on already-deleted — it succeeds
      expect(result.success).toBe(true);
    });
  });

  // ─── createServiceDelta ────────────────────────────────────────────────────

  describe('createServiceDelta()', () => {
    it('returns a modify delta with previousVersion set to before.version', () => {
      const before = makeService('svc-x', 1, { req: 10 });
      const after = makeService('svc-x', 2, { req: 20 });

      const delta = manager.createServiceDelta(before, after, 'node-1');

      expect(delta.operation).toBe('modify');
      expect(delta.previousVersion).toBe(1);
    });

    it('throws when service IDs do not match', () => {
      const before = makeService('svc-a');
      const after = makeService('svc-b');

      expect(() => manager.createServiceDelta(before, after, 'node-1')).toThrow('must match');
    });

    it('includes full service when includeFullServices is true (default)', () => {
      const before = makeService('svc-full', 1);
      const after = { ...before, version: 2 };

      const delta = manager.createServiceDelta(before, after, 'node-1');

      expect(delta.service).toBe(after);
    });

    it('includes patch when includeFullServices is false', () => {
      const patchManager = new StateDeltaManager({ includeFullServices: false });
      const before = makeService('svc-patch', 1, { x: 1 });
      const after = { ...before, version: 2, stats: { x: 2 } };

      const delta = patchManager.createServiceDelta(before, after, 'node-1');

      expect(delta.service).toBeUndefined();
      expect(delta.patch).toBeDefined();
    });
  });

  // ─── mergeDeltas ───────────────────────────────────────────────────────────

  describe('mergeDeltas()', () => {
    it('throws on empty array', () => {
      expect(() => manager.mergeDeltas([])).toThrow('Cannot merge empty');
    });

    it('uses max version from all input deltas', () => {
      const d1 = { ...makeDelta('d1'), version: 2 };
      const d2 = { ...makeDelta('d2', [{ operation: 'add' as const, serviceId: 'other', service: makeService('other'), timestamp: Date.now() }]), version: 5 };
      const merged = manager.mergeDeltas([d1, d2]);
      expect(merged.version).toBe(5);
    });

    it('takes later operation for the same serviceId (last write wins)', () => {
      const svcV1 = makeService('svc-dup', 1);
      const svcV2 = makeService('svc-dup', 2);
      const d1 = { ...makeDelta('d1', [{ operation: 'add' as const, serviceId: 'svc-dup', service: svcV1, timestamp: Date.now() }]), sequenceNumber: 1 };
      const d2 = { ...makeDelta('d2', [{ operation: 'modify' as const, serviceId: 'svc-dup', service: svcV2, timestamp: Date.now() }]), sequenceNumber: 2 };

      const merged = manager.mergeDeltas([d1, d2]);

      const op = merged.services.find(s => s.serviceId === 'svc-dup');
      expect(op?.service?.version).toBe(2);
    });

    it('merges vector clock updates using max per nodeId', () => {
      const d1 = { ...makeDelta('d1'), vectorClockUpdates: { 'node-a': 3, 'node-b': 1 } };
      const d2 = { ...makeDelta('d2', [{ operation: 'add' as const, serviceId: 'x', service: makeService('x'), timestamp: Date.now() }]), vectorClockUpdates: { 'node-a': 2, 'node-b': 5 } };

      const merged = manager.mergeDeltas([d1, d2]);

      expect(merged.vectorClockUpdates['node-a']).toBe(3);
      expect(merged.vectorClockUpdates['node-b']).toBe(5);
    });
  });

  // ─── calculateDeltaSize ────────────────────────────────────────────────────

  describe('calculateDeltaSize()', () => {
    it('returns a positive byte count', () => {
      const svc = makeService('svc-size');
      const [delta] = manager.generateDelta(
        [svc],
        makeComparison({ addedServices: ['svc-size'] }),
        'node-1',
        'fp-root'
      );
      expect(manager.calculateDeltaSize(delta)).toBeGreaterThan(0);
    });

    it('larger delta with more services reports higher byte count', () => {
      const few = makeDelta('small', [{ operation: 'add', serviceId: 's1', service: makeService('s1'), timestamp: Date.now() }]);
      const many = makeDelta('large', Array.from({ length: 10 }, (_, i) => ({
        operation: 'add' as const,
        serviceId: `s${i}`,
        service: makeService(`s${i}`),
        timestamp: Date.now(),
      })));
      expect(manager.calculateDeltaSize(many)).toBeGreaterThan(manager.calculateDeltaSize(few));
    });
  });

  // ─── validateDelta ─────────────────────────────────────────────────────────

  describe('validateDelta()', () => {
    it('returns valid=true for a well-formed delta', () => {
      const svc = makeService('svc-v');
      const delta = makeDelta('valid-delta', [{
        operation: 'add',
        serviceId: 'svc-v',
        service: svc,
        timestamp: Date.now(),
      }]);

      const { valid, errors } = manager.validateDelta(delta);
      expect(valid).toBe(true);
      expect(errors).toHaveLength(0);
    });

    it('reports error when delta has no services', () => {
      const delta = makeDelta('empty');
      const { valid, errors } = manager.validateDelta(delta);
      expect(valid).toBe(false);
      expect(errors.some(e => e.includes('no operations'))).toBe(true);
    });

    it('reports error when sourceFingerprint is missing', () => {
      const delta = { ...makeDelta('no-fp', [{ operation: 'add' as const, serviceId: 'x', service: makeService('x'), timestamp: Date.now() }]), sourceFingerprint: '' };
      const { valid, errors } = manager.validateDelta(delta);
      expect(valid).toBe(false);
      expect(errors.some(e => e.includes('fingerprint'))).toBe(true);
    });

    it('reports error for add/modify operation missing both service and patch', () => {
      const delta = makeDelta('bad-op', [{
        operation: 'add',
        serviceId: 'svc-bad',
        // no service, no patch
        timestamp: Date.now(),
      }]);
      const { valid, errors } = manager.validateDelta(delta);
      expect(valid).toBe(false);
      expect(errors.some(e => e.includes('missing service data'))).toBe(true);
    });

    it('delete operation is valid without service or patch', () => {
      const delta = makeDelta('del-valid', [{
        operation: 'delete',
        serviceId: 'svc-gone',
        timestamp: Date.now(),
      }]);
      const { valid } = manager.validateDelta(delta);
      expect(valid).toBe(true);
    });
  });

  // ─── updateConfig / getConfig ───────────────────────────────────────────────

  describe('updateConfig() / getConfig()', () => {
    it('getConfig returns a copy of the current configuration', () => {
      const cfg = manager.getConfig();
      expect(cfg).toEqual(expect.objectContaining({ maxDeltaSize: 100, enableCausality: true }));
    });

    it('getConfig returns a copy — mutating it does not affect the manager', () => {
      const cfg = manager.getConfig();
      cfg.maxDeltaSize = 999;
      expect(manager.getConfig().maxDeltaSize).toBe(100);
    });

    it('updateConfig merges partial config', () => {
      manager.updateConfig({ maxDeltaSize: 50, enableEncryption: true });
      const cfg = manager.getConfig();
      expect(cfg.maxDeltaSize).toBe(50);
      expect(cfg.enableEncryption).toBe(true);
      expect(cfg.enableCausality).toBe(true); // unchanged
    });
  });
});
