/**
 * Coverage-gap tests for PubSubManager (src/gateway/pubsub/PubSubManager.ts).
 * Existing tests in RedisPubSubManager and SignedPubSubManager give no direct
 * coverage of this class. This file covers every uncovered line:
 *
 *   - emitRenamed (33-34): dual-emit via member-left cluster event
 *   - messageListener body (70-75): incoming CUSTOM/pubsub/publish message
 *   - cluster member-left callback (82): wired in constructor
 *   - cleanupDeduplicationCache via interval (87): fake timer, 30 s advance
 *   - unsubscribe (128-142): not-found → false; found → true; topic map removed
 *   - publish with enableCrossNodeDelivery=false (162): skips cluster delivery
 *   - getSubscriptionCount with topic arg (180-183)
 *   - deliverToCluster (228-261): alive remote members receive the message
 *   - handleRemotePublish (264-278): dedup return + normal delivery
 *   - cleanupDeduplicationCache (280-287): entries older than TTL evicted
 */

import { PubSubManager } from '../../../../src/gateway/pubsub/PubSubManager';
import { Message, MessageType, NodeId } from '../../../../src/types';
import type { MembershipEntry } from '../../../../src/cluster/types';

// ---------------------------------------------------------------------------
// Helpers — mock Transport and ClusterManager
// ---------------------------------------------------------------------------

type MockTransport = {
  onMessage: jest.Mock;
  removeMessageListener: jest.Mock;
  send: jest.Mock;
  getLocalNodeInfo: jest.Mock;
  _deliver: (msg: Message) => void;
};

function makeMockTransport(localId = 'local-node'): MockTransport {
  const listeners: ((msg: Message) => void)[] = [];
  return {
    onMessage: jest.fn((cb: (msg: Message) => void) => { listeners.push(cb); }),
    removeMessageListener: jest.fn((cb: (msg: Message) => void) => {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    }),
    send: jest.fn().mockResolvedValue(undefined),
    getLocalNodeInfo: jest.fn().mockReturnValue({ id: localId, address: '127.0.0.1', port: 9000 } as NodeId),
    _deliver(msg: Message) { listeners.forEach((cb) => cb(msg)); },
  };
}

type MockCluster = {
  getMembership: jest.Mock;
  on: jest.Mock;
  _emit: (event: string, ...args: unknown[]) => void;
};

function makeMockCluster(members: Map<string, MembershipEntry> = new Map()): MockCluster {
  const map = new Map<string, Function[]>();
  return {
    getMembership: jest.fn().mockReturnValue(members),
    on: jest.fn((event: string, cb: Function) => {
      if (!map.has(event)) map.set(event, []);
      map.get(event)!.push(cb);
    }),
    _emit(event: string, ...args: unknown[]) {
      map.get(event)?.forEach((cb) => cb(...args));
    },
  };
}

function makeAliveEntry(id: string, address = '10.0.0.1', port = 4000): MembershipEntry {
  return {
    id,
    status: 'ALIVE',
    lastSeen: Date.now(),
    version: 1,
    lastUpdated: Date.now(),
    metadata: { address, port },
  };
}

