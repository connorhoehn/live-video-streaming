/**
 * Coverage-gap tests for ClusterCommunication
 * (src/messaging/cluster/ClusterCommunication.ts).
 *
 * The existing unit test covers: constructor defaults, context guards,
 * getConfig/updateConfig/updateGossipStrategy, timer idempotency,
 * selectPreferentialTargets, selectZoneAwareTargets (with+without context),
 * selectRandomTargets, handleJoinMessage, handleGossipMessage.
 *
 * This file covers the remaining uncovered lines:
 *   64-115  joinCluster (all paths)
 *   138-145 gossip timer interval callback body
 *   170-214 handleMessage (signature verification + switch dispatch + error)
 *   260     sendJoinResponse early-return guard
 *   278-308 sendJoinResponse success + error path
 *   352-410 sendPeriodicGossip (all paths)
 *   429-435 selectGossipTargets switch: preferential / zone-aware / load-balanced / default
 *   469     selectZoneAwareTargets: no-zone on local node fallback
 *   488     selectZoneAwareTargets: cross-zone fill loop
 *   500-568 selectLoadBalancedTargets, runAntiEntropyCycle, requestFullMembershipSync
 */

import { ClusterCommunication } from '../../../../src/messaging/cluster/ClusterCommunication';
import { InMemoryAdapter } from '../../../../src/transport/adapters/InMemoryAdapter';
import type { IClusterManagerContext } from '../../../../src/cluster/core/IClusterManagerContext';
import type { MembershipEntry, NodeInfo } from '../../../../src/cluster/types';
import { MessageType } from '../../../../src/types';
import type { Message } from '../../../../src/types';

// ---------------------------------------------------------------------------
// Shared test helpers
// ---------------------------------------------------------------------------

function makeEntry(
  id: string,
  lastSeen = Date.now(),
  zone?: string,
  address?: string,
  port?: number,
): MembershipEntry {
  return {
    id, status: 'ALIVE', lastSeen, version: 1, lastUpdated: Date.now(),
    metadata: { zone, address, port },
  };
}

function makeNodeInfo(id: string, zone?: string): NodeInfo {
  return { id, status: 'ALIVE', lastSeen: Date.now(), version: 1, metadata: zone ? { zone } : {} };
}

