/**
 * Unit tests for `StateAggregator`.
 *
 * The ClusterManager is replaced by a minimal stub so no real cluster
 * infrastructure is needed.  Private pure methods are accessed via
 * `(agg as any).method(...)`.
 *
 * Covers:
 *   - constructor: default config values, minQuorumSize derived from getMemberCount
 *   - start / stop lifecycle (fake timers, idempotent start)
 *   - getLastAggregatedState: undefined initially
 *   - detectPartitions: no state, all reachable, some unreachable
 *   - isStale: no state, fresh state, stale state
 *   - configureConflictDetection: merges config
 *   - deduplicateServices: keeps newest by lastUpdated
 *   - aggregateHealth: max totalNodes/alive/suspect/dead, correct healthRatio
 *   - aggregatePerformance: max membershipSize, averaged rates, summed totals
 *   - calculateConsistencyScore: 1.0 for single node, penalised on drift
 *   - happenedBefore (vector clock): correct causal ordering
 */

import { StateAggregator } from '../../../../src/cluster/aggregation/StateAggregator';
import type { ClusterHealth } from '../../../../src/cluster/types';
import type { LogicalService, PerformanceMetrics, ClusterState, VectorClock } from '../../../../src/cluster/introspection/ClusterIntrospection';
import { MessageType } from '../../../../src/types';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeClusterManager(memberCount = 3, memberIds: string[] = ['n1', 'n2', 'n3']): any {
  const membership = new Map(memberIds.map(id => [id, { id, status: 'ALIVE', lastSeen: Date.now(), version: 1, lastUpdated: Date.now() }]));
  return {
    getMemberCount: () => memberCount,
    getMembership: () => membership,
    transport: {
      onMessage: jest.fn(),
      getLocalNodeInfo: () => ({ address: 'localhost', port: 7000 }),
      send: jest.fn().mockResolvedValue(undefined),
    },
    getNodeInfo: () => ({ id: 'local', address: 'localhost', port: 7000 }),
    getIntrospection: () => ({ getCurrentState: jest.fn().mockReturnValue(makeClusterState('local')) }),
  };
}

function makeHealth(overrides: Partial<ClusterHealth> = {}): ClusterHealth {
  return {
    totalNodes: 3, aliveNodes: 3, suspectNodes: 0, deadNodes: 0,
    healthRatio: 1.0, isHealthy: true, ringCoverage: 1.0, partitionCount: 1,
    ...overrides,
  };
}

function makePerf(overrides: Partial<PerformanceMetrics> = {}): PerformanceMetrics {
  return {
    membershipSize: 3, gossipRate: 1, failureDetectionLatency: 50,
    averageHeartbeatInterval: 1000, messageRate: 10, messageLatency: 5,
    networkThroughput: 100, timestamp: Date.now(),
    ...overrides,
  };
}

function makeService(id: string, lastUpdated = 1000): LogicalService {
  return {
    id, type: 'worker', nodeId: 'n1', metadata: {}, stats: {},
    lastUpdated, vectorClock: {}, version: 1, checksum: '',
  };
}

function makeClusterState(nodeId: string, health?: Partial<ClusterHealth>): ClusterState {
  return {
    health: makeHealth(health),
    topology: { totalAliveNodes: 3, rings: [], zones: {}, regions: {}, averageLoadBalance: 1, replicationFactor: 1 },
    metadata: { clusterId: 'c1', nodeCount: 3, version: 1, roles: [], tags: {}, created: 0 },
    performance: makePerf(),
    logicalServices: [],
    lastUpdated: Date.now(),
  };
}

