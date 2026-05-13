/**
 * Unit tests for `ClusterCommunication`.
 *
 * Covers:
 *   - constructor: default config values, gossipTargetSelection defaults
 *   - setContext / context guard (methods throw or no-op without context)
 *   - getConfig: returns a copy of current config
 *   - updateConfig: merges new values, updates gossipTargetSelection.maxTargets
 *   - updateGossipStrategy: merges partial strategy
 *   - isGossipTimerRunning: false initially, true after start, false after stop
 *   - startGossipTimer: throws without context, idempotent
 *   - stopGossipTimer: clears timer, safe to call twice
 *   - gossip target selection strategies (via private):
 *       selectGossipTargets: passes through to strategy, respects maxTargets/minTargets
 *       selectPreferentialTargets: sorts by lastSeen descending
 *       selectZoneAwareTargets: prefers same-zone nodes
 *       selectRandomTargets: returns ≤ count nodes
 *   - handleJoinMessage: no-op without context, self-message guard, updates membership
 *   - handleGossipMessage: no-op without context, emits gossip-received, updates via nodeInfo/diff
 */

import { ClusterCommunication } from '../../../../src/messaging/cluster/ClusterCommunication';
import type { IClusterManagerContext } from '../../../../src/cluster/core/IClusterManagerContext';
import type { MembershipEntry, NodeInfo } from '../../../../src/cluster/types';

// ─── Minimal context mock ────────────────────────────────────────────────────

function makeEntry(id: string, lastSeen = Date.now(), zone?: string): MembershipEntry {
  return {
    id, status: 'ALIVE', lastSeen, version: 1, lastUpdated: Date.now(),
    metadata: zone ? { zone } : {},
  };
}

function makeNodeInfo(id: string, zone?: string): NodeInfo {
  return {
    id, status: 'ALIVE', lastSeen: Date.now(), version: 1,
    metadata: zone ? { zone } : {},
  };
}

