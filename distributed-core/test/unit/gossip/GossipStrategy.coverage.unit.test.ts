/**
 * Coverage-gap tests for GossipStrategy (src/gossip/GossipStrategy.ts).
 * The existing stratified test file covers selectGossipTargets multi-AZ paths.
 * This file covers the remaining uncovered lines:
 *
 *   - recordReceive() (line 60)
 *   - isStarted() / start() idempotence / stop() idempotence (lines 63-75)
 *   - sendGossip() — single NodeInfo vs array, success + error metrics (lines 80-111)
 *   - sendPeriodicGossip() — with/without recentUpdates, empty targets (lines 225-237)
 *   - selectRandomMemberInfo() error path (lines 244-246)
 *   - selectStratifiedTargets extra fill loop (lines 203-210)
 */

import { GossipStrategy } from '../../../src/gossip/GossipStrategy';
import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import type { MembershipEntry, NodeInfo } from '../../../src/cluster/types';
import type { ZoneTopology } from '../../../src/cluster/topology/ZoneTopology';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTransport(id = 'local') {
  return new InMemoryAdapter({ id, address: '127.0.0.1', port: 9000 });
}

function makeMember(
  id: string,
  status: 'ALIVE' | 'SUSPECT' | 'DEAD' = 'ALIVE',
  address = '127.0.0.1',
  port = 9000,
): MembershipEntry {
  return { id, status, lastSeen: Date.now(), version: 1, metadata: { address, port }, lastUpdated: Date.now() };
}

function makeNodeInfo(id: string): NodeInfo {
  return { id, status: 'ALIVE', lastSeen: Date.now(), version: 1, metadata: { address: '127.0.0.1', port: 9000 } };
}

function buildTopology(zoneOf: Record<string, string>, localZone = 'az-a'): ZoneTopology {
  return {
    isMultiAz: () => true,
    getLocalZone: () => localZone,
    getZoneFor: (id: string) => zoneOf[id] ?? null,
    getAllZones: () => Array.from(new Set(Object.values(zoneOf))),
    getMinZonesForQuorum: () => 2,
  } as unknown as ZoneTopology;
}

// ---------------------------------------------------------------------------
// recordReceive
// ---------------------------------------------------------------------------