function makeAggregatedState(nodeIds: string[], clusterMgr: any) {
  const nodeStates = new Map<string, ClusterState>(
    nodeIds.map(id => [id, makeClusterState(id)])
  );
  return {
    clusterHealth: makeHealth(),
    nodeStates,
    aggregatedServices: [],
    aggregatedMetrics: makePerf(),
    consistencyScore: 1.0,
    partitionInfo: { isPartitioned: false, partitionCount: 1, largestPartitionSize: nodeIds.length, unreachableNodes: [] },
    timestamp: Date.now(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('StateAggregator', () => {
  let mgr: any;
  let agg: StateAggregator;

  beforeEach(() => {
    jest.useFakeTimers();
    mgr = makeClusterManager();
    agg = new StateAggregator(mgr);
  });

  afterEach(() => {
    agg.stop();
    jest.useRealTimers();
  });

  // ─── constructor ──────────────────────────────────────────────────────────

  describe('constructor', () => {
    it('sets collectionTimeout default to 5000', () => {
      expect((agg as any).config.collectionTimeout).toBe(5000);
    });

    it('derives minQuorumSize from getMemberCount()', () => {
      // 3 members → ceil(3/2) = 2
      expect((agg as any).config.minQuorumSize).toBe(2);
    });

    it('accepts partial config overrides', () => {
      const custom = new StateAggregator(mgr, { aggregationInterval: 500 });
      expect((custom as any).config.aggregationInterval).toBe(500);
      custom.stop();
    });
  });

  // ─── lifecycle ────────────────────────────────────────────────────────────

  describe('start / stop', () => {
    it('sets an aggregation timer on start()', () => {
      agg.start();
      expect((agg as any).aggregationTimer).toBeDefined();
    });

    it('timer is still running after a subsequent stop-and-start cycle', () => {
      agg.start();
      agg.stop();
      agg.start();
      expect((agg as any).aggregationTimer).toBeDefined();
    });

    it('clears the timer on stop()', () => {
      agg.start();
      agg.stop();
      expect((agg as any).aggregationTimer).toBeUndefined();
    });

    it('stop() is safe to call before start()', () => {
      expect(() => agg.stop()).not.toThrow();
    });
  });

  // ─── getLastAggregatedState ───────────────────────────────────────────────

  describe('getLastAggregatedState', () => {
    it('returns undefined before any collection', () => {
      expect(agg.getLastAggregatedState()).toBeUndefined();
    });
  });

  // ─── detectPartitions ─────────────────────────────────────────────────────

  describe('detectPartitions', () => {
    it('returns non-partitioned when no state has been collected', () => {
      const info = agg.detectPartitions();
      expect(info.isPartitioned).toBe(false);
      expect(info.partitionCount).toBe(1);
    });

    it('returns non-partitioned when all members are reachable', () => {
      (agg as any).lastAggregatedState = makeAggregatedState(['n1', 'n2', 'n3'], mgr);
      const info = agg.detectPartitions();
      expect(info.isPartitioned).toBe(false);
      expect(info.unreachableNodes).toHaveLength(0);
    });

    it('detects partition when some members are not in nodeStates', () => {
      // Only n1 and n2 reported; n3 is missing
      (agg as any).lastAggregatedState = makeAggregatedState(['n1', 'n2'], mgr);
      const info = agg.detectPartitions();
      expect(info.isPartitioned).toBe(true);
      expect(info.unreachableNodes).toContain('n3');
    });
  });

  // ─── isStale ─────────────────────────────────────────────────────────────

  describe('isStale', () => {
    it('returns true when no state has been collected', () => {
      expect(agg.isStale()).toBe(true);
    });

    it('returns false when state was just collected', () => {
      (agg as any).lastAggregatedState = { ...makeAggregatedState(['n1'], mgr), timestamp: Date.now() };
      expect(agg.isStale()).toBe(false);
    });

    it('returns true when state exceeds maxStaleTime', () => {
      const maxStaleTime = (agg as any).config.maxStaleTime;
      (agg as any).lastAggregatedState = {
        ...makeAggregatedState(['n1'], mgr),
        timestamp: Date.now() - maxStaleTime - 1,
      };
      expect(agg.isStale()).toBe(true);
    });
  });

  // ─── configureConflictDetection ───────────────────────────────────────────

  describe('configureConflictDetection', () => {
    it('merges new conflict detection config', () => {
      agg.configureConflictDetection({ enableConflictDetection: true, autoResolve: true });
      expect((agg as any).config.enableConflictDetection).toBe(true);
      expect((agg as any).config.autoResolve).toBe(true);
    });

    it('preserves unmentioned config keys', () => {
      const original = (agg as any).config.collectionTimeout;
      agg.configureConflictDetection({ enableConflictDetection: true });
      expect((agg as any).config.collectionTimeout).toBe(original);
    });
  });

  // ─── deduplicateServices (private) ───────────────────────────────────────

  describe('deduplicateServices', () => {
    it('keeps the service with the latest lastUpdated', () => {
      const old = makeService('svc-1', 100);
      const newer = makeService('svc-1', 200);
      const result = (agg as any).deduplicateServices([old, newer]);
      expect(result).toHaveLength(1);
      expect(result[0].lastUpdated).toBe(200);
    });

    it('keeps all unique services', () => {
      const a = makeService('svc-a', 100);
      const b = makeService('svc-b', 100);
      const result = (agg as any).deduplicateServices([a, b]);
      expect(result).toHaveLength(2);
    });

    it('handles an empty array', () => {
      expect((agg as any).deduplicateServices([])).toEqual([]);
    });
  });

  // ─── aggregateHealth (private) ───────────────────────────────────────────

  describe('aggregateHealth', () => {
    it('uses max values for totalNodes, aliveNodes, suspectNodes, deadNodes', () => {
      const h1 = makeHealth({ totalNodes: 3, aliveNodes: 2, suspectNodes: 1, deadNodes: 0 });
      const h2 = makeHealth({ totalNodes: 4, aliveNodes: 3, suspectNodes: 0, deadNodes: 1 });
      const result = (agg as any).aggregateHealth([h1, h2]);
      expect(result.totalNodes).toBe(4);
      expect(result.aliveNodes).toBe(3);
      expect(result.suspectNodes).toBe(1);
      expect(result.deadNodes).toBe(1);
    });

    it('computes healthRatio as aliveNodes / totalNodes', () => {
      const h = makeHealth({ totalNodes: 4, aliveNodes: 2 });
      const result = (agg as any).aggregateHealth([h]);
      expect(result.healthRatio).toBe(0.5);
    });

    it('marks healthy when aliveNodes >= ceil(total * 0.5)', () => {
      const h = makeHealth({ totalNodes: 4, aliveNodes: 2 });
      const result = (agg as any).aggregateHealth([h]);
      expect(result.isHealthy).toBe(true);
    });

    it('throws on empty array', () => {
      expect(() => (agg as any).aggregateHealth([])).toThrow();
    });
  });

  // ─── aggregatePerformance (private) ──────────────────────────────────────

  describe('aggregatePerformance', () => {
    it('returns max membershipSize', () => {
      const p1 = makePerf({ membershipSize: 2 });
      const p2 = makePerf({ membershipSize: 5 });
      const result = (agg as any).aggregatePerformance([p1, p2]);
      expect(result.membershipSize).toBe(5);
    });

    it('averages gossipRate across nodes', () => {
      const p1 = makePerf({ gossipRate: 2 });
      const p2 = makePerf({ gossipRate: 4 });
      const result = (agg as any).aggregatePerformance([p1, p2]);
      expect(result.gossipRate).toBe(3);
    });

    it('sums messageRate across nodes', () => {
      const p1 = makePerf({ messageRate: 10 });
      const p2 = makePerf({ messageRate: 20 });
      const result = (agg as any).aggregatePerformance([p1, p2]);
      expect(result.messageRate).toBe(30);
    });

    it('throws on empty array', () => {
      expect(() => (agg as any).aggregatePerformance([])).toThrow();
    });
  });

  // ─── calculateConsistencyScore (private) ─────────────────────────────────

  describe('calculateConsistencyScore', () => {
    it('returns 1.0 for a single node', () => {
      const states = new Map([['n1', makeClusterState('n1')]]);
      expect((agg as any).calculateConsistencyScore(states)).toBe(1.0);
    });

    it('returns 1.0 when all nodes agree on membership size', () => {
      const states = new Map([
        ['n1', makeClusterState('n1', { totalNodes: 3 })],
        ['n2', makeClusterState('n2', { totalNodes: 3 })],
        ['n3', makeClusterState('n3', { totalNodes: 3 })],
      ]);
      expect((agg as any).calculateConsistencyScore(states)).toBe(1.0);
    });

    it('penalises score when nodes disagree on membership size by more than 1', () => {
      // avg = (3+10)/2 = 6.5; |3-6.5|=3.5 > 1 and |10-6.5|=3.5 > 1 → both fail
      const states = new Map([
        ['n1', makeClusterState('n1', { totalNodes: 3 })],
        ['n2', makeClusterState('n2', { totalNodes: 10 })],
      ]);
      const score = (agg as any).calculateConsistencyScore(states);
      expect(score).toBeLessThan(1.0);
    });
  });

  // ─── happenedBefore (private) ─────────────────────────────────────────────

  describe('happenedBefore', () => {
    it('returns true when A is strictly before B', () => {
      const a: VectorClock = { n1: 1, n2: 0 };
      const b: VectorClock = { n1: 2, n2: 0 };
      expect((agg as any).happenedBefore(a, b)).toBe(true);
    });

    it('returns false when A equals B', () => {
      const a: VectorClock = { n1: 1 };
      const b: VectorClock = { n1: 1 };
      expect((agg as any).happenedBefore(a, b)).toBe(false);
    });

    it('returns false when A is after B in any component', () => {
      const a: VectorClock = { n1: 2, n2: 1 };
      const b: VectorClock = { n1: 1, n2: 2 };
      expect((agg as any).happenedBefore(a, b)).toBe(false);
    });

    it('handles missing keys (treats absence as 0)', () => {
      const a: VectorClock = { n1: 1 };
      const b: VectorClock = { n1: 1, n2: 1 }; // b has extra key
      expect((agg as any).happenedBefore(a, b)).toBe(true);
    });
  });

  // ─── collectClusterState ──────────────────────────────────────────────────

  describe('collectClusterState', () => {
    it('collects local state when no remote nodes exist', async () => {
      const singleNode = makeClusterManager(1, ['local']);
      const aggSingle = new StateAggregator(singleNode);

      const result = await aggSingle.collectClusterState();

      expect(result.nodeStates.size).toBe(1);
      expect(result.nodeStates.has('local')).toBe(true);
      aggSingle.stop();
    });

    it('includes local state even if remote collection fails', async () => {
      // Start the collection
      const collectionPromise = agg.collectClusterState();

      // Fast-forward past the collection timeout so remote nodes fail
      jest.advanceTimersByTime(6000);

      const result = await collectionPromise;

      // Local state always included
      expect(result.nodeStates.has('local')).toBe(true);
      expect(result.nodeStates.size).toBeGreaterThanOrEqual(1);
    });

    it('emits state-aggregated event after collection', async () => {
      const listener = jest.fn();
      agg.on('state-aggregated', listener);

      const collectionPromise = agg.collectClusterState();
      jest.advanceTimersByTime(6000);
      await collectionPromise;

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0][0]).toHaveProperty('nodeStates');
    });

    it('stores result in lastAggregatedState', async () => {
      expect(agg.getLastAggregatedState()).toBeUndefined();

      const collectionPromise = agg.collectClusterState();
      jest.advanceTimersByTime(6000);
      await collectionPromise;

      expect(agg.getLastAggregatedState()).toBeDefined();
      expect(agg.getLastAggregatedState()?.nodeStates.size).toBeGreaterThanOrEqual(1);
    });

    it('emits node-collection-failed for unreachable nodes', async () => {
      const listener = jest.fn();
      agg.on('node-collection-failed', listener);

      // Remote collections will timeout since we're not sending responses
      const collectionPromise = agg.collectClusterState();
      jest.advanceTimersByTime(6000);
      await collectionPromise;

      // At least n2 and n3 should fail (local doesn't fail)
      expect(listener).toHaveBeenCalled();
    });

    it('calls conflict detection when enabled', async () => {
      agg.configureConflictDetection({ enableConflictDetection: true });
      const detectSpy = jest.spyOn(agg as any, 'detectConflicts').mockResolvedValue([]);

      const collectionPromise = agg.collectClusterState();
      jest.advanceTimersByTime(6000);
      await collectionPromise;

      expect(detectSpy).toHaveBeenCalled();
      detectSpy.mockRestore();
    });

    it('skips conflict detection when disabled', async () => {
      agg.configureConflictDetection({ enableConflictDetection: false });
      const detectSpy = jest.spyOn(agg as any, 'detectConflicts');

      const collectionPromise = agg.collectClusterState();
      jest.advanceTimersByTime(6000);
      await collectionPromise;

      expect(detectSpy).not.toHaveBeenCalled();
      detectSpy.mockRestore();
    });
  });

  // ─── getConsistentView ────────────────────────────────────────────────────

  describe('getConsistentView', () => {
    it('succeeds when quorum is met', async () => {
      // Mock a successful collection with 2+ nodes
      jest.spyOn(agg as any, 'collectClusterState').mockResolvedValue({
        ...makeAggregatedState(['n1', 'n2'], mgr),
        consistencyScore: 0.95,
      });

      const result = await agg.getConsistentView();

      expect(result.nodeStates.size).toBe(2);
    });

    it('throws when node count is below required quorum', async () => {
      // minQuorumSize = 2, but only 1 node responds
      jest.spyOn(agg as any, 'collectClusterState').mockResolvedValue({
        ...makeAggregatedState(['n1'], mgr),
        consistencyScore: 1.0,
      });

      await expect(agg.getConsistentView()).rejects.toThrow('Insufficient nodes for consistent view');
    });

    it('throws when consistency score is too low', async () => {
      jest.spyOn(agg as any, 'collectClusterState').mockResolvedValue({
        ...makeAggregatedState(['n1', 'n2', 'n3'], mgr),
        consistencyScore: 0.5, // Below 0.8 threshold
      });

      await expect(agg.getConsistentView()).rejects.toThrow('Cluster state inconsistency detected');
    });

    it('returns state without checks when enableConsistencyChecks is false', async () => {
      const aggNoChecks = new StateAggregator(mgr, { enableConsistencyChecks: false });
      jest.spyOn(aggNoChecks as any, 'collectClusterState').mockResolvedValue({
        ...makeAggregatedState(['n1'], mgr),
        consistencyScore: 0.1, // Low score but checks are disabled
      });

      const result = await aggNoChecks.getConsistentView();

      expect(result.nodeStates.size).toBe(1);
      aggNoChecks.stop();
    });
  });

  // ─── refreshIfStale ───────────────────────────────────────────────────────

  describe('refreshIfStale', () => {
    it('calls getConsistentView when state is stale', async () => {
      (agg as any).lastAggregatedState = {
        ...makeAggregatedState(['n1'], mgr),
        timestamp: Date.now() - 100000, // Very old
      };

      const spy = jest.spyOn(agg, 'getConsistentView').mockResolvedValue(makeAggregatedState(['n1'], mgr));

      await agg.refreshIfStale();

      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it('returns cached state when fresh', async () => {
      const freshState = { ...makeAggregatedState(['n1'], mgr), timestamp: Date.now() };
      (agg as any).lastAggregatedState = freshState;

      const spy = jest.spyOn(agg, 'getConsistentView');
      const result = await agg.refreshIfStale();

      expect(spy).not.toHaveBeenCalled();
      expect(result).toBe(freshState);
      spy.mockRestore();
    });
  });

  // ─── message handling ─────────────────────────────────────────────────────

  describe('message handling', () => {
    it('responds to CLUSTER_STATE_REQUEST with local state', () => {
      const sendSpy = mgr.transport.send;

      // The onMessage handler is registered during construction
      expect(mgr.transport.onMessage).toHaveBeenCalled();
      const onMessageHandler = mgr.transport.onMessage.mock.calls[0][0];

      const request = {
        id: 'req-123',
        type: 'cluster_state_request',
        data: { requestType: 'full-state' },
        sender: { id: 'n2', address: 'localhost', port: 7001 },
        timestamp: Date.now(),
      };

      onMessageHandler(request);

      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'cluster_state_response',
          data: expect.objectContaining({
            originalRequestId: 'req-123',
            state: expect.any(Object),
          }),
        }),
        request.sender
      );
    });

    it('resolves pending collection on CLUSTER_STATE_RESPONSE', async () => {
      const onMessageHandler = mgr.transport.onMessage.mock.calls[0][0];

      // Start a collection (this will create a pending entry)
      const collectionPromise = (agg as any).collectFromNode('n2', mgr.getMembership());

      // Wait for microtasks to flush (the Promise constructor runs synchronously)
      await Promise.resolve();

      // Find the pending request ID
      const pendingKeys = Array.from((agg as any).pendingCollections.keys());
      expect(pendingKeys.length).toBeGreaterThan(0);
      const requestId = pendingKeys[0];

      // Simulate response
      const response = {
        id: 'resp-456',
        type: 'cluster_state_response',
        data: {
          originalRequestId: requestId,
          state: makeClusterState('n2'),
        },
        sender: { id: 'n2', address: 'localhost', port: 7001 },
        timestamp: Date.now(),
      };

      onMessageHandler(response);

      const result = await collectionPromise;
      expect(result).toEqual(makeClusterState('n2'));
    }, 10000);

    it('pending collection times out after collectionTimeout', async () => {
      const collectionPromise = (agg as any).collectFromNode('n2', mgr.getMembership());

      // Advance past the timeout
      jest.advanceTimersByTime(6000);

      await expect(collectionPromise).rejects.toThrow('Timeout collecting state from node n2');
    });
  });

  // ─── conflict detection ───────────────────────────────────────────────────

  describe('detectConflicts', () => {
    it('returns empty array when conflict detection is disabled', async () => {
      agg.configureConflictDetection({ enableConflictDetection: false });

      const conflicts = await agg.detectConflicts();

      expect(conflicts).toEqual([]);
    });

    it('detects version conflicts across nodes', async () => {
      agg.configureConflictDetection({ enableConflictDetection: true });

      const state1 = makeClusterState('n1');
      state1.logicalServices = [{ ...makeService('svc-1'), version: 1, nodeId: 'n1' }];

      const state2 = makeClusterState('n2');
      state2.logicalServices = [{ ...makeService('svc-1'), version: 2, nodeId: 'n2' }];

      const aggregated = {
        ...makeAggregatedState(['n1', 'n2'], mgr),
        nodeStates: new Map([['n1', state1], ['n2', state2]]),
      };

      const conflicts = await agg.detectConflicts(aggregated);

      expect(conflicts.length).toBeGreaterThan(0);
      const versionConflict = conflicts.find(c => c.conflictType === 'version');
      expect(versionConflict).toBeDefined();
      expect(versionConflict?.nodes).toContain('n1');
      expect(versionConflict?.nodes).toContain('n2');
    });

    it('detects stats conflicts when values differ significantly', async () => {
      agg.configureConflictDetection({ enableConflictDetection: true });

      const state1 = makeClusterState('n1');
      state1.logicalServices = [{ ...makeService('svc-1'), nodeId: 'n1', stats: { requests: 10 } }];

      const state2 = makeClusterState('n2');
      state2.logicalServices = [{ ...makeService('svc-1'), nodeId: 'n2', stats: { requests: 100 } }];

      const aggregated = {
        ...makeAggregatedState(['n1', 'n2'], mgr),
        nodeStates: new Map([['n1', state1], ['n2', state2]]),
      };

      const conflicts = await agg.detectConflicts(aggregated);

      const statsConflict = conflicts.find(c => c.conflictType === 'stats');
      expect(statsConflict).toBeDefined();
    });

    it('detects metadata conflicts when values differ', async () => {
      agg.configureConflictDetection({ enableConflictDetection: true });

      const state1 = makeClusterState('n1');
      state1.logicalServices = [{ ...makeService('svc-1'), nodeId: 'n1', metadata: { env: 'prod' } }];

      const state2 = makeClusterState('n2');
      state2.logicalServices = [{ ...makeService('svc-1'), nodeId: 'n2', metadata: { env: 'staging' } }];

      const aggregated = {
        ...makeAggregatedState(['n1', 'n2'], mgr),
        nodeStates: new Map([['n1', state1], ['n2', state2]]),
      };

      const conflicts = await agg.detectConflicts(aggregated);

      const metadataConflict = conflicts.find(c => c.conflictType === 'metadata');
      expect(metadataConflict).toBeDefined();
    });

    it('emits conflicts-detected event when conflicts are found', async () => {
      agg.configureConflictDetection({ enableConflictDetection: true });
      const listener = jest.fn();
      agg.on('conflicts-detected', listener);

      const state1 = makeClusterState('n1');
      state1.logicalServices = [{ ...makeService('svc-1'), version: 1, nodeId: 'n1' }];

      const state2 = makeClusterState('n2');
      state2.logicalServices = [{ ...makeService('svc-1'), version: 2, nodeId: 'n2' }];

      const aggregated = {
        ...makeAggregatedState(['n1', 'n2'], mgr),
        nodeStates: new Map([['n1', state1], ['n2', state2]]),
      };

      await agg.detectConflicts(aggregated);

      expect(listener).toHaveBeenCalled();
      expect(listener.mock.calls[0][0]).toBeInstanceOf(Array);
    });

    it('returns empty array when no conflicts exist', async () => {
      agg.configureConflictDetection({ enableConflictDetection: true });

      const state1 = makeClusterState('n1');
      state1.logicalServices = [{ ...makeService('svc-1'), nodeId: 'n1' }];

      const state2 = makeClusterState('n2');
      state2.logicalServices = [{ ...makeService('svc-2'), nodeId: 'n2' }];

      const aggregated = {
        ...makeAggregatedState(['n1', 'n2'], mgr),
        nodeStates: new Map([['n1', state1], ['n2', state2]]),
      };

      const conflicts = await agg.detectConflicts(aggregated);

      expect(conflicts).toEqual([]);
    });
  });

  // ─── conflict resolution ──────────────────────────────────────────────────

  describe('resolveConflicts', () => {
    const mockConflict = {
      serviceId: 'svc-1',
      conflictType: 'version' as const,
      nodes: ['n1', 'n2'],
      values: new Map([['n1', 1], ['n2', 2]]),
      resolutionStrategy: 'max-value' as const,
      severity: 'medium' as const,
    };

    it('throws when resolution is disabled', async () => {
      agg.configureConflictDetection({ enableResolution: false });

      await expect(agg.resolveConflicts([mockConflict]))
        .rejects.toThrow('Conflict resolution is disabled');
    });

    it('calls reconciler.resolveConflicts when enabled', async () => {
      agg.configureConflictDetection({ enableResolution: true });
      const reconciler = agg.getReconciler();
      const spy = jest.spyOn(reconciler, 'resolveConflicts').mockResolvedValue([
        { conflictId: 'svc-1', resolvedValue: 2, strategy: 'max-value', sourceNodes: ['n1', 'n2'], confidence: 1.0, timestamp: Date.now() },
      ]);

      await agg.resolveConflicts([mockConflict]);

      expect(spy).toHaveBeenCalledWith([mockConflict]);
      spy.mockRestore();
    });

    it('emits conflicts-resolved event on success', async () => {
      agg.configureConflictDetection({ enableResolution: true });
      const listener = jest.fn();
      agg.on('conflicts-resolved', listener);

      const reconciler = agg.getReconciler();
      jest.spyOn(reconciler, 'resolveConflicts').mockResolvedValue([
        { conflictId: 'svc-1', resolvedValue: 2, strategy: 'max-value', sourceNodes: ['n1', 'n2'], confidence: 1.0, timestamp: Date.now() },
      ]);

      await agg.resolveConflicts([mockConflict]);

      expect(listener).toHaveBeenCalled();
    });

    it('emits resolution-error on failure', async () => {
      agg.configureConflictDetection({ enableResolution: true });
      const listener = jest.fn();
      agg.on('resolution-error', listener);

      const reconciler = agg.getReconciler();
      jest.spyOn(reconciler, 'resolveConflicts').mockRejectedValue(new Error('Resolution failed'));

      await expect(agg.resolveConflicts([mockConflict])).rejects.toThrow('Resolution failed');
      expect(listener).toHaveBeenCalled();
    });
  });

  // ─── manualResolveConflict ────────────────────────────────────────────────

  describe('manualResolveConflict', () => {
    const mockConflict = {
      serviceId: 'svc-1',
      conflictType: 'version' as const,
      nodes: ['n1', 'n2'],
      values: new Map([['n1', 1], ['n2', 2]]),
      resolutionStrategy: 'max-value' as const,
      severity: 'medium' as const,
    };

    it('throws when resolution is disabled', async () => {
      agg.configureConflictDetection({ enableResolution: false });

      await expect(agg.manualResolveConflict(mockConflict, 'max-value'))
        .rejects.toThrow('Conflict resolution is disabled');
    });

    it('calls reconciler.resolveConflict with chosen strategy', async () => {
      agg.configureConflictDetection({ enableResolution: true });
      const reconciler = agg.getReconciler();
      const spy = jest.spyOn(reconciler, 'resolveConflict').mockResolvedValue({
        conflictId: 'svc-1',
        resolvedValue: 2,
        strategy: 'custom',
        sourceNodes: ['n1', 'n2'],
        confidence: 1.0,
        timestamp: Date.now(),
      });

      await agg.manualResolveConflict(mockConflict, 'custom');

      expect(spy).toHaveBeenCalledWith(mockConflict, 'custom');
      spy.mockRestore();
    });

    it('emits manual-resolution event on success', async () => {
      agg.configureConflictDetection({ enableResolution: true });
      const listener = jest.fn();
      agg.on('manual-resolution', listener);

      const reconciler = agg.getReconciler();
      const result = {
        conflictId: 'svc-1',
        resolvedValue: 2,
        strategy: 'custom' as const,
        sourceNodes: ['n1', 'n2'],
        confidence: 1.0,
        timestamp: Date.now()
      };
      jest.spyOn(reconciler, 'resolveConflict').mockResolvedValue(result);

      await agg.manualResolveConflict(mockConflict, 'custom');

      expect(listener).toHaveBeenCalledWith(result);
    });

    it('emits manual-resolution-failed on error', async () => {
      agg.configureConflictDetection({ enableResolution: true });
      const listener = jest.fn();
      agg.on('manual-resolution-failed', listener);

      const reconciler = agg.getReconciler();
      jest.spyOn(reconciler, 'resolveConflict').mockRejectedValue(new Error('Manual failed'));

      await expect(agg.manualResolveConflict(mockConflict, 'custom')).rejects.toThrow('Manual failed');
      expect(listener).toHaveBeenCalled();
    });
  });

  // ─── utility methods ──────────────────────────────────────────────────────

  describe('utility methods', () => {
    it('getReconciler returns the internal reconciler', () => {
      const reconciler = agg.getReconciler();
      expect(reconciler).toBeDefined();
      expect(reconciler).toBe((agg as any).reconciler);
    });

    it('getResolutionHistory delegates to reconciler', () => {
      const reconciler = agg.getReconciler();
      const spy = jest.spyOn(reconciler, 'getResolutionHistory').mockReturnValue([]);

      agg.getResolutionHistory(10);

      expect(spy).toHaveBeenCalledWith(10);
      spy.mockRestore();
    });

    it('previewConflictResolution delegates to reconciler', () => {
      const mockConflict = {
        serviceId: 'svc-1',
        conflictType: 'version' as const,
        nodes: ['n1', 'n2'],
        values: new Map([['n1', 1], ['n2', 2]]),
        resolutionStrategy: 'max-value' as const,
        severity: 'medium' as const,
      };

      const reconciler = agg.getReconciler();
      const spy = jest.spyOn(reconciler, 'previewResolution').mockReturnValue([]);

      agg.previewConflictResolution([mockConflict]);

      expect(spy).toHaveBeenCalledWith([mockConflict]);
      spy.mockRestore();
    });
  });
});
