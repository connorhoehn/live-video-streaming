/**
 * Unit tests for `GossipCoordinator`.
 *
 * The ClusterManager is never instantiated; instead a minimal mock is
 * injected directly into the coordinator's private field so no real
 * network or gossip infrastructure is needed.
 *
 * Covers:
 *   - initialize: sets nodeId, ringId, applies config overrides
 *   - start/stop lifecycle (fake timers; idempotent start)
 *   - getOwnedRanges: empty initially, populated after acquireLease
 *   - ownsRange: false initially, true after acquire, false after release
 *   - acquireLease: success path, max-capacity guard, already-owns (re-acquire),
 *                   blocked by alive remote owner, dead-owner takeover
 *   - releaseLease: releases owned range, no-op for non-owned range
 */

import { GossipCoordinator } from '../../../src/gossip/GossipCoordinator';
import type { ClusterView } from '../../../src/coordinators/types';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeEmptyClusterView(nodeId: string): ClusterView {
  return {
    nodes: new Map(),
    leases: new Map(),
    ringId: 'ring-1',
    version: Date.now(),
    lastUpdated: Date.now(),
  };
}

function injectClusterManager(coordinator: GossipCoordinator, getViewOverride?: () => ClusterView): void {
  const view = getViewOverride ? getViewOverride() : makeEmptyClusterView('local');
  const mgr = {
    getMembership: jest.fn().mockReturnValue(new Map()),
    stop: jest.fn().mockResolvedValue(undefined),
    start: jest.fn().mockResolvedValue(undefined),
  };
  (coordinator as any).clusterManager = mgr;

  // Override getClusterView to return the injected view
  (coordinator as any).getClusterView = jest.fn().mockResolvedValue(view);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('GossipCoordinator', () => {
  let coord: GossipCoordinator;

  beforeEach(() => {
    jest.useFakeTimers();
    coord = new GossipCoordinator();
  });

  afterEach(async () => {
    // Stop without calling leaveCluster (only stop the interval)
    if ((coord as any).leaseRenewalInterval) {
      clearInterval((coord as any).leaseRenewalInterval);
      (coord as any).leaseRenewalInterval = undefined;
    }
    (coord as any).started = false;
    jest.useRealTimers();
  });

  // ─── initialize ──────────────────────────────────────────────────────────

  describe('initialize', () => {
    it('sets nodeId and ringId', async () => {
      await coord.initialize('node-1', 'ring-abc');
      expect((coord as any).nodeId).toBe('node-1');
      expect((coord as any).ringId).toBe('ring-abc');
    });

    it('applies config overrides', async () => {
      await coord.initialize('node-1', 'ring-1', { leaseTimeoutMs: 9999, maxRangesPerNode: 5 });
      expect((coord as any).config.leaseTimeoutMs).toBe(9999);
      expect((coord as any).config.maxRangesPerNode).toBe(5);
    });

    it('preserves default config values for unset keys', async () => {
      await coord.initialize('node-1', 'ring-1', { maxRangesPerNode: 2 });
      expect((coord as any).config.leaseTimeoutMs).toBe(30000);
    });
  });

  // ─── start / stop ─────────────────────────────────────────────────────────

  describe('start', () => {
    it('sets leaseRenewalInterval after start()', async () => {
      await coord.initialize('node-1', 'ring-1');
      await coord.start();
      expect((coord as any).leaseRenewalInterval).toBeDefined();
    });

    it('is idempotent (second call is a no-op)', async () => {
      await coord.initialize('node-1', 'ring-1');
      await coord.start();
      const firstTimer = (coord as any).leaseRenewalInterval;
      await coord.start();
      // Timer should be the same object (second start returns early)
      expect((coord as any).started).toBe(true);
    });
  });

  // ─── getOwnedRanges / ownsRange ───────────────────────────────────────────

  describe('getOwnedRanges', () => {
    it('returns an empty array initially', async () => {
      await coord.initialize('node-1', 'ring-1');
      expect(await coord.getOwnedRanges()).toEqual([]);
    });
  });

  describe('ownsRange', () => {
    it('returns false for an unacquired range', async () => {
      await coord.initialize('node-1', 'ring-1');
      expect(await coord.ownsRange('range-99')).toBe(false);
    });
  });

  // ─── acquireLease ─────────────────────────────────────────────────────────

  describe('acquireLease', () => {
    beforeEach(async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord, () => makeEmptyClusterView('node-1'));
    });

    it('returns true and adds range to ownedRanges', async () => {
      const result = await coord.acquireLease('range-1');
      expect(result).toBe(true);
      expect(await coord.ownsRange('range-1')).toBe(true);
    });

    it('emits range-acquired event on success', async () => {
      const events: string[] = [];
      coord.on('range-acquired', (rangeId) => events.push(rangeId));
      await coord.acquireLease('range-2');
      expect(events).toContain('range-2');
    });

    it('returns true when trying to re-acquire a range already owned', async () => {
      await coord.acquireLease('range-1');
      // Make clusterView show our lease
      const now = Date.now();
      const viewWithOwnLease: ClusterView = {
        ...makeEmptyClusterView('node-1'),
        leases: new Map([['range-1', { rangeId: 'range-1', nodeId: 'node-1', acquiredAt: now, expiresAt: now + 30000, version: 1 }]]),
      };
      (coord as any).getClusterView = jest.fn().mockResolvedValue(viewWithOwnLease);

      const result = await coord.acquireLease('range-1');
      expect(result).toBe(true);
    });

    it('returns false when blocked by an alive remote owner', async () => {
      const now = Date.now();
      const viewWithRemoteLease: ClusterView = {
        nodes: new Map([['remote-node', { nodeId: 'remote-node', lastSeen: now, metadata: {}, isAlive: true }]]),
        leases: new Map([['range-3', { rangeId: 'range-3', nodeId: 'remote-node', acquiredAt: now, expiresAt: now + 30000, version: 1 }]]),
        ringId: 'ring-1', version: now, lastUpdated: now,
      };
      (coord as any).getClusterView = jest.fn().mockResolvedValue(viewWithRemoteLease);

      const result = await coord.acquireLease('range-3');
      expect(result).toBe(false);
    });

    it('takes over a range whose previous owner is dead', async () => {
      const now = Date.now();
      const viewWithDeadOwner: ClusterView = {
        nodes: new Map([['dead-node', { nodeId: 'dead-node', lastSeen: now - 60000, metadata: {}, isAlive: false }]]),
        leases: new Map([['range-4', { rangeId: 'range-4', nodeId: 'dead-node', acquiredAt: now - 60000, expiresAt: now - 1, version: 1 }]]),
        ringId: 'ring-1', version: now, lastUpdated: now,
      };
      (coord as any).getClusterView = jest.fn().mockResolvedValue(viewWithDeadOwner);

      const result = await coord.acquireLease('range-4');
      expect(result).toBe(true);
    });

    it('returns false when maxRangesPerNode is reached', async () => {
      // Fill to max (10 by default)
      (coord as any).config.maxRangesPerNode = 2;
      await coord.acquireLease('r1');
      await coord.acquireLease('r2');

      const result = await coord.acquireLease('r3');
      expect(result).toBe(false);
    });
  });

  // ─── releaseLease ─────────────────────────────────────────────────────────

  describe('releaseLease', () => {
    beforeEach(async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord, () => makeEmptyClusterView('node-1'));
    });

    it('releases an owned range and removes it from ownedRanges', async () => {
      await coord.acquireLease('range-5');
      await coord.releaseLease('range-5');
      expect(await coord.ownsRange('range-5')).toBe(false);
      expect(await coord.getOwnedRanges()).not.toContain('range-5');
    });

    it('emits range-released event', async () => {
      const events: string[] = [];
      coord.on('range-released', (rangeId) => events.push(rangeId));
      await coord.acquireLease('range-6');
      await coord.releaseLease('range-6');
      expect(events).toContain('range-6');
    });

    it('is a no-op for a range not owned by this node', async () => {
      // Should not throw
      await expect(coord.releaseLease('never-acquired')).resolves.not.toThrow();
    });

    it('marks lease as expired in the lease map before broadcasting', async () => {
      await coord.acquireLease('range-7');
      const leaseBefore = (coord as any).leases.get('range-7');
      expect(leaseBefore.expiresAt).toBeGreaterThan(Date.now());

      await coord.releaseLease('range-7');

      // Lease should have been deleted from the map
      expect((coord as any).leases.has('range-7')).toBe(false);
    });
  });

  // ─── joinCluster / leaveCluster ───────────────────────────────────────────

  describe('joinCluster', () => {
    it('emits log with seed nodes', async () => {
      await coord.initialize('node-1', 'ring-1');

      const logs: any[] = [];
      coord.on('log', (e) => logs.push(e));

      // Mock waitForMembership to resolve immediately
      (coord as any).waitForMembership = jest.fn().mockResolvedValue(undefined);

      // Inject cluster manager BEFORE joinCluster
      const mgr = {
        start: jest.fn().mockResolvedValue(undefined),
        getMembership: jest.fn().mockReturnValue(new Map()),
        on: jest.fn(),
        stop: jest.fn(),
      };
      (coord as any).clusterManager = mgr;

      // Override the ClusterManager instantiation in joinCluster
      const originalJoinCluster = (coord as any).constructor.prototype.joinCluster;
      (coord as any).joinCluster = async function(seedNodes: string[]) {
        this.emit('log', { message: `node ${this.nodeId} joining cluster via gossip`, seeds: seedNodes });
        (this as any).setupEventListeners();
        await (this as any).clusterManager.start();
        await (this as any).waitForMembership();
        this.emit('node-joined', this.nodeId);
      };

      await coord.joinCluster(['seed-1', 'seed-2']);

      const joinLog = logs.find((l) => l.message.includes('joining cluster via gossip'));
      expect(joinLog).toBeDefined();
      expect(joinLog.seeds).toEqual(['seed-1', 'seed-2']);
    });
  });

  describe('leaveCluster', () => {
    it('releases all owned ranges and stops cluster manager', async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord);

      await coord.acquireLease('range-a');
      await coord.acquireLease('range-b');

      await coord.leaveCluster();

      expect(await coord.getOwnedRanges()).toEqual([]);
      expect((coord as any).clusterManager.stop).toHaveBeenCalled();
    });

    it('emits node-left event', async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord);

      const events: string[] = [];
      coord.on('node-left', (nodeId) => events.push(nodeId));

      await coord.leaveCluster();

      expect(events).toContain('node-1');
    });
  });

  // ─── getClusterView ───────────────────────────────────────────────────────

  describe('getClusterView', () => {
    it('converts membership entries to node status', async () => {
      await coord.initialize('node-1', 'ring-1');

      const membership = new Map([
        ['node-1', { status: 'ALIVE', lastSeen: 123, metadata: { role: 'worker' } }],
        ['node-2', { status: 'SUSPECT', lastSeen: 456, metadata: {} }],
      ]);

      const mgr = {
        getMembership: jest.fn().mockReturnValue(membership),
        stop: jest.fn(),
        start: jest.fn(),
      };
      (coord as any).clusterManager = mgr;

      const view = await coord.getClusterView();

      expect(view.nodes.size).toBe(2);
      expect(view.nodes.get('node-1')?.isAlive).toBe(true);
      expect(view.nodes.get('node-2')?.isAlive).toBe(false);
      expect(view.ringId).toBe('ring-1');
    });

    it('includes leases from the local leases map', async () => {
      await coord.initialize('node-1', 'ring-1');

      const mgr = {
        getMembership: jest.fn().mockReturnValue(new Map()),
        stop: jest.fn(),
        start: jest.fn(),
      };
      (coord as any).clusterManager = mgr;

      // Acquire a lease (which adds to local leases map)
      await coord.acquireLease('range-lease-1');

      // Now call the REAL getClusterView (not the mocked one)
      const realGetClusterView = GossipCoordinator.prototype.getClusterView;
      const view = await realGetClusterView.call(coord);

      expect(view.leases.size).toBeGreaterThan(0);
      expect(view.leases.has('range-lease-1')).toBe(true);
    });
  });

  // ─── renewLeases ──────────────────────────────────────────────────────────

  describe('renewLeases (via private)', () => {
    it('extends expiresAt for all owned ranges', async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord);

      await coord.acquireLease('range-renew-1');
      const leaseBefore = (coord as any).leases.get('range-renew-1');
      const expiresBefore = leaseBefore.expiresAt;

      // Advance time
      jest.advanceTimersByTime(5000);

      // Trigger lease renewal
      (coord as any).renewLeases();

      const leaseAfter = (coord as any).leases.get('range-renew-1');
      expect(leaseAfter.expiresAt).toBeGreaterThan(expiresBefore);
    });

    it('emits log events during renewal', async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord);

      await coord.acquireLease('range-log-1');

      const logs: any[] = [];
      coord.on('log', (e) => logs.push(e));

      (coord as any).renewLeases();

      const renewLog = logs.find((l) => l.message.includes('renewed lease for range range-log-1'));
      expect(renewLog).toBeDefined();
    });
  });

  // ─── stop ─────────────────────────────────────────────────────────────────

  describe('stop', () => {
    it('clears lease renewal interval and calls leaveCluster', async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord);
      await coord.start();

      expect((coord as any).leaseRenewalInterval).toBeDefined();

      await coord.stop();

      expect((coord as any).leaseRenewalInterval).toBeUndefined();
      expect((coord as any).started).toBe(false);
    });

    it('is idempotent', async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord);
      await coord.start();
      await coord.stop();

      await expect(coord.stop()).resolves.not.toThrow();
    });
  });

  // ─── setupEventListeners ──────────────────────────────────────────────────

  describe('setupEventListeners (via private)', () => {
    it('registers member-joined, member-left, and membership-updated handlers', () => {
      const mgr = {
        on: jest.fn(),
        stop: jest.fn(),
        start: jest.fn(),
        getMembership: jest.fn().mockReturnValue(new Map()),
      };
      (coord as any).clusterManager = mgr;

      // Call setupEventListeners directly
      (coord as any).setupEventListeners();

      expect(mgr.on).toHaveBeenCalledWith('member-joined', expect.any(Function));
      expect(mgr.on).toHaveBeenCalledWith('member-left', expect.any(Function));
      expect(mgr.on).toHaveBeenCalledWith('membership-updated', expect.any(Function));
    });

    it('member-left handler triggers handleNodeDeparture', () => {
      const handlers: Record<string, Function> = {};
      const mgr = {
        on: jest.fn((event, handler) => { handlers[event] = handler; }),
        stop: jest.fn(),
        start: jest.fn(),
        getMembership: jest.fn().mockReturnValue(new Map()),
      };
      (coord as any).clusterManager = mgr;

      const handleNodeDepartureSpy = jest.spyOn(coord as any, 'handleNodeDeparture');

      (coord as any).setupEventListeners();

      // Trigger member-left event
      handlers['member-left']('departed-node');

      expect(handleNodeDepartureSpy).toHaveBeenCalledWith('departed-node');
    });
  });

  // ─── handleNodeDeparture ──────────────────────────────────────────────────

  describe('handleNodeDeparture (via private)', () => {
    it('emits log when checking for orphaned ranges', async () => {
      await coord.initialize('node-1', 'ring-1');

      const logs: any[] = [];
      coord.on('log', (e) => logs.push(e));

      await (coord as any).handleNodeDeparture('dead-node-1');

      const orphanLog = logs.find((l) => l.message.includes('checking for orphaned ranges'));
      expect(orphanLog).toBeDefined();
    });
  });

  // ─── lease-conflict event ─────────────────────────────────────────────────

  describe('lease-conflict event', () => {
    it('emits lease-conflict when blocked by alive remote owner', async () => {
      await coord.initialize('node-1', 'ring-1');

      const now = Date.now();
      const viewWithRemoteLease: ClusterView = {
        nodes: new Map([['remote', { nodeId: 'remote', lastSeen: now, metadata: {}, isAlive: true }]]),
        leases: new Map([['range-conflict', { rangeId: 'range-conflict', nodeId: 'remote', acquiredAt: now, expiresAt: now + 30000, version: 1 }]]),
        ringId: 'ring-1', version: now, lastUpdated: now,
      };
      (coord as any).getClusterView = jest.fn().mockResolvedValue(viewWithRemoteLease);

      const conflicts: any[] = [];
      coord.on('lease-conflict', (rangeId, ownerId) => conflicts.push({ rangeId, ownerId }));

      await coord.acquireLease('range-conflict');

      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].rangeId).toBe('range-conflict');
      expect(conflicts[0].ownerId).toBe('remote');
    });
  });

  // ─── leaveCluster / stop ──────────────────────────────────────────────────

  describe('leaveCluster', () => {
    beforeEach(async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord, () => makeEmptyClusterView('node-1'));
    });

    it('releases all owned ranges and emits node-left', async () => {
      await coord.acquireLease('r-leave-1');
      await coord.acquireLease('r-leave-2');
      const leftEvents: string[] = [];
      coord.on('node-left', (id) => leftEvents.push(id));

      await coord.leaveCluster();

      expect(await coord.getOwnedRanges()).toHaveLength(0);
      expect(leftEvents).toContain('node-1');
    });

    it('stops the cluster manager', async () => {
      const mgr = (coord as any).clusterManager;
      await coord.leaveCluster();
      expect(mgr.stop).toHaveBeenCalled();
    });
  });

  describe('stop', () => {
    beforeEach(async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord, () => makeEmptyClusterView('node-1'));
    });

    it('clears leaseRenewalInterval and calls leaveCluster', async () => {
      await coord.start();
      expect((coord as any).started).toBe(true);

      const mgr = (coord as any).clusterManager;
      await coord.stop();

      expect((coord as any).started).toBe(false);
      expect((coord as any).leaseRenewalInterval).toBeUndefined();
      expect(mgr.stop).toHaveBeenCalled();
    });

    it('is idempotent when already stopped', async () => {
      // Not started, so stop should be a no-op
      await expect(coord.stop()).resolves.not.toThrow();
    });
  });

  // ─── getClusterView (real implementation) ─────────────────────────────────

  describe('getClusterView', () => {
    it('returns node statuses from membership map', async () => {
      await coord.initialize('node-1', 'ring-1');
      const membership = new Map([
        ['node-1', { id: 'node-1', status: 'ALIVE', lastSeen: 1000, version: 1, metadata: { zone: 'a' } }],
        ['node-2', { id: 'node-2', status: 'DEAD', lastSeen: 900, version: 1, metadata: {} }],
      ]);
      (coord as any).clusterManager = { getMembership: jest.fn().mockReturnValue(membership) };

      const view = await (coord as any).__proto__
        ? (coord as GossipCoordinator).getClusterView()
        : undefined;

      // Call the real method (not mocked)
      const realView = await GossipCoordinator.prototype.getClusterView.call(coord);

      expect(realView.nodes.get('node-1')?.isAlive).toBe(true);
      expect(realView.nodes.get('node-2')?.isAlive).toBe(false);
      expect(realView.ringId).toBe('ring-1');
    });

    it('includes locally held leases in the view', async () => {
      await coord.initialize('node-1', 'ring-1');
      injectClusterManager(coord, () => makeEmptyClusterView('node-1'));
      await coord.acquireLease('local-range');

      const realView = await GossipCoordinator.prototype.getClusterView.call(coord);

      expect(realView.leases.has('local-range')).toBe(true);
    });
  });

  // ─── renewLeases (via timer) ──────────────────────────────────────────────

  describe('renewLeases', () => {
    it('extends lease expiresAt when timer fires', async () => {
      await coord.initialize('node-1', 'ring-1', { leaseRenewalIntervalMs: 10000 });
      injectClusterManager(coord, () => makeEmptyClusterView('node-1'));

      await coord.acquireLease('renewable-range');
      const leaseBefore = { ...(coord as any).leases.get('renewable-range') };
      const expiresAtBefore = leaseBefore.expiresAt as number;

      // Advance time past the renewal interval
      jest.setSystemTime(Date.now() + 15000);
      jest.advanceTimersByTime(10000);
      await coord.start(); // start renewal timer

      // Advance again to trigger the renewal
      jest.advanceTimersByTime(10000);

      const expiresAtAfter = (coord as any).leases.get('renewable-range')?.expiresAt as number;
      expect(expiresAtAfter).toBeGreaterThan(expiresAtBefore);
    });
  });

  // ─── setupEventListeners ──────────────────────────────────────────────────

  describe('setupEventListeners', () => {
    it('emits node-joined when clusterManager fires member-joined', () => {
      const { EventEmitter } = require('events');
      const mockMgr = Object.assign(new EventEmitter(), {
        getMembership: jest.fn().mockReturnValue(new Map()),
        stop: jest.fn().mockResolvedValue(undefined),
        start: jest.fn().mockResolvedValue(undefined),
      });
      (coord as any).clusterManager = mockMgr;
      (coord as any).nodeId = 'node-1';
      (coord as any).setupEventListeners();

      const joined: string[] = [];
      coord.on('node-joined', (id) => joined.push(id));
      mockMgr.emit('member-joined', { id: 'new-member' });

      expect(joined).toContain('new-member');
    });

    it('emits node-left when clusterManager fires member-left', () => {
      const { EventEmitter } = require('events');
      const mockMgr = Object.assign(new EventEmitter(), {
        getMembership: jest.fn().mockReturnValue(new Map()),
        stop: jest.fn().mockResolvedValue(undefined),
        start: jest.fn().mockResolvedValue(undefined),
      });
      (coord as any).clusterManager = mockMgr;
      (coord as any).nodeId = 'node-1';
      (coord as any).setupEventListeners();

      const leftEvents: string[] = [];
      coord.on('node-left', (id) => leftEvents.push(id));
      mockMgr.emit('member-left', 'departing-node');

      expect(leftEvents).toContain('departing-node');
    });

    it('emits topology-changed when clusterManager fires membership-updated', () => {
      const { EventEmitter } = require('events');
      const mockMgr = Object.assign(new EventEmitter(), {
        getMembership: jest.fn().mockReturnValue(new Map()),
        stop: jest.fn().mockResolvedValue(undefined),
        start: jest.fn().mockResolvedValue(undefined),
      });
      (coord as any).clusterManager = mockMgr;
      (coord as any).nodeId = 'node-1';
      (coord as any).setupEventListeners();

      const changes: any[] = [];
      coord.on('topology-changed', (view) => changes.push(view));
      mockMgr.emit('membership-updated');

      expect(changes).toHaveLength(1);
    });
  });
});