function makePubSubMessage(topic: string, payload: unknown, messageId: string): Message {
  return {
    id: `msg-${Date.now()}`,
    type: MessageType.CUSTOM,
    data: {
      subsystem: 'pubsub',
      action: 'publish',
      topic,
      payload,
      metadata: { messageId, publisherNodeId: 'remote-node', timestamp: Date.now(), topic },
    },
    sender: { id: 'remote-node', address: '10.0.0.2', port: 4001 },
    timestamp: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// unsubscribe (lines 128-142)
// ---------------------------------------------------------------------------

describe('PubSubManager.unsubscribe', () => {
  let transport: MockTransport;
  let cluster: MockCluster;
  let mgr: PubSubManager;

  beforeEach(() => {
    transport = makeMockTransport();
    cluster = makeMockCluster();
    mgr = new PubSubManager('local-node', transport as any, cluster as any);
  });

  afterEach(() => mgr.destroy());

  it('returns false for an unknown subscription id', () => {
    expect(mgr.unsubscribe('no-such-sub')).toBe(false);
  });

  it('returns true and removes the subscription', () => {
    const id = mgr.subscribe('t1', jest.fn());
    expect(mgr.unsubscribe(id)).toBe(true);
    expect(mgr.getSubscriptionCount('t1')).toBe(0);
  });

  it('removes the topic map when the last subscription is gone', () => {
    const id = mgr.subscribe('t1', jest.fn());
    mgr.unsubscribe(id);
    expect(mgr.getTopics()).not.toContain('t1');
  });

  it('only removes the matching subscription, not others on the same topic', () => {
    const id1 = mgr.subscribe('t1', jest.fn());
    mgr.subscribe('t1', jest.fn());
    mgr.unsubscribe(id1);
    expect(mgr.getSubscriptionCount('t1')).toBe(1);
  });

  it('emits subscription-removed with the id and topic', () => {
    const removed: Array<{ id: string; topic: string }> = [];
    mgr.on('subscription-removed', (ev) => removed.push(ev));
    const id = mgr.subscribe('t1', jest.fn());
    mgr.unsubscribe(id);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toEqual({ id, topic: 't1' });
  });
});

// ---------------------------------------------------------------------------
// getSubscriptionCount with topic arg (lines 180-183)
// ---------------------------------------------------------------------------

describe('PubSubManager.getSubscriptionCount with topic', () => {
  let mgr: PubSubManager;

  beforeEach(() => {
    mgr = new PubSubManager('n1', makeMockTransport() as any, makeMockCluster() as any);
  });
  afterEach(() => mgr.destroy());

  it('returns 0 for an unknown topic', () => {
    expect(mgr.getSubscriptionCount('ghost')).toBe(0);
  });

  it('returns the count for a known topic', () => {
    mgr.subscribe('t1', jest.fn());
    mgr.subscribe('t1', jest.fn());
    expect(mgr.getSubscriptionCount('t1')).toBe(2);
  });

  it('returns total subscriptions when no topic is passed', () => {
    mgr.subscribe('a', jest.fn());
    mgr.subscribe('b', jest.fn());
    expect(mgr.getSubscriptionCount()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// publish with enableCrossNodeDelivery=false (line 162 branch skip)
// ---------------------------------------------------------------------------

describe('PubSubManager.publish — enableCrossNodeDelivery=false', () => {
  it('does not call transport.send when cross-node delivery is disabled', async () => {
    const transport = makeMockTransport();
    const cluster = makeMockCluster(new Map([['remote', makeAliveEntry('remote')]]));
    const mgr = new PubSubManager(
      'local-node', transport as any, cluster as any,
      { enableCrossNodeDelivery: false },
    );
    const received: unknown[] = [];
    mgr.subscribe('t', (_topic, payload) => received.push(payload));
    await mgr.publish('t', 'hello');
    mgr.destroy();

    expect(transport.send).not.toHaveBeenCalled();
    expect(received).toEqual(['hello']);
  });
});

// ---------------------------------------------------------------------------
// deliverToCluster (lines 228-261)
// ---------------------------------------------------------------------------

describe('PubSubManager — deliverToCluster', () => {
  it('sends to all alive remote members', async () => {
    const transport = makeMockTransport('local');
    const members = new Map<string, MembershipEntry>([
      ['local', makeAliveEntry('local')],          // self — skipped
      ['n2', makeAliveEntry('n2', '10.0.0.2', 4002)],
      ['n3', { ...makeAliveEntry('n3', '10.0.0.3', 4003), status: 'DEAD' } as MembershipEntry], // non-alive — skipped
      ['n4', makeAliveEntry('n4', '10.0.0.4', 4004)],
    ]);
    const cluster = makeMockCluster(members);
    const mgr = new PubSubManager('local', transport as any, cluster as any);
    await mgr.publish('t', 'data');
    mgr.destroy();

    // Only n2 and n4 are alive non-self members
    expect(transport.send).toHaveBeenCalledTimes(2);
    const targets = transport.send.mock.calls.map((c: any[]) => c[1].id);
    expect(targets).toContain('n2');
    expect(targets).toContain('n4');
    expect(targets).not.toContain('local');
    expect(targets).not.toContain('n3');
  });

  it('increments crossNodeMessages in stats per remote member sent', async () => {
    const transport = makeMockTransport('local');
    const members = new Map<string, MembershipEntry>([
      ['n2', makeAliveEntry('n2')],
      ['n3', makeAliveEntry('n3')],
    ]);
    const cluster = makeMockCluster(members);
    const mgr = new PubSubManager('local', transport as any, cluster as any);
    await mgr.publish('t', 42);
    const stats = mgr.getStats();
    mgr.destroy();

    expect(stats.crossNodeMessages).toBe(2);
  });

  it('uses fallback id/address/port when entry fields are missing', async () => {
    const transport = makeMockTransport('local');
    // Member entry with no id field and no metadata (triggers || fallback branches)
    const noMetaMember: MembershipEntry = {
      id: '',           // falsy → fallback to map key 'bare'
      status: 'ALIVE',
      lastSeen: Date.now(),
      version: 1,
      lastUpdated: Date.now(),
      // metadata intentionally absent
    };
    const members = new Map<string, MembershipEntry>([['bare', noMetaMember]]);
    const cluster = makeMockCluster(members);
    const mgr = new PubSubManager('local', transport as any, cluster as any);
    await mgr.publish('t', 'x');
    mgr.destroy();

    expect(transport.send).toHaveBeenCalledTimes(1);
    const [, target] = transport.send.mock.calls[0] as [unknown, NodeId];
    expect(target.id).toBe('bare');      // fallback to map key
    expect(target.address).toBe('');     // fallback empty string
    expect(target.port).toBe(0);         // fallback 0
  });
});

// ---------------------------------------------------------------------------
// handleRemotePublish (lines 264-278) — via messageListener
// ---------------------------------------------------------------------------

describe('PubSubManager — handleRemotePublish', () => {
  let transport: MockTransport;
  let mgr: PubSubManager;

  beforeEach(() => {
    transport = makeMockTransport();
    mgr = new PubSubManager('local', transport as any, makeMockCluster() as any);
  });
  afterEach(() => mgr.destroy());

  it('delivers a remote publish message to local subscribers', () => {
    const received: unknown[] = [];
    mgr.subscribe('remote-topic', (_t, payload) => received.push(payload));

    const msg = makePubSubMessage('remote-topic', { x: 1 }, 'mid-1');
    transport._deliver(msg);

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ x: 1 });
  });

  it('ignores a duplicate message id (dedup path)', () => {
    const received: unknown[] = [];
    mgr.subscribe('t', (_t, payload) => received.push(payload));

    const msg = makePubSubMessage('t', 'payload', 'dup-id');
    transport._deliver(msg);
    transport._deliver(msg); // duplicate

    expect(received).toHaveLength(1);
  });

  it('ignores messages that are not pubsub/publish CUSTOM messages', () => {
    const received: unknown[] = [];
    mgr.subscribe('t', (_t, payload) => received.push(payload));

    // Wrong subsystem
    transport._deliver({
      id: 'x', type: MessageType.CUSTOM,
      data: { subsystem: 'other', action: 'publish', topic: 't', payload: 'nope', metadata: { messageId: 'm1', publisherNodeId: 'r', timestamp: 0, topic: 't' } },
      sender: { id: 'r', address: '', port: 0 },
      timestamp: 0,
    });
    expect(received).toHaveLength(0);

    // Wrong action
    transport._deliver({
      id: 'y', type: MessageType.CUSTOM,
      data: { subsystem: 'pubsub', action: 'other', topic: 't', payload: 'nope', metadata: { messageId: 'm2', publisherNodeId: 'r', timestamp: 0, topic: 't' } },
      sender: { id: 'r', address: '', port: 0 },
      timestamp: 0,
    });
    expect(received).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// cluster member-left → emitRenamed (lines 82, 33-34)
// ---------------------------------------------------------------------------

describe('PubSubManager — cluster member-left event forwarding', () => {
  it('emits both "member:left" (new) and "member-left" (legacy) when cluster fires member-left', () => {
    const transport = makeMockTransport();
    const cluster = makeMockCluster();
    const mgr = new PubSubManager('local', transport as any, cluster as any);

    const newEvents: string[] = [];
    const legacyEvents: string[] = [];
    mgr.on('member:left', (id) => newEvents.push(id));
    mgr.on('member-left', (id) => legacyEvents.push(id));

    cluster._emit('member-left', 'departed-node');
    mgr.destroy();

    expect(newEvents).toEqual(['departed-node']);
    expect(legacyEvents).toEqual(['departed-node']);
  });
});

// ---------------------------------------------------------------------------
// cleanupDeduplicationCache via interval (line 87 + lines 280-287)
// ---------------------------------------------------------------------------

describe('PubSubManager — cleanupDeduplicationCache', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('removes entries older than messageDeduplicationTTL on the 30 s interval', () => {
    const transport = makeMockTransport();
    const mgr = new PubSubManager(
      'local', transport as any, makeMockCluster() as any,
      { messageDeduplicationTTL: 60_000 },
    );

    // Inject an old entry directly into the private map
    const cache: Map<string, number> = (mgr as any).recentMessageIds;
    cache.set('old-msg', Date.now() - 61_000);
    cache.set('new-msg', Date.now());

    jest.advanceTimersByTime(30_000);

    expect(cache.has('old-msg')).toBe(false);
    expect(cache.has('new-msg')).toBe(true);

    mgr.destroy();
  });

  it('direct call to cleanupDeduplicationCache removes stale entries', () => {
    const mgr = new PubSubManager(
      'local', makeMockTransport() as any, makeMockCluster() as any,
      { messageDeduplicationTTL: 1_000 },
    );
    const cache: Map<string, number> = (mgr as any).recentMessageIds;
    cache.set('stale', Date.now() - 2_000);
    cache.set('fresh', Date.now());

    (mgr as any).cleanupDeduplicationCache();

    expect(cache.has('stale')).toBe(false);
    expect(cache.has('fresh')).toBe(true);
    mgr.destroy();
  });
});
