/**
 * Coverage-gap tests for ClusterIntrospection
 * (src/cluster/introspection/ClusterIntrospection.ts).
 *
 * The existing test covers: getTopologySnapshot, getClusterHealth, getMetadata
 * (roles), getStabilityMetrics, detectPartitionCount, registerLogicalService,
 * unregisterLogicalService, updateLogicalService, calculateLoadBalance,
 * getLogicalServicesByType, getLogicalServicesByNode.
 *
 * This file covers the remaining uncovered lines:
 *   118-128  setupRealTimeTracking interval callback fires (metrics + events)
 *   189      initializeVectorClock — no context → throw
 *   201      incrementVectorClock — no context → throw
 *   288      collectCurrentMetrics — no context → throw
 *   317-321  messageLatency RTT path (healthStatuses with roundTripTime)
 *   408      getTopology — no context → throw
 *   457      getMetadata — no context → throw
 *   470-472  getMetadata — member.metadata.tags iteration
 *   480      getMetadata — tags Object.fromEntries
 *   528      getLocalVersion — no context → return 0
 *   552      getStabilityMetrics — no context → throw
 */

import { EventEmitter } from 'events';
import { ClusterIntrospection } from '../../../../src/cluster/introspection/ClusterIntrospection';
import type { IClusterManagerContext } from '../../../../src/cluster/core/IClusterManagerContext';
import type { MembershipEntry, NodeInfo } from '../../../../src/cluster/types';

// ---------------------------------------------------------------------------
// Helpers (mirrors the existing test helper pattern)
// ---------------------------------------------------------------------------

function makeMember(
  id: string,
  extra: Partial<MembershipEntry> = {},
): MembershipEntry {
  return {
    id, status: 'ALIVE', version: 1,
    lastSeen: Date.now(), lastUpdated: Date.now(),
    metadata: { zone: 'zone-a', region: 'us-east-1' },
    ...extra,
  };
}

function buildCtx(
  overrides: Partial<IClusterManagerContext> = {},
  members: MembershipEntry[] = [],
  fdExtras: Record<string, unknown> = {},
): IClusterManagerContext {
  const memEE = new EventEmitter();

  const membership = {
    getAllMembers: jest.fn<MembershipEntry[], []>(() => members),
    getAliveMembers: jest.fn<MembershipEntry[], []>(() => members.filter(m => m.status === 'ALIVE')),
    updateNode: jest.fn().mockReturnValue(true),
    on: memEE.on.bind(memEE),
    off: memEE.off.bind(memEE),
    emit: memEE.emit.bind(memEE),
    removeAllListeners: memEE.removeAllListeners.bind(memEE),
  } as unknown as IClusterManagerContext['membership'];

  const fdStatus = {
    isRunning: true,
    monitoredNodes: [] as string[],
    healthStatuses: [] as unknown[],
    pendingPings: [] as string[],
    config: {
      heartbeatInterval: 1000,
      failureTimeout: 3000,
      deadTimeout: 6000,
      pingTimeout: 2000,
      maxMissedHeartbeats: 3,
      maxMissedPings: 2,
      enableActiveProbing: true,
      enableLogging: false,
    },
    localSequenceNumber: 0,
    ...fdExtras,
  };

  const localNode: NodeInfo = {
    id: 'local-node', status: 'ALIVE', version: 2, lastSeen: Date.now(),
    metadata: { address: '127.0.0.1', port: 3000 },
  };

  return {
    localNodeId: 'local-node',
    config: { gossipInterval: 1000, getSeedNodes: jest.fn().mockReturnValue([]) } as any,
    membership,
    failureDetector: { getStatus: jest.fn().mockReturnValue(fdStatus), start: jest.fn(), stop: jest.fn() } as any,
    transport: {
      getConnectedNodes: jest.fn().mockReturnValue([]),
      send: jest.fn().mockResolvedValue(undefined),
      onMessage: jest.fn(),
      removeMessageListener: jest.fn(),
      getLocalNodeInfo: jest.fn().mockReturnValue(localNode),
    } as any,
    keyManager: {} as any,
    gossipStrategy: {} as any,
    hashRing: { rebuild: jest.fn() } as any,
    recentUpdates: [],
    getLocalNodeInfo: jest.fn().mockReturnValue(localNode),
    addToRecentUpdates: jest.fn(),
    incrementVersion: jest.fn(),
    validateIncomingMembership: jest.fn().mockReturnValue(true),
    isBootstrapped: jest.fn().mockReturnValue(true),
    getClusterSize: jest.fn().mockReturnValue(members.length),
    rebuildHashRing: jest.fn(),
    joinCluster: jest.fn().mockResolvedValue(undefined),
    startGossipTimer: jest.fn(),
    stopGossipTimer: jest.fn(),
    sendImmediateGossip: jest.fn().mockResolvedValue(undefined),
    runAntiEntropyCycle: jest.fn(),
    ...overrides,
  } as unknown as IClusterManagerContext;
}

