/**
 * Coverage-gap tests for `ClusterCommunication`.
 *
 * Targets uncovered branches identified from coverage report:
 *   - joinCluster: transport.send failures, error emission
 *   - handleMessage: signature verification failures, certificate pinning failures
 *   - sendJoinResponse: missing target node, transport errors
 *   - sendPeriodicGossip: no targets, no recent updates
 *   - selectLoadBalancedTargets: connection-count sorting
 *   - runAntiEntropyCycle: disabled state, full sync
 *   - requestFullMembershipSync: transport errors
 */

import { ClusterCommunication } from '../../../../src/messaging/cluster/ClusterCommunication';
import type { IClusterManagerContext } from '../../../../src/cluster/core/IClusterManagerContext';
import type { MembershipEntry, NodeInfo } from '../../../../src/cluster/types';
import { MessageType, type Message, type NodeId } from '../../../../src/types';
import { InMemoryAdapter } from '../../../../src/transport/adapters/InMemoryAdapter';

// ─── Helper factories ─────────────────────────────────────────────────────────

function makeEntry(id: string, lastSeen = Date.now(), zone?: string): MembershipEntry {
  return {
    id,
    status: 'ALIVE',
    lastSeen,
    version: 1,
    lastUpdated: Date.now(),
    metadata: zone ? { zone } : {},
  };
}

function makeNodeInfo(id: string, zone?: string, address?: string, port?: number): NodeInfo {
  return {
    id,
    status: 'ALIVE',
    lastSeen: Date.now(),
    version: 1,
    metadata: {
      ...(zone ? { zone } : {}),
      ...(address ? { address } : {}),
      ...(port !== undefined ? { port } : {}),
    },
  };
}