describe('GossipStrategy — recordReceive()', () => {
  it('increments gossip_messages_received_total when metrics are wired', () => {
    const registry = new MetricsRegistry('node-1');
    const strategy = new GossipStrategy('local', makeTransport(), 1000, false, { metrics: registry });

    strategy.recordReceive();
    strategy.recordReceive();

    const snapshot = registry.getSnapshot();
    const counter = snapshot.metrics.find((m: any) => m.name.includes('gossip_messages_received_total'));
    expect(counter).toBeDefined();
    expect(counter!.value).toBe(2);
  });

  it('does not throw when no metrics registry is provided', () => {
    const strategy = new GossipStrategy('local', makeTransport());
    expect(() => strategy.recordReceive()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// isStarted / start / stop — lifecycle
// ---------------------------------------------------------------------------

describe('GossipStrategy — lifecycle', () => {
  it('isStarted() returns false before start()', async () => {
    const strategy = new GossipStrategy('local', makeTransport());
    expect(strategy.isStarted()).toBe(false);
  });

  it('isStarted() returns true after start()', async () => {
    const strategy = new GossipStrategy('local', makeTransport());
    await strategy.start();
    expect(strategy.isStarted()).toBe(true);
    await strategy.stop();
  });

  it('start() is idempotent', async () => {
    const strategy = new GossipStrategy('local', makeTransport());
    await strategy.start();
    await strategy.start(); // second call should be a no-op
    expect(strategy.isStarted()).toBe(true);
    await strategy.stop();
  });

  it('stop() sets isStarted to false', async () => {
    const strategy = new GossipStrategy('local', makeTransport());
    await strategy.start();
    await strategy.stop();
    expect(strategy.isStarted()).toBe(false);
  });

  it('stop() is idempotent (no-op when not started)', async () => {
    const strategy = new GossipStrategy('local', makeTransport());
    await expect(strategy.stop()).resolves.not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// sendGossip — single NodeInfo vs array, metrics
// ---------------------------------------------------------------------------

describe('GossipStrategy — sendGossip()', () => {
  it('sends a gossip message with single NodeInfo data', async () => {
    const transport = makeTransport('sender');
    const strategy = new GossipStrategy('sender', transport);
    const target = makeMember('peer');
    const nodeInfo = makeNodeInfo('sender');

    // Should resolve without throwing
    await expect(strategy.sendGossip([target], nodeInfo)).resolves.toBeUndefined();
  });

  it('sends a gossip message with an array of NodeInfo', async () => {
    const transport = makeTransport('sender');
    const strategy = new GossipStrategy('sender', transport);
    const target = makeMember('peer');
    const nodeInfos = [makeNodeInfo('a'), makeNodeInfo('b')];

    await expect(strategy.sendGossip([target], nodeInfos)).resolves.toBeUndefined();
  });

  it('increments sent counter on successful send', async () => {
    const registry = new MetricsRegistry('node-1');
    const transport = makeTransport('sender');
    jest.spyOn(transport, 'send').mockResolvedValue(undefined);
    const strategy = new GossipStrategy('sender', transport, 1000, false, { metrics: registry });

    await strategy.sendGossip([makeMember('peer')], makeNodeInfo('sender'));

    const snapshot = registry.getSnapshot();
    const counter = snapshot.metrics.find((m: any) => m.name.includes('gossip_messages_sent_total'));
    expect(counter).toBeDefined();
    expect(counter!.value).toBe(1);
  });

  it('increments dropped counter when send fails', async () => {
    const registry = new MetricsRegistry('node-1');
    const transport = makeTransport('sender');
    jest.spyOn(transport, 'send').mockRejectedValue(new Error('network down'));
    const strategy = new GossipStrategy('sender', transport, 1000, false, { metrics: registry });

    // sendGossip swallows errors; should not throw
    await expect(strategy.sendGossip([makeMember('peer')], makeNodeInfo('sender'))).resolves.toBeUndefined();

    const snapshot = registry.getSnapshot();
    const dropped = snapshot.metrics.find((m: any) => m.name.includes('gossip_messages_dropped_total'));
    expect(dropped).toBeDefined();
    expect(dropped!.value).toBe(1);
  });

  it('handles an empty targets array (no sends)', async () => {
    const transport = makeTransport('sender');
    const spy = jest.spyOn(transport, 'send');
    const strategy = new GossipStrategy('sender', transport);
    await strategy.sendGossip([], makeNodeInfo('sender'));
    expect(spy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// sendPeriodicGossip
// ---------------------------------------------------------------------------

describe('GossipStrategy — sendPeriodicGossip()', () => {
  it('returns early when no alive peers are available', async () => {
    const transport = makeTransport('local');
    const spy = jest.spyOn(transport, 'send');
    const strategy = new GossipStrategy('local', transport);

    // Only the local node in membership → selectGossipTargets returns []
    await strategy.sendPeriodicGossip([makeMember('local')], []);
    expect(spy).not.toHaveBeenCalled();
  });

  it('uses recentUpdates when provided', async () => {
    const transport = makeTransport('local');
    const strategy = new GossipStrategy('local', transport);

    const membership = [makeMember('local'), makeMember('peer-a')];
    const recentUpdates = [makeNodeInfo('local')];

    // Should not throw; recentUpdates path used
    await expect(strategy.sendPeriodicGossip(membership, recentUpdates)).resolves.toBeUndefined();
  });

  it('falls back to selectRandomMemberInfo when recentUpdates is empty', async () => {
    const transport = makeTransport('local');
    const strategy = new GossipStrategy('local', transport);

    const membership = [makeMember('local'), makeMember('peer-a')];

    // recentUpdates empty → selectRandomMemberInfo path
    await expect(strategy.sendPeriodicGossip(membership, [])).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// selectRandomMemberInfo error path (private — direct call via `as any`)
// ---------------------------------------------------------------------------

describe('GossipStrategy — selectRandomMemberInfo() error path', () => {
  it('throws when no alive members exist', () => {
    const strategy = new GossipStrategy('local', makeTransport());
    expect(() =>
      (strategy as any).selectRandomMemberInfo([makeMember('dead', 'DEAD')]),
    ).toThrow('No alive members to gossip about');
  });
});

// ---------------------------------------------------------------------------
// selectStratifiedTargets — extra fill loop (lines 203-210)
// Triggered when intra-zone is empty and result.length < count after
// initial cross-zone picks.
// ---------------------------------------------------------------------------

describe('GossipStrategy — selectStratifiedTargets extra fill loop', () => {
  it('fills remaining slots with additional cross-zone peers when intra-zone is empty', () => {
    // Local zone = az-a with NO peers. Two remote zones: az-b and az-c each
    // have one peer. crossZoneFanout=1 picks only az-b first. Since intra
    // zone is empty and count=2, the extra fill loop should pick az-c.
    const topology = buildTopology({ 'peer-b': 'az-b', 'peer-c': 'az-c' }, 'az-a');
    const strategy = new GossipStrategy('local', makeTransport(), 1000, false, {
      zoneTopology: topology,
      crossZoneFanout: 1,
    });

    const members = [
      makeMember('local'), // self — excluded
      makeMember('peer-b'),
      makeMember('peer-c'),
    ];

    const targets = strategy.selectGossipTargets(members, 2);

    expect(targets).toHaveLength(2);
    const ids = targets.map((t) => t.id);
    expect(ids).toContain('peer-b');
    expect(ids).toContain('peer-c');
  });

  it('does not exceed count even when extra cross-zone peers are available', () => {
    const topology = buildTopology(
      { 'b1': 'az-b', 'b2': 'az-b', 'c1': 'az-c', 'c2': 'az-c' },
      'az-a',
    );
    const strategy = new GossipStrategy('local', makeTransport(), 1000, false, {
      zoneTopology: topology,
      crossZoneFanout: 1,
    });

    const members = [
      makeMember('local'),
      makeMember('b1'), makeMember('b2'),
      makeMember('c1'), makeMember('c2'),
    ];

    // count=2: cross-zone fills 1 (b1 or c1), intra-zone empty, extra fill adds 1 more
    const targets = strategy.selectGossipTargets(members, 2);
    expect(targets).toHaveLength(2);
  });
});