// ---------------------------------------------------------------------------
// setupRealTimeTracking timer callback (lines 118-128)
// ---------------------------------------------------------------------------

describe('ClusterIntrospection — setupRealTimeTracking interval fires', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('fires metrics-updated and state-changed events on timer tick', () => {
    const ctx = buildCtx({}, [makeMember('n1')]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);
    intr.startTracking();

    const metricEvents: unknown[] = [];
    const stateEvents: unknown[] = [];
    intr.on('metrics-updated', (m) => metricEvents.push(m));
    intr.on('state-changed', (s) => stateEvents.push(s));

    jest.advanceTimersByTime(5_000);

    expect(metricEvents.length).toBeGreaterThanOrEqual(1);
    expect(stateEvents.length).toBeGreaterThanOrEqual(1);
    intr.destroy();
  });

  it('trims performanceHistory to maxHistorySize (100)', () => {
    const ctx = buildCtx({}, [makeMember('n1')]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);
    intr.startTracking();

    // Advance enough ticks to exceed 100 entries (101 intervals × 5 s = 505 s)
    jest.advanceTimersByTime(5_000 * 101);

    expect(intr.getPerformanceHistory().length).toBeLessThanOrEqual(100);
    intr.destroy();
  });

  it('fires topology-changed on member-joined via membership event (line 139)', () => {
    const ctx = buildCtx({}, [makeMember('n1')]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);
    intr.startTracking();

    const topoEvents: unknown[] = [];
    intr.on('topology-changed', (t) => topoEvents.push(t));

    (ctx.membership as any).emit('member-joined', {});

    expect(topoEvents.length).toBe(1);
    intr.destroy();
  });

  it('fires topology-changed on member-left via membership event (line 145)', () => {
    const ctx = buildCtx({}, [makeMember('n1')]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);
    intr.startTracking();

    const topoEvents: unknown[] = [];
    intr.on('topology-changed', (t) => topoEvents.push(t));

    (ctx.membership as any).emit('member-left', {});

    expect(topoEvents.length).toBe(1);
    intr.destroy();
  });

  it('fires health-changed on membership-updated event (line 149)', () => {
    const ctx = buildCtx({}, [makeMember('n1')]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);
    intr.startTracking();

    const healthEvents: unknown[] = [];
    intr.on('health-changed', (h) => healthEvents.push(h));

    (ctx.membership as any).emit('membership-updated', {});

    expect(healthEvents.length).toBe(1);
    intr.destroy();
  });
});

// ---------------------------------------------------------------------------
// No-context guard paths (lines 189, 201, 288, 408, 457, 528, 552)
// ---------------------------------------------------------------------------