function makeContext(overrides: Partial<IClusterManagerContext> = {}): IClusterManagerContext {
  const updatedNodes: NodeInfo[] = [];
  return {
    localNodeId: 'local-node',
    config: { getSeedNodes: () => [] } as any,
    keyManager: { signClusterPayload: (m: any) => m, getPublicKey: () => '' } as any,
    transport: { send: jest.fn().mockResolvedValue(undefined), getConnectedNodes: () => [] } as any,
    membership: {
      getAliveMembers: () => [],
      getAllMembers: () => [],
      updateNode: jest.fn().mockReturnValue(true),
    } as any,
    failureDetector: {} as any,
    gossipStrategy: {} as any,
    hashRing: {} as any,
    recentUpdates: updatedNodes,
    getLocalNodeInfo: () => makeNodeInfo('local-node'),
    addToRecentUpdates: jest.fn(),
    incrementVersion: jest.fn(),
    validateIncomingMembership: jest.fn().mockReturnValue(true),
    isBootstrapped: () => true,
    getClusterSize: () => 1,
    rebuildHashRing: jest.fn(),
    joinCluster: jest.fn().mockResolvedValue(undefined),
    startGossipTimer: jest.fn(),
    stopGossipTimer: jest.fn(),
    sendImmediateGossip: jest.fn().mockResolvedValue(undefined),
    runAntiEntropyCycle: jest.fn(),
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ClusterCommunication', () => {
  let comm: ClusterCommunication;

  beforeEach(() => {
    jest.useFakeTimers();
    comm = new ClusterCommunication();
  });

  afterEach(() => {
    comm.stopGossipTimer();
    jest.useRealTimers();
  });

  // ─── constructor ──────────────────────────────────────────────────────────

  describe('constructor', () => {
    it('sets default gossipInterval', () => {
      expect(comm.getConfig().gossipInterval).toBe(1000);
    });

    it('sets default gossipFanout', () => {
      expect(comm.getConfig().gossipFanout).toBe(3);
    });

    it('sets default joinTimeout', () => {
      expect(comm.getConfig().joinTimeout).toBe(5000);
    });

    it('accepts partial config overrides', () => {
      const c = new ClusterCommunication({ gossipInterval: 500, gossipFanout: 2 });
      expect(c.getConfig().gossipInterval).toBe(500);
      expect(c.getConfig().gossipFanout).toBe(2);
    });
  });

  // ─── context guard ────────────────────────────────────────────────────────

  describe('context guard', () => {
    it('startGossipTimer throws without context', () => {
      expect(() => comm.startGossipTimer()).toThrow('requires context');
    });

    it('handleJoinMessage is a no-op without context', () => {
      // Should not throw
      expect(() => comm.handleJoinMessage(
        { type: 'JOIN', nodeInfo: makeNodeInfo('n1'), isResponse: false },
        'n1',
      )).not.toThrow();
    });

    it('handleGossipMessage is a no-op without context', () => {
      expect(() => comm.handleGossipMessage({ type: 'GOSSIP' })).not.toThrow();
    });
  });

  // ─── getConfig / updateConfig ─────────────────────────────────────────────

  describe('getConfig', () => {
    it('returns a copy (mutation does not affect internal state)', () => {
      const cfg = comm.getConfig();
      cfg.gossipInterval = 9999;
      expect(comm.getConfig().gossipInterval).toBe(1000);
    });
  });

  describe('updateConfig', () => {
    it('merges new values into existing config', () => {
      comm.updateConfig({ gossipInterval: 250 });
      expect(comm.getConfig().gossipInterval).toBe(250);
    });

    it('updates gossipTargetSelection.maxTargets when gossipFanout changes', () => {
      comm.updateConfig({ gossipFanout: 5 });
      expect(comm.getConfig().gossipFanout).toBe(5);
      // maxTargets in the selection object should also be 5
      expect((comm as any).gossipTargetSelection.maxTargets).toBe(5);
    });

    it('preserves unmentioned config keys', () => {
      comm.updateConfig({ gossipFanout: 2 });
      expect(comm.getConfig().joinTimeout).toBe(5000);
    });
  });

  // ─── updateGossipStrategy ─────────────────────────────────────────────────

  describe('updateGossipStrategy', () => {
    it('merges partial strategy update', () => {
      comm.updateGossipStrategy({ strategy: 'preferential' });
      expect((comm as any).gossipTargetSelection.strategy).toBe('preferential');
      // minTargets unchanged
      expect((comm as any).gossipTargetSelection.minTargets).toBe(1);
    });
  });

  // ─── isGossipTimerRunning ─────────────────────────────────────────────────

  describe('isGossipTimerRunning', () => {
    it('returns false before start', () => {
      expect(comm.isGossipTimerRunning()).toBe(false);
    });

    it('returns true after startGossipTimer', () => {
      comm.setContext(makeContext());
      comm.startGossipTimer();
      expect(comm.isGossipTimerRunning()).toBe(true);
    });

    it('returns false after stopGossipTimer', () => {
      comm.setContext(makeContext());
      comm.startGossipTimer();
      comm.stopGossipTimer();
      expect(comm.isGossipTimerRunning()).toBe(false);
    });
  });

  // ─── startGossipTimer / stopGossipTimer ───────────────────────────────────

  describe('startGossipTimer', () => {
    it('is idempotent (calling twice does not create a second timer)', () => {
      const ctx = makeContext();
      comm.setContext(ctx);
      comm.startGossipTimer();
      const timer1 = (comm as any).gossipTimer;
      comm.startGossipTimer(); // second call should no-op
      expect((comm as any).gossipTimer).toBe(timer1);
    });
  });

  describe('stopGossipTimer', () => {
    it('is safe to call when timer is not running', () => {
      expect(() => comm.stopGossipTimer()).not.toThrow();
    });
  });

  // ─── gossip target selection ──────────────────────────────────────────────

  describe('gossip target selection', () => {
    const nodes = [
      makeEntry('n1', 100),
      makeEntry('n2', 200),
      makeEntry('n3', 300),
      makeEntry('n4', 400),
      makeEntry('n5', 50),
    ];

    describe('selectGossipTargets (strategy=random)', () => {
      it('returns at most gossipFanout nodes', () => {
        const targets = (comm as any).selectGossipTargets(nodes, 2);
        expect(targets.length).toBeLessThanOrEqual(2);
      });

      it('returns all nodes when count >= nodes.length', () => {
        const few = [makeEntry('x1'), makeEntry('x2')];
        const targets = (comm as any).selectGossipTargets(few, 10);
        expect(targets).toHaveLength(2);
      });

      it('returns all nodes when nodes.length <= minTargets', () => {
        const one = [makeEntry('only')];
        const targets = (comm as any).selectGossipTargets(one, 3);
        expect(targets).toHaveLength(1);
      });
    });

    describe('selectPreferentialTargets', () => {
      it('returns nodes sorted by lastSeen descending', () => {
        const result = (comm as any).selectPreferentialTargets(nodes, 3);
        // sorted descending by lastSeen: n4(400), n3(300), n2(200)
        expect(result.map((n: MembershipEntry) => n.id)).toEqual(['n4', 'n3', 'n2']);
      });

      it('returns exactly count nodes', () => {
        const result = (comm as any).selectPreferentialTargets(nodes, 2);
        expect(result).toHaveLength(2);
      });
    });

    describe('selectZoneAwareTargets', () => {
      it('prefers same-zone nodes when context has a zone', () => {
        const ctx = makeContext({
          getLocalNodeInfo: () => makeNodeInfo('local-node', 'us-east-1a'),
        });
        comm.setContext(ctx);

        const zoneNodes = [
          makeEntry('same-1', 100, 'us-east-1a'),
          makeEntry('same-2', 100, 'us-east-1a'),
          makeEntry('other-1', 100, 'us-west-2a'),
          makeEntry('other-2', 100, 'us-west-2a'),
        ];
        const result = (comm as any).selectZoneAwareTargets(zoneNodes, 2);
        // Should pick from same zone first
        const ids = result.map((n: MembershipEntry) => n.id);
        expect(ids).toEqual(expect.arrayContaining(['same-1', 'same-2']));
      });

      it('falls back to random when no context', () => {
        const zoneNodes = [makeEntry('a'), makeEntry('b'), makeEntry('c')];
        const result = (comm as any).selectZoneAwareTargets(zoneNodes, 2);
        expect(result).toHaveLength(2);
      });
    });

    describe('selectRandomTargets', () => {
      it('returns exactly count nodes from a larger pool', () => {
        const result = (comm as any).selectRandomTargets(nodes, 3);
        expect(result).toHaveLength(3);
      });

      it('returns all nodes when count >= pool size', () => {
        const result = (comm as any).selectRandomTargets(nodes, 10);
        expect(result).toHaveLength(5);
      });
    });
  });

  // ─── handleJoinMessage ────────────────────────────────────────────────────

  describe('handleJoinMessage', () => {
    it('does nothing when sender is local node', () => {
      const ctx = makeContext();
      comm.setContext(ctx);
      comm.handleJoinMessage(
        { type: 'JOIN', nodeInfo: makeNodeInfo('local-node'), isResponse: false },
        'local-node',
      );
      expect(ctx.membership.updateNode).not.toHaveBeenCalled();
    });

    it('calls membership.updateNode for a valid join from a remote node', () => {
      const ctx = makeContext();
      comm.setContext(ctx);
      comm.handleJoinMessage(
        { type: 'JOIN', nodeInfo: makeNodeInfo('remote-1'), isResponse: false },
        'remote-1',
      );
      expect(ctx.membership.updateNode).toHaveBeenCalledWith(expect.objectContaining({ id: 'remote-1' }));
    });

    it('processes membershipSnapshot in a join response', () => {
      const ctx = makeContext();
      comm.setContext(ctx);
      comm.handleJoinMessage(
        {
          type: 'JOIN',
          nodeInfo: makeNodeInfo('remote-1'),
          isResponse: true,
          membershipSnapshot: [makeNodeInfo('snap-1'), makeNodeInfo('snap-2')],
        },
        'remote-1',
      );
      // updateNode called once for sender + twice for snapshot
      expect((ctx.membership.updateNode as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(3);
    });
  });

  // ─── handleGossipMessage ──────────────────────────────────────────────────

  describe('handleGossipMessage', () => {
    it('emits gossip-received with the message', () => {
      const ctx = makeContext();
      comm.setContext(ctx);
      const events: any[] = [];
      comm.on('gossip-received', (m) => events.push(m));

      comm.handleGossipMessage({ type: 'GOSSIP', nodeInfo: makeNodeInfo('g1') });
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('GOSSIP');
    });

    it('updates membership from nodeInfo', () => {
      const ctx = makeContext();
      comm.setContext(ctx);
      comm.handleGossipMessage({ type: 'GOSSIP', nodeInfo: makeNodeInfo('g2') });
      expect(ctx.membership.updateNode).toHaveBeenCalledWith(expect.objectContaining({ id: 'g2' }));
    });

    it('processes membershipDiff entries', () => {
      const ctx = makeContext();
      comm.setContext(ctx);
      comm.handleGossipMessage({
        type: 'GOSSIP',
        membershipDiff: [makeNodeInfo('d1'), makeNodeInfo('d2')],
      });
      expect((ctx.membership.updateNode as jest.Mock).mock.calls.length).toBe(2);
    });

    it('skips updates that fail validateIncomingMembership', () => {
      const ctx = makeContext({
        validateIncomingMembership: jest.fn().mockReturnValue(false),
      });
      comm.setContext(ctx);
      comm.handleGossipMessage({ type: 'GOSSIP', nodeInfo: makeNodeInfo('bad') });
      expect(ctx.membership.updateNode).not.toHaveBeenCalled();
    });
  });
});