function makeContext(overrides: Partial<IClusterManagerContext> = {}): IClusterManagerContext {
  const updatedNodes: NodeInfo[] = [];
  return {
    localNodeId: 'local-node',
    config: { getSeedNodes: () => [] } as any,
    keyManager: {
      signClusterPayload: (m: any) => m,
      getPublicKey: () => '',
      verifyClusterPayload: jest.fn().mockReturnValue(true),
      verifyPinnedCertificate: jest.fn().mockReturnValue(true),
    } as any,
    transport: {
      send: jest.fn().mockResolvedValue(undefined),
      getConnectedNodes: () => [],
    } as any,
    membership: {
      getAliveMembers: () => [],
      getAllMembers: () => [],
      updateNode: jest.fn().mockReturnValue(true),
    } as any,
    failureDetector: { recordNodeActivity: jest.fn() } as any,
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

describe('ClusterCommunication - coverage gaps', () => {
  let comm: ClusterCommunication;

  beforeEach(() => {
    jest.useFakeTimers();
    comm = new ClusterCommunication();
  });

  afterEach(() => {
    comm.stopGossipTimer();
    jest.useRealTimers();
  });

  // ─── joinCluster error paths ──────────────────────────────────────────────

  describe('joinCluster error handling', () => {
    it('emits communication-error when transport.send fails', async () => {
      const sendError = new Error('Network failure');
      const ctx = makeContext({
        config: { getSeedNodes: () => ['seed-1'] } as any,
        transport: {
          send: jest.fn().mockRejectedValue(sendError),
          getConnectedNodes: () => [],
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      await comm.joinCluster();

      expect(events).toHaveLength(1);
      expect(events[0].error).toBe(sendError);
      expect(events[0].operation).toBe('join-cluster');
      expect(events[0].target).toBe('seed-1');
    });

    it('emits communication-error when signing throws', async () => {
      const signingError = new Error('Key not found');
      const ctx = makeContext({
        config: { getSeedNodes: () => ['seed-2'] } as any,
        keyManager: {
          signClusterPayload: jest.fn().mockImplementation(() => {
            throw signingError;
          }),
          getPublicKey: () => '',
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      await comm.joinCluster();

      expect(events).toHaveLength(1);
      expect(events[0].error).toBe(signingError);
      expect(events[0].operation).toBe('join-cluster');
      expect(events[0].target).toBe('seed-2');
    });

    it('skips local node when present in seed nodes', async () => {
      const ctx = makeContext({
        localNodeId: 'local-node',
        config: { getSeedNodes: () => ['local-node', 'seed-3'] } as any,
      });
      comm.setContext(ctx);

      await comm.joinCluster();

      // Should only attempt to send to seed-3, not local-node
      expect(ctx.transport.send).toHaveBeenCalledTimes(1);
      expect((ctx.transport.send as jest.Mock).mock.calls[0][1].id).not.toBe('local-node');
    });

    it('parses network seed node addresses correctly', async () => {
      const ctx = makeContext({
        config: { getSeedNodes: () => ['192.168.1.100:9000'] } as any,
        transport: {
          send: jest.fn().mockResolvedValue(undefined),
          getConnectedNodes: () => [],
        } as any,
      });
      comm.setContext(ctx);

      await comm.joinCluster();

      const sendCall = (ctx.transport.send as jest.Mock).mock.calls[0];
      const targetNodeId: NodeId = sendCall[1];
      expect(targetNodeId.address).toBe('192.168.1.100');
      expect(targetNodeId.port).toBe(9000);
    });

    it('uses InMemoryAdapter seed node directly as node ID', async () => {
      const inMemory = new InMemoryAdapter({ id: 'local-node', address: 'localhost', port: 0 });
      const sendSpy = jest.spyOn(inMemory, 'send').mockResolvedValue(undefined);

      const ctx = makeContext({
        config: { getSeedNodes: () => ['node-0'] } as any,
        transport: inMemory,
      });
      comm.setContext(ctx);

      await comm.joinCluster();

      expect(sendSpy).toHaveBeenCalledTimes(1);
      const sendCall = sendSpy.mock.calls[0];
      const targetNodeId: NodeId = sendCall[1];
      expect(targetNodeId.id).toBe('node-0');
      expect(targetNodeId.address).toBe('localhost');
    });
  });

  // ─── handleMessage signature verification ─────────────────────────────────

  describe('handleMessage signature verification', () => {
    it('emits communication-error when signature verification fails', () => {
      const ctx = makeContext({
        keyManager: {
          signClusterPayload: (m: any) => m,
          getPublicKey: () => '',
          verifyClusterPayload: jest.fn().mockReturnValue(false), // signature invalid
          verifyPinnedCertificate: jest.fn().mockReturnValue(true),
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      const message: Message = {
        id: 'msg-1',
        type: MessageType.JOIN,
        data: {
          type: 'JOIN',
          nodeInfo: makeNodeInfo('remote-1'),
          isResponse: false,
          signature: 'bad-sig',
          signedBy: 'remote-1',
        },
        sender: { id: 'remote-1', address: '', port: 0 },
        timestamp: Date.now(),
      };

      comm.handleMessage(message);

      expect(events).toHaveLength(1);
      expect(events[0].error.message).toBe('Invalid signature');
      expect(events[0].operation).toBe('message-verification');
      expect(events[0].sender).toBe('remote-1');
      expect(ctx.membership.updateNode).not.toHaveBeenCalled();
    });

    it('emits communication-error when certificate pinning fails', () => {
      const ctx = makeContext({
        keyManager: {
          signClusterPayload: (m: any) => m,
          getPublicKey: () => '',
          verifyClusterPayload: jest.fn().mockReturnValue(true),
          verifyPinnedCertificate: jest.fn().mockReturnValue(false), // cert pinning failed
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      const message: Message = {
        id: 'msg-2',
        type: MessageType.JOIN,
        data: {
          type: 'JOIN',
          nodeInfo: makeNodeInfo('remote-2'),
          isResponse: false,
          signature: 'valid-sig',
          signedBy: 'wrong-key',
        },
        sender: { id: 'remote-2', address: '', port: 0 },
        timestamp: Date.now(),
      };

      comm.handleMessage(message);

      expect(events).toHaveLength(1);
      expect(events[0].error.message).toBe('Certificate pinning failed');
      expect(events[0].operation).toBe('certificate-verification');
      expect(events[0].sender).toBe('remote-2');
      expect(ctx.membership.updateNode).not.toHaveBeenCalled();
    });

    it('records node activity even when verification passes', () => {
      const ctx = makeContext();
      comm.setContext(ctx);

      const message: Message = {
        id: 'msg-3',
        type: MessageType.JOIN,
        data: {
          type: 'JOIN',
          nodeInfo: makeNodeInfo('remote-3'),
          isResponse: false,
        },
        sender: { id: 'remote-3', address: '', port: 0 },
        timestamp: Date.now(),
      };

      comm.handleMessage(message);

      expect(ctx.failureDetector.recordNodeActivity).toHaveBeenCalledWith('remote-3');
    });

    it('emits communication-error when message handling throws', () => {
      const ctx = makeContext({
        membership: {
          getAliveMembers: () => [],
          getAllMembers: () => [],
          updateNode: jest.fn().mockImplementation(() => {
            throw new Error('DB locked');
          }),
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      const message: Message = {
        id: 'msg-4',
        type: MessageType.JOIN,
        data: {
          type: 'JOIN',
          nodeInfo: makeNodeInfo('remote-4'),
          isResponse: false,
        },
        sender: { id: 'remote-4', address: '', port: 0 },
        timestamp: Date.now(),
      };

      comm.handleMessage(message);

      expect(events).toHaveLength(1);
      expect(events[0].error.message).toBe('DB locked');
      expect(events[0].operation).toBe('message-handling');
    });
  });

  // ─── sendJoinResponse error paths ─────────────────────────────────────────

  describe('sendJoinResponse error handling', () => {
    it('emits communication-error when target node not found in membership', async () => {
      const ctx = makeContext({
        membership: {
          getAliveMembers: () => [makeEntry('other-node')], // 'target-1' not present
          getAllMembers: () => [],
          updateNode: jest.fn(),
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      await (comm as any).sendJoinResponse('target-1');

      expect(events).toHaveLength(1);
      expect(events[0].error.message).toContain('Target node not found');
      expect(events[0].operation).toBe('join-response');
      expect(events[0].target).toBe('target-1');
    });

    it('emits communication-error when target node has no address metadata', async () => {
      const ctx = makeContext({
        membership: {
          getAliveMembers: () => [makeEntry('target-2')], // no metadata.address
          getAllMembers: () => [],
          updateNode: jest.fn(),
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      await (comm as any).sendJoinResponse('target-2');

      expect(events).toHaveLength(1);
      expect(events[0].error.message).toContain('missing address');
      expect(events[0].operation).toBe('join-response');
    });

    it('emits communication-error when transport.send fails', async () => {
      const sendError = new Error('Connection timeout');
      const ctx = makeContext({
        membership: {
          getAliveMembers: () => [
            {
              ...makeEntry('target-3'),
              metadata: { address: '10.0.0.1', port: 8080 },
            },
          ],
          getAllMembers: () => [],
          updateNode: jest.fn(),
        } as any,
        transport: {
          send: jest.fn().mockRejectedValue(sendError),
          getConnectedNodes: () => [],
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      await (comm as any).sendJoinResponse('target-3');

      expect(events).toHaveLength(1);
      expect(events[0].error).toBe(sendError);
      expect(events[0].operation).toBe('join-response');
      expect(events[0].target).toBe('target-3');
    });
  });

  // ─── sendPeriodicGossip early returns ─────────────────────────────────────

  describe('sendPeriodicGossip edge cases', () => {
    it('returns early when no targets after filtering local node', async () => {
      const ctx = makeContext({
        localNodeId: 'only-node',
        membership: {
          getAliveMembers: () => [makeEntry('only-node')],
          getAllMembers: () => [],
          updateNode: jest.fn(),
        } as any,
      });
      comm.setContext(ctx);

      await (comm as any).sendPeriodicGossip([makeEntry('only-node')]);

      expect(ctx.transport.send).not.toHaveBeenCalled();
    });

    it('returns early when recentUpdates is empty', async () => {
      const ctx = makeContext({
        recentUpdates: [], // empty updates
        membership: {
          getAliveMembers: () => [makeEntry('local-node'), makeEntry('remote-1')],
          getAllMembers: () => [],
          updateNode: jest.fn(),
        } as any,
      });
      comm.setContext(ctx);

      await (comm as any).sendPeriodicGossip([makeEntry('remote-1')]);

      expect(ctx.transport.send).not.toHaveBeenCalled();
    });

    it('clears recentUpdates after successful gossip', async () => {
      const updates = [makeNodeInfo('node-1'), makeNodeInfo('node-2')];
      const ctx = makeContext({
        recentUpdates: updates,
        membership: {
          getAliveMembers: () => [makeEntry('local-node'), makeEntry('remote-1')],
          getAllMembers: () => [],
          updateNode: jest.fn(),
        } as any,
      });
      comm.setContext(ctx);

      await (comm as any).sendPeriodicGossip([
        { ...makeEntry('remote-1'), metadata: { address: '10.0.0.2', port: 8080 } },
      ]);

      expect(updates).toHaveLength(0); // cleared
    });
  });

  // ─── selectLoadBalancedTargets ────────────────────────────────────────────

  describe('selectLoadBalancedTargets', () => {
    it('returns random targets when no context', () => {
      const nodes = [makeEntry('n1'), makeEntry('n2'), makeEntry('n3')];
      const result = (comm as any).selectLoadBalancedTargets(nodes, 2);
      expect(result).toHaveLength(2);
    });

    it('prefers nodes with fewer connections', () => {
      const ctx = makeContext({
        transport: {
          send: jest.fn(),
          getConnectedNodes: () => [
            { id: 'n1', address: '', port: 0 }, // n1 has 2 connections
            { id: 'n1', address: '', port: 0 },
            { id: 'n2', address: '', port: 0 }, // n2 has 1 connection
            // n3 has 0 connections
          ],
        } as any,
      });
      comm.setContext(ctx);
      comm.updateGossipStrategy({ strategy: 'load-balanced' });

      const nodes = [makeEntry('n1'), makeEntry('n2'), makeEntry('n3')];
      const result = (comm as any).selectLoadBalancedTargets(nodes, 2);

      // Should pick n3 (0 conns) and n2 (1 conn), not n1 (2 conns)
      const ids = result.map((n: MembershipEntry) => n.id);
      expect(ids).toContain('n3');
      expect(ids).toContain('n2');
      expect(ids).not.toContain('n1');
    });
  });

  // ─── runAntiEntropyCycle ──────────────────────────────────────────────────

  describe('runAntiEntropyCycle', () => {
    it('does nothing when antiEntropy is disabled', () => {
      const ctx = makeContext();
      comm.setContext(ctx);
      comm.updateConfig({ antiEntropy: { enabled: false, interval: 30000, forceFullSync: false } });

      comm.runAntiEntropyCycle();

      expect(ctx.transport.send).not.toHaveBeenCalled();
    });

    it('does nothing without context', () => {
      comm.runAntiEntropyCycle();
      // Should not throw
    });

    it('selects up to 3 random targets for full sync', () => {
      const ctx = makeContext({
        membership: {
          getAliveMembers: () => [
            makeEntry('n1'),
            makeEntry('n2'),
            makeEntry('n3'),
            makeEntry('n4'),
            makeEntry('n5'),
          ],
          getAllMembers: () => [],
          updateNode: jest.fn(),
        } as any,
      });
      comm.setContext(ctx);

      comm.runAntiEntropyCycle();

      // Should call requestFullMembershipSync internally, which calls transport.send
      // We can't directly assert on private method, but we can verify the outcome
      expect(ctx.transport.send).toHaveBeenCalledTimes(3);
    });
  });

  // ─── requestFullMembershipSync ────────────────────────────────────────────

  describe('requestFullMembershipSync', () => {
    it('emits communication-error when transport.send fails', async () => {
      const syncError = new Error('Sync failed');
      const ctx = makeContext({
        membership: {
          getAliveMembers: () => [],
          getAllMembers: () => [makeEntry('n1')],
          updateNode: jest.fn(),
        } as any,
        transport: {
          send: jest.fn().mockRejectedValue(syncError),
          getConnectedNodes: () => [],
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      await (comm as any).requestFullMembershipSync('target-sync');

      expect(events).toHaveLength(1);
      expect(events[0].error).toBe(syncError);
      expect(events[0].operation).toBe('anti-entropy');
      expect(events[0].target).toBe('target-sync');
    });
  });

  // ─── gossip timer error emission ──────────────────────────────────────────

  describe('gossip timer error handling', () => {
    it('emits communication-error when periodic gossip throws', async () => {
      const gossipError = new Error('Gossip explosion');
      const ctx = makeContext({
        membership: {
          getAliveMembers: jest.fn().mockImplementation(() => {
            throw gossipError;
          }),
          getAllMembers: () => [],
          updateNode: jest.fn(),
        } as any,
      });
      comm.setContext(ctx);

      const events: any[] = [];
      comm.on('communication-error', (e) => events.push(e));

      comm.startGossipTimer();
      await jest.advanceTimersByTimeAsync(1000); // Trigger one gossip interval

      expect(events).toHaveLength(1);
      expect(events[0].error).toBe(gossipError);
      expect(events[0].operation).toBe('periodic-gossip');
    });
  });
});