function makeContext(overrides: Partial<IClusterManagerContext> = {}): IClusterManagerContext {
  const recentUpdates: NodeInfo[] = [];
  return {
    localNodeId: 'local-node',
    config: { getSeedNodes: () => [] } as any,
    keyManager: {
      signClusterPayload: (m: any) => m,
      verifyClusterPayload: jest.fn().mockReturnValue(true),
      verifyPinnedCertificate: jest.fn().mockReturnValue(true),
      getPublicKey: () => '',
    } as any,
    transport: {
      send: jest.fn().mockResolvedValue(undefined),
      getConnectedNodes: jest.fn().mockReturnValue([]),
    } as any,
    membership: {
      getAliveMembers: jest.fn().mockReturnValue([]),
      getAllMembers: jest.fn().mockReturnValue([]),
      updateNode: jest.fn().mockReturnValue(true),
    } as any,
    failureDetector: { recordNodeActivity: jest.fn() } as any,
    gossipStrategy: {} as any,
    hashRing: {} as any,
    recentUpdates,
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

// ---------------------------------------------------------------------------
// joinCluster (lines 64-115)
// ---------------------------------------------------------------------------

describe('ClusterCommunication.joinCluster', () => {
  it('is a no-op when there are no seed nodes', async () => {
    const ctx = makeContext({ config: { getSeedNodes: () => [] } as any });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    await expect(comm.joinCluster()).resolves.toBeUndefined();
    expect((ctx.transport.send as jest.Mock)).not.toHaveBeenCalled();
  });

  it('skips the seed node when it equals localNodeId', async () => {
    const ctx = makeContext({
      config: { getSeedNodes: () => ['local-node'] } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    await comm.joinCluster();
    expect((ctx.transport.send as jest.Mock)).not.toHaveBeenCalled();
  });

  it('sends a JOIN via plain-object transport (non-InMemoryAdapter) with host:port seed', async () => {
    const ctx = makeContext({
      config: { getSeedNodes: () => ['10.0.0.5:4000'] } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    await comm.joinCluster();
    expect(ctx.transport.send as jest.Mock).toHaveBeenCalledTimes(1);
    const [, target] = (ctx.transport.send as jest.Mock).mock.calls[0];
    expect(target.address).toBe('10.0.0.5');
    expect(target.port).toBe(4000);
  });

  it('defaults port to 8080 for seed nodes without a colon', async () => {
    const ctx = makeContext({
      config: { getSeedNodes: () => ['192.168.1.1'] } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    await comm.joinCluster();
    const [, target] = (ctx.transport.send as jest.Mock).mock.calls[0];
    expect(target.address).toBe('192.168.1.1');
    expect(target.port).toBe(8080);
  });

  it('uses seed node as node ID when transport is an InMemoryAdapter', async () => {
    const adapter = new InMemoryAdapter({ id: 'local-node', address: 'localhost', port: 0 });
    const ctx = makeContext({
      config: { getSeedNodes: () => ['seed-node-1'] } as any,
      transport: Object.assign(adapter, { send: jest.fn().mockResolvedValue(undefined) }) as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    await comm.joinCluster();
    const [, target] = (ctx.transport.send as jest.Mock).mock.calls[0];
    expect(target.id).toBe('seed-node-1');
    expect(target.address).toBe('localhost');
    expect(target.port).toBe(0);
  });

  it('emits communication-error when transport.send rejects', async () => {
    const ctx = makeContext({
      config: { getSeedNodes: () => ['bad-host:9999'] } as any,
      transport: { send: jest.fn().mockRejectedValue(new Error('network error')), getConnectedNodes: jest.fn().mockReturnValue([]) } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    await comm.joinCluster();
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0].operation).toBe('join-cluster');
  });

  it('emits communication-error when signClusterPayload throws', async () => {
    const ctx = makeContext({
      config: { getSeedNodes: () => ['10.0.0.1:1234'] } as any,
      keyManager: {
        signClusterPayload: () => { throw new Error('sign fail'); },
        verifyClusterPayload: jest.fn().mockReturnValue(true),
        verifyPinnedCertificate: jest.fn().mockReturnValue(true),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    await comm.joinCluster();
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0].operation).toBe('join-cluster');
  });
});

// ---------------------------------------------------------------------------
// gossip timer interval callback (lines 138-145)
// ---------------------------------------------------------------------------

describe('ClusterCommunication — gossip timer callback', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('calls sendPeriodicGossip when there are > 1 alive members', async () => {
    const n2 = makeEntry('n2', Date.now(), undefined, '10.0.0.2', 4002);
    const local = makeEntry('local-node');
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([local, n2]),
        getAllMembers: jest.fn().mockReturnValue([local, n2]),
        updateNode: jest.fn().mockReturnValue(true),
      } as any,
    });
    // Add a recent update so sendPeriodicGossip actually sends
    ctx.recentUpdates.push(makeNodeInfo('local-node'));

    const comm = new ClusterCommunication({ gossipInterval: 100 });
    comm.setContext(ctx);
    comm.startGossipTimer();

    jest.advanceTimersByTime(150);
    await Promise.resolve(); // flush microtasks

    comm.stopGossipTimer();
    expect(ctx.transport.send as jest.Mock).toHaveBeenCalled();
  });

  it('does not call sendPeriodicGossip when alone (1 alive member)', () => {
    // Sole-member node: gossip-broadcast is skipped, but the timer still
    // re-attempts joinCluster() against seeds (see "re-attempts join when
    // alone" test below). We assert specifically that sendPeriodicGossip
    // is the no-op path, not that no sends happen at all.
    const ctx = makeContext({
      config: { getSeedNodes: () => [] } as any,
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([makeEntry('local-node')]),
        getAllMembers: jest.fn().mockReturnValue([]),
        updateNode: jest.fn().mockReturnValue(true),
      } as any,
    });
    const comm = new ClusterCommunication({ gossipInterval: 100 });
    comm.setContext(ctx);
    comm.startGossipTimer();
    jest.advanceTimersByTime(150);
    comm.stopGossipTimer();
    expect(ctx.transport.send as jest.Mock).not.toHaveBeenCalled();
  });

  it('re-attempts joinCluster when alone (defect 2c from live-video-streaming)', async () => {
    // Regression guard: under k8s rolling startup, the initial joinCluster()
    // at boot can race ahead of peers' TCP listeners. Without a re-attempt,
    // the singleton node stays alone forever — sendPeriodicGossip
    // short-circuits at aliveMembers<=1 and recentUpdates is never populated.
    // The fix: on each gossip tick where we're still alone, retry joinCluster.
    const ctx = makeContext({
      config: { getSeedNodes: () => ['peer-1:4101', 'peer-2:4101'] } as any,
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([makeEntry('local-node')]),
        getAllMembers: jest.fn().mockReturnValue([]),
        updateNode: jest.fn().mockReturnValue(true),
      } as any,
    });
    const comm = new ClusterCommunication({ gossipInterval: 100 });
    comm.setContext(ctx);
    comm.startGossipTimer();
    jest.advanceTimersByTime(150);
    await Promise.resolve();
    await Promise.resolve();
    comm.stopGossipTimer();
    // joinCluster iterates seeds; with 2 seeds we expect 2 sends per tick.
    // The first tick at 100ms fires once; we don't care about exact count,
    // just that the rejoin path actually fires transport.send.
    expect((ctx.transport.send as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('emits communication-error when gossip throws', async () => {
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockImplementation(() => { throw new Error('boom'); }),
        getAllMembers: jest.fn().mockReturnValue([]),
        updateNode: jest.fn(),
      } as any,
    });
    const comm = new ClusterCommunication({ gossipInterval: 100 });
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    comm.startGossipTimer();
    jest.advanceTimersByTime(150);
    await Promise.resolve();
    comm.stopGossipTimer();
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0].operation).toBe('periodic-gossip');
  });
});

// ---------------------------------------------------------------------------
// handleMessage (lines 170-214)
// ---------------------------------------------------------------------------

function makeTransportMessage(data: Record<string, unknown>, type = MessageType.JOIN): Message {
  return {
    id: 'msg-1', type,
    data,
    sender: { id: 'remote-sender', address: '10.0.0.9', port: 9000 },
    timestamp: Date.now(),
  };
}

describe('ClusterCommunication.handleMessage', () => {
  it('is a no-op when context is not set', () => {
    const comm = new ClusterCommunication();
    expect(() => comm.handleMessage(makeTransportMessage({ type: 'JOIN', nodeInfo: makeNodeInfo('r1'), isResponse: false }))).not.toThrow();
  });

  it('calls recordNodeActivity for messages without a signature', () => {
    const ctx = makeContext();
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    comm.handleMessage(makeTransportMessage({ type: 'JOIN', nodeInfo: makeNodeInfo('r1'), isResponse: false }));
    expect((ctx.failureDetector.recordNodeActivity as jest.Mock)).toHaveBeenCalledWith('remote-sender');
  });

  it('emits communication-error and returns when verifyClusterPayload returns false', () => {
    const ctx = makeContext({
      keyManager: {
        verifyClusterPayload: jest.fn().mockReturnValue(false),
        verifyPinnedCertificate: jest.fn().mockReturnValue(true),
        signClusterPayload: (m: any) => m,
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));

    comm.handleMessage(makeTransportMessage({
      type: 'JOIN', nodeInfo: makeNodeInfo('r1'), isResponse: false,
      signature: 'sig', signedBy: 'key-1',
    }));

    expect(errors.length).toBe(1);
    expect(errors[0].operation).toBe('message-verification');
    expect(ctx.failureDetector.recordNodeActivity as jest.Mock).not.toHaveBeenCalled();
  });

  it('emits communication-error when certificate pinning fails', () => {
    const ctx = makeContext({
      keyManager: {
        verifyClusterPayload: jest.fn().mockReturnValue(true),
        verifyPinnedCertificate: jest.fn().mockReturnValue(false),
        signClusterPayload: (m: any) => m,
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));

    comm.handleMessage(makeTransportMessage({
      type: 'JOIN', nodeInfo: makeNodeInfo('r1'), isResponse: false,
      signature: 'sig', signedBy: 'cert-1',
    }));

    expect(errors.length).toBe(1);
    expect(errors[0].operation).toBe('certificate-verification');
  });

  it('skips certificate pinning when signedBy is not a string', () => {
    const ctx = makeContext({
      keyManager: {
        verifyClusterPayload: jest.fn().mockReturnValue(true),
        verifyPinnedCertificate: jest.fn().mockReturnValue(true),
        signClusterPayload: (m: any) => m,
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    // signedBy is numeric — not a string, so pinning check skipped
    comm.handleMessage(makeTransportMessage({
      type: 'JOIN', nodeInfo: makeNodeInfo('r1'), isResponse: false,
      signature: 'sig', signedBy: 42,
    }));
    expect(ctx.keyManager.verifyPinnedCertificate as jest.Mock).not.toHaveBeenCalled();
    expect(ctx.failureDetector.recordNodeActivity as jest.Mock).toHaveBeenCalled();
  });

  it('dispatches JOIN messages to handleJoinMessage', () => {
    const ctx = makeContext();
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const spy = jest.spyOn(comm, 'handleJoinMessage');

    comm.handleMessage(makeTransportMessage({ type: 'JOIN', nodeInfo: makeNodeInfo('r1'), isResponse: false }));
    expect(spy).toHaveBeenCalled();
  });

  it('dispatches GOSSIP messages to handleGossipMessage', () => {
    const ctx = makeContext();
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const spy = jest.spyOn(comm, 'handleGossipMessage');

    comm.handleMessage(makeTransportMessage({ type: 'GOSSIP' }, MessageType.GOSSIP));
    expect(spy).toHaveBeenCalled();
  });

  it('hits the default switch branch without throwing for unknown message types', () => {
    const ctx = makeContext();
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    expect(() => comm.handleMessage(makeTransportMessage({ type: 'UNKNOWN_MSG_TYPE' }))).not.toThrow();
  });

  it('emits communication-error when recordNodeActivity throws', () => {
    const ctx = makeContext({
      failureDetector: {
        recordNodeActivity: jest.fn().mockImplementation(() => { throw new Error('fd error'); }),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    comm.handleMessage(makeTransportMessage({ type: 'JOIN', nodeInfo: makeNodeInfo('r1'), isResponse: false }));
    expect(errors.length).toBe(1);
    expect(errors[0].operation).toBe('message-handling');
  });
});

// ---------------------------------------------------------------------------
// joinCluster — no context guard (line 65)
// ---------------------------------------------------------------------------

describe('ClusterCommunication.joinCluster — no context guard', () => {
  it('throws when context is not set', async () => {
    const comm = new ClusterCommunication();
    await expect(comm.joinCluster()).rejects.toThrow('requires context');
  });
});

// ---------------------------------------------------------------------------
// sendJoinResponse (lines 260, 278-308)
// ---------------------------------------------------------------------------

describe('ClusterCommunication.sendJoinResponse', () => {
  it('returns early when context is not set (line 260)', async () => {
    const comm = new ClusterCommunication();
    await expect((comm as any).sendJoinResponse('target')).resolves.toBeUndefined();
  });

  it('emits communication-error when target not found in membership', async () => {
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([]),
        getAllMembers: jest.fn().mockReturnValue([]),
        updateNode: jest.fn(),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    await (comm as any).sendJoinResponse('missing-target');
    expect(errors.length).toBe(1);
    expect(errors[0].operation).toBe('join-response');
  });

  it('emits communication-error when target has no address', async () => {
    const noAddr = makeEntry('target-node'); // metadata.address = undefined
    noAddr.metadata = {};
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([noAddr]),
        getAllMembers: jest.fn().mockReturnValue([noAddr]),
        updateNode: jest.fn(),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    await (comm as any).sendJoinResponse('target-node');
    expect(errors.length).toBe(1);
    expect(errors[0].operation).toBe('join-response');
  });

  it('sends a signed JOIN response to the target when found', async () => {
    const target = makeEntry('target-node', Date.now(), undefined, '10.0.0.3', 5000);
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([target]),
        getAllMembers: jest.fn().mockReturnValue([target]),
        updateNode: jest.fn(),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    await (comm as any).sendJoinResponse('target-node');
    expect(ctx.transport.send as jest.Mock).toHaveBeenCalledTimes(1);
    const [msg, nodeId] = (ctx.transport.send as jest.Mock).mock.calls[0];
    expect(msg.type).toBe(MessageType.JOIN);
    expect(msg.data.isResponse).toBe(true);
    expect(nodeId.address).toBe('10.0.0.3');
    expect(nodeId.port).toBe(5000);
  });

  it('emits communication-error when transport.send rejects in sendJoinResponse', async () => {
    const target = makeEntry('target-node', Date.now(), undefined, '10.0.0.3', 5000);
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([target]),
        getAllMembers: jest.fn().mockReturnValue([target]),
        updateNode: jest.fn(),
      } as any,
      transport: {
        send: jest.fn().mockRejectedValue(new Error('send fail')),
        getConnectedNodes: jest.fn().mockReturnValue([]),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    await (comm as any).sendJoinResponse('target-node');
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0].operation).toBe('join-response');
  });

  it('emits communication-error when getLocalNodeInfo throws in sendJoinResponse', async () => {
    const ctx = makeContext({
      getLocalNodeInfo: () => { throw new Error('info error'); },
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    await (comm as any).sendJoinResponse('any-target');
    expect(errors.length).toBe(1);
    expect(errors[0].operation).toBe('join-response');
  });
});

// ---------------------------------------------------------------------------
// sendPeriodicGossip (lines 352-410)
// ---------------------------------------------------------------------------

describe('ClusterCommunication — sendPeriodicGossip', () => {
  it('returns early when context is not set', async () => {
    const comm = new ClusterCommunication();
    // no context set — line 353 guard fires
    await expect((comm as any).sendPeriodicGossip([makeEntry('n2')])).resolves.toBeUndefined();
  });

  it('returns early when no targets besides self', async () => {
    const ctx = makeContext();
    ctx.recentUpdates.push(makeNodeInfo('local-node'));
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    // Only local node → targets.length = 0 after self-filter
    await (comm as any).sendPeriodicGossip([makeEntry('local-node')]);
    expect(ctx.transport.send as jest.Mock).not.toHaveBeenCalled();
  });

  it('returns early when recentUpdates is empty', async () => {
    const ctx = makeContext();
    // recentUpdates is empty (default)
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    await (comm as any).sendPeriodicGossip([makeEntry('local-node'), makeEntry('n2')]);
    expect(ctx.transport.send as jest.Mock).not.toHaveBeenCalled();
  });

  it('sends gossip to selected targets and clears recentUpdates', async () => {
    const n2 = makeEntry('n2', Date.now(), undefined, '10.0.0.2', 4002);
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([makeEntry('local-node'), n2]),
        getAllMembers: jest.fn().mockReturnValue([]),
        updateNode: jest.fn(),
      } as any,
    });
    ctx.recentUpdates.push(makeNodeInfo('local-node'));

    const comm = new ClusterCommunication({ gossipFanout: 3 });
    comm.setContext(ctx);
    await (comm as any).sendPeriodicGossip([makeEntry('local-node'), n2]);

    expect(ctx.transport.send as jest.Mock).toHaveBeenCalledTimes(1);
    expect(ctx.recentUpdates).toHaveLength(0); // cleared after gossip
  });

  it('emits communication-error when transport.send rejects during gossip', async () => {
    const n2 = makeEntry('n2', Date.now(), undefined, '10.0.0.2', 4002);
    const ctx = makeContext({
      transport: {
        send: jest.fn().mockRejectedValue(new Error('gossip send fail')),
        getConnectedNodes: jest.fn().mockReturnValue([]),
      } as any,
    });
    ctx.recentUpdates.push(makeNodeInfo('local-node'));

    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    await (comm as any).sendPeriodicGossip([makeEntry('local-node'), n2]);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0].operation).toBe('periodic-gossip');
  });
});

// ---------------------------------------------------------------------------
// selectGossipTargets switch cases (lines 429-435)
// ---------------------------------------------------------------------------

describe('ClusterCommunication.selectGossipTargets — strategy dispatch', () => {
  const nodes = [
    makeEntry('n1', 100),
    makeEntry('n2', 200),
    makeEntry('n3', 300),
  ];

  it('routes to selectPreferentialTargets when strategy=preferential', () => {
    const comm = new ClusterCommunication();
    comm.updateGossipStrategy({ strategy: 'preferential', maxTargets: 3, minTargets: 1 });
    const spy = jest.spyOn(comm as any, 'selectPreferentialTargets');
    (comm as any).selectGossipTargets(nodes, 2);
    expect(spy).toHaveBeenCalled();
  });

  it('routes to selectZoneAwareTargets when strategy=zone-aware', () => {
    const ctx = makeContext();
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    comm.updateGossipStrategy({ strategy: 'zone-aware', maxTargets: 3, minTargets: 1 });
    const spy = jest.spyOn(comm as any, 'selectZoneAwareTargets');
    (comm as any).selectGossipTargets(nodes, 2);
    expect(spy).toHaveBeenCalled();
  });

  it('routes to selectLoadBalancedTargets when strategy=load-balanced', () => {
    const ctx = makeContext();
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    comm.updateGossipStrategy({ strategy: 'load-balanced', maxTargets: 3, minTargets: 1 });
    const spy = jest.spyOn(comm as any, 'selectLoadBalancedTargets');
    (comm as any).selectGossipTargets(nodes, 2);
    expect(spy).toHaveBeenCalled();
  });

  it('routes to selectRandomTargets for unknown strategy (default branch)', () => {
    const comm = new ClusterCommunication();
    comm.updateGossipStrategy({ strategy: 'nonexistent' as any, maxTargets: 3, minTargets: 1 });
    const spy = jest.spyOn(comm as any, 'selectRandomTargets');
    (comm as any).selectGossipTargets(nodes, 2);
    expect(spy).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// selectZoneAwareTargets — no local zone fallback (line 469) + cross-zone (line 488)
// ---------------------------------------------------------------------------

describe('ClusterCommunication.selectZoneAwareTargets', () => {
  it('falls back to random when local node has no zone (line 469)', () => {
    const ctx = makeContext({
      getLocalNodeInfo: () => makeNodeInfo('local-node'), // no zone
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const spy = jest.spyOn(comm as any, 'selectRandomTargets');
    const nodes = [makeEntry('n1', 100, 'us-east-1a'), makeEntry('n2', 100, 'us-west-2a')];
    (comm as any).selectZoneAwareTargets(nodes, 2);
    expect(spy).toHaveBeenCalled();
  });

  it('fills remaining slots with cross-zone nodes after same-zone is exhausted (line 488)', () => {
    const ctx = makeContext({
      getLocalNodeInfo: () => ({ ...makeNodeInfo('local-node'), metadata: { zone: 'us-east-1a' } }),
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const nodes = [
      makeEntry('same-1', 100, 'us-east-1a'),
      makeEntry('cross-1', 100, 'us-west-2a'),
      makeEntry('cross-2', 100, 'eu-central-1a'),
    ];
    // count=3, same-zone has 1 node, need 2 more from cross-zone
    const result: MembershipEntry[] = (comm as any).selectZoneAwareTargets(nodes, 3);
    expect(result).toHaveLength(3);
    const ids = result.map((n: MembershipEntry) => n.id);
    expect(ids).toContain('same-1');
    expect(ids).toContain('cross-1');
    expect(ids).toContain('cross-2');
  });
});

// ---------------------------------------------------------------------------
// selectLoadBalancedTargets (lines 500-518)
// ---------------------------------------------------------------------------

describe('ClusterCommunication.selectLoadBalancedTargets', () => {
  it('falls back to random when context is not set', () => {
    const comm = new ClusterCommunication();
    const spy = jest.spyOn(comm as any, 'selectRandomTargets');
    const nodes = [makeEntry('n1'), makeEntry('n2')];
    (comm as any).selectLoadBalancedTargets(nodes, 2);
    expect(spy).toHaveBeenCalled();
  });

  it('sorts nodes by ascending connection count', () => {
    const ctx = makeContext({
      transport: {
        send: jest.fn().mockResolvedValue(undefined),
        getConnectedNodes: jest.fn().mockReturnValue([
          { id: 'n1' }, { id: 'n1' }, { id: 'n1' }, // n1 has 3 connections
          { id: 'n2' },                               // n2 has 1 connection
        ]),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const nodes = [makeEntry('n1'), makeEntry('n2'), makeEntry('n3')];
    // n3 not in connectedNodes → 0 connections (lowest)
    const result: MembershipEntry[] = (comm as any).selectLoadBalancedTargets(nodes, 2);
    expect(result).toHaveLength(2);
    // n3 (0 connections) and n2 (1 connection) should be picked over n1 (3 connections)
    const ids = result.map((n: MembershipEntry) => n.id);
    expect(ids).toContain('n3');
    expect(ids).toContain('n2');
    expect(ids).not.toContain('n1');
  });
});

// ---------------------------------------------------------------------------
// runAntiEntropyCycle (lines 524-538)
// ---------------------------------------------------------------------------

describe('ClusterCommunication.runAntiEntropyCycle', () => {
  it('returns early when antiEntropy is disabled', () => {
    const ctx = makeContext();
    const comm = new ClusterCommunication({ antiEntropy: { enabled: false, interval: 30000, forceFullSync: false } });
    comm.setContext(ctx);
    comm.runAntiEntropyCycle();
    expect(ctx.membership.getAliveMembers as jest.Mock).not.toHaveBeenCalled();
  });

  it('returns early when no context is set', () => {
    const comm = new ClusterCommunication();
    expect(() => comm.runAntiEntropyCycle()).not.toThrow();
  });

  it('calls requestFullMembershipSync for alive remote members', async () => {
    const n2 = makeEntry('n2', Date.now(), undefined, '10.0.0.2', 4002);
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([makeEntry('local-node'), n2]),
        getAllMembers: jest.fn().mockReturnValue([makeEntry('local-node'), n2]),
        updateNode: jest.fn(),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    comm.runAntiEntropyCycle();
    await Promise.resolve(); // flush async requestFullMembershipSync
    expect(ctx.transport.send as jest.Mock).toHaveBeenCalled();
  });

  it('skips self in anti-entropy targets', () => {
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([makeEntry('local-node')]),
        getAllMembers: jest.fn().mockReturnValue([makeEntry('local-node')]),
        updateNode: jest.fn(),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    comm.runAntiEntropyCycle();
    expect(ctx.transport.send as jest.Mock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// requestFullMembershipSync (lines 543-574)
// ---------------------------------------------------------------------------

describe('ClusterCommunication — requestFullMembershipSync', () => {
  it('returns early when context is not set', async () => {
    const comm = new ClusterCommunication();
    await expect((comm as any).requestFullMembershipSync('n1')).resolves.toBeUndefined();
  });

  it('sends a full-sync GOSSIP message to the target', async () => {
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([]),
        getAllMembers: jest.fn().mockReturnValue([makeEntry('local-node'), makeEntry('n2')]),
        updateNode: jest.fn(),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    await (comm as any).requestFullMembershipSync('n2');
    expect(ctx.transport.send as jest.Mock).toHaveBeenCalledTimes(1);
    const [msg] = (ctx.transport.send as jest.Mock).mock.calls[0];
    expect(msg.type).toBe(MessageType.GOSSIP);
    expect(msg.data.isFullSync).toBe(true);
    expect(msg.data.membershipDiff).toHaveLength(2);
  });

  it('emits communication-error when transport.send rejects', async () => {
    const ctx = makeContext({
      membership: {
        getAliveMembers: jest.fn().mockReturnValue([]),
        getAllMembers: jest.fn().mockReturnValue([makeEntry('n2')]),
        updateNode: jest.fn(),
      } as any,
      transport: {
        send: jest.fn().mockRejectedValue(new Error('anti-entropy fail')),
        getConnectedNodes: jest.fn().mockReturnValue([]),
      } as any,
    });
    const comm = new ClusterCommunication();
    comm.setContext(ctx);
    const errors: any[] = [];
    comm.on('communication-error', (e) => errors.push(e));
    await (comm as any).requestFullMembershipSync('n2');
    expect(errors.length).toBe(1);
    expect(errors[0].operation).toBe('anti-entropy');
  });
});