describe('ClusterIntrospection — no-context guards', () => {
  it('initializeVectorClock throws when no context (line 189)', () => {
    const intr = new ClusterIntrospection();
    // registerLogicalService calls initializeVectorClock — throw propagates
    expect(() => intr.registerLogicalService({
      id: 's1', type: 'chat', nodeId: 'n1', metadata: {}, stats: {}, lastUpdated: 0,
    })).toThrow('is not started');
    intr.destroy();
  });

  it('incrementVectorClock throws when no context (line 201)', () => {
    const ctx = buildCtx({}, [makeMember('n1')]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);

    // Register a service first (needs context), then remove context to trigger
    intr.registerLogicalService({
      id: 's1', type: 'chat', nodeId: 'n1', metadata: {}, stats: {}, lastUpdated: 0,
    });

    // Remove context reference via cast, then call updateLogicalService
    (intr as any).context = undefined;
    expect(() => intr.updateLogicalService('s1', { count: 1 })).toThrow('is not started');
    intr.destroy();
  });

  it('collectCurrentMetrics throws when no context (line 288)', () => {
    const intr = new ClusterIntrospection();
    expect(() => (intr as any).collectCurrentMetrics()).toThrow('is not started');
    intr.destroy();
  });

  it('getTopology throws when no context (line 408)', () => {
    const intr = new ClusterIntrospection();
    expect(() => intr.getTopology()).toThrow('is not started');
    intr.destroy();
  });

  it('getMetadata throws when no context (line 457)', () => {
    const intr = new ClusterIntrospection();
    expect(() => intr.getMetadata()).toThrow('is not started');
    intr.destroy();
  });

  it('getLocalVersion returns 0 when no context (line 528)', () => {
    const intr = new ClusterIntrospection();
    expect((intr as any).getLocalVersion()).toBe(0);
    intr.destroy();
  });

  it('getStabilityMetrics throws when no context (line 552)', () => {
    const intr = new ClusterIntrospection();
    expect(() => intr.getStabilityMetrics()).toThrow('is not started');
    intr.destroy();
  });
});

// ---------------------------------------------------------------------------
// messageLatency RTT path (lines 317-321)
// ---------------------------------------------------------------------------

describe('ClusterIntrospection — collectCurrentMetrics with RTTs', () => {
  it('computes messageLatency as average of valid roundTripTimes', () => {
    const fdExtras = {
      healthStatuses: [
        { nodeId: 'n2', roundTripTime: 10 },
        { nodeId: 'n3', roundTripTime: 30 },
        null,  // filtered out
        { nodeId: 'n4', roundTripTime: undefined }, // no RTT — filtered
      ],
    };
    const ctx = buildCtx({}, [makeMember('n1')], fdExtras);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);

    const metrics = (intr as any).collectCurrentMetrics();
    // Average of [10, 30] = 20
    expect(metrics.messageLatency).toBe(20);
    intr.destroy();
  });

  it('falls back to 50 when no valid RTTs are available', () => {
    const ctx = buildCtx({}, [makeMember('n1')]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);

    const metrics = (intr as any).collectCurrentMetrics();
    expect(metrics.messageLatency).toBe(50);
    intr.destroy();
  });
});

// ---------------------------------------------------------------------------
// getMetadata — tags iteration (lines 470-472, 480)
// ---------------------------------------------------------------------------

describe('ClusterIntrospection.getMetadata — tags', () => {
  it('aggregates member tags into a map', () => {
    const m1 = makeMember('n1', {
      metadata: { zone: 'za', region: 'us-east-1', tags: { env: 'prod', tier: 'api' } },
    });
    const m2 = makeMember('n2', {
      metadata: { zone: 'zb', region: 'us-east-1', tags: { env: 'prod', tier: 'db' } },
    });
    const ctx = buildCtx({}, [m1, m2]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);

    const meta = intr.getMetadata();
    expect(meta.tags['env']).toEqual(expect.arrayContaining(['prod']));
    expect(meta.tags['tier']).toEqual(expect.arrayContaining(['api', 'db']));
    intr.destroy();
  });

  it('includes nodeCount and roles from member metadata', () => {
    const m1 = makeMember('n1', { metadata: { zone: 'za', region: 'us-east-1', role: 'leader' } });
    const m2 = makeMember('n2', { metadata: { zone: 'zb', region: 'us-east-1', role: 'follower' } });
    const ctx = buildCtx({}, [m1, m2]);
    const intr = new ClusterIntrospection();
    intr.setContext(ctx);

    const meta = intr.getMetadata();
    expect(meta.nodeCount).toBe(2);
    expect(meta.roles).toContain('leader');
    expect(meta.roles).toContain('follower');
    intr.destroy();
  });
});
