/**
 * QuorumProtocol zone-aware integration tests (library-expansion-2 — U8).
 *
 * Verifies that:
 *   - LOCAL_QUORUM dispatches only to in-zone replicas
 *   - EACH_QUORUM enforces per-zone quotas (not just total acks)
 *   - LOCAL_QUORUM / EACH_QUORUM throw UnsupportedConsistencyError when
 *     the protocol was constructed without a zoneTopology + localZone
 *   - supportedLevels advertises the zone-aware variants iff the
 *     constructor received a zoneTopology + localZone
 */

import { QuorumProtocol } from '../../../../src/cluster/quorum/QuorumProtocol';
import {
  QuorumNotReachedError,
  type ReplicaOp,
  type ResponseAggregator,
} from '../../../../src/cluster/quorum/types';
import { UnsupportedConsistencyError } from '../../../../src/cluster/consistency';
import { ZoneTopology } from '../../../../src/cluster/topology/ZoneTopology';
import type { TopologyConfig } from '../../../../src/config/BootstrapConfig';
import type { ClusterManager } from '../../../../src/cluster/ClusterManager';
import type { MembershipEntry, NodeStatus } from '../../../../src/cluster/types';
import type { Partition } from '../../../../src/cluster/partition';
import type { HintedHandoffQueue } from '../../../../src/messaging/handoff/HintedHandoffQueue';
import { EventEmitter } from 'events';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FakeMembership {
  members: Map<string, MembershipEntry>;
  getMember(id: string): MembershipEntry | undefined;
  getAllMembers(): MembershipEntry[];
}

class FakeCluster extends EventEmitter {
  membership: FakeMembership;

  constructor() {
    super();
    const members = new Map<string, MembershipEntry>();
    this.membership = {
      members,
      getMember: (id: string) => members.get(id),
      getAllMembers: () => Array.from(members.values()),
    };
  }

  setMember(
    id: string,
    zone: string | undefined,
    status: NodeStatus = 'ALIVE',
  ): void {
    const entry: MembershipEntry = {
      id,
      status,
      lastSeen: Date.now(),
      version: 1,
      lastUpdated: Date.now(),
      ...(zone !== undefined ? { zone } : {}),
      metadata: zone !== undefined ? { zone } : undefined,
    };
    this.membership.members.set(id, entry);
  }
}

function makeTopology(
  cluster: FakeCluster,
  localId: string,
  config: TopologyConfig,
): ZoneTopology {
  return new ZoneTopology(localId, config, cluster as unknown as ClusterManager);
}

type MockHandoff = {
  enqueue: jest.Mock<Promise<string>, [string, Buffer | string]>;
};

function makeHandoff(): MockHandoff {
  return {
    enqueue: jest.fn<Promise<string>, [string, Buffer | string]>(
      async (_target, _payload) => 'hint-id',
    ),
  };
}

const collectAggregator: ResponseAggregator<string> = {
  aggregate(responses: readonly string[]): string {
    return responses.slice().sort().join(',');
  },
};

interface DeferredCall {
  resolve(v: string): void;
  reject(err: Error): void;
  signal: AbortSignal;
  replica: string;
}

function deferredReplicaOp(): {
  op: ReplicaOp<{ payload: string }, string>;
  calls: Map<string, DeferredCall>;
} {
  const calls = new Map<string, DeferredCall>();
  const op: ReplicaOp<{ payload: string }, string> = (
    replica,
    _req,
    signal,
  ) =>
    new Promise<string>((resolve, reject) => {
      calls.set(replica, { resolve, reject, signal, replica });
    });
  return { op, calls };
}

function partition(owner: string, replicas: string[]): Partition<unknown> {
  return {
    id: 'p1',
    keyRange: { lo: null, hi: null },
    owner,
    replicas,
    replicationPolicy: { kind: 'quorum', rf: 1 + replicas.length, r: 1, w: 1 },
    version: 1,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('QuorumProtocol — supportedLevels advertisement', () => {
  test('without zoneTopology: advertises ONE / QUORUM / ALL only', () => {
    const handoff = makeHandoff();
    const { op } = deferredReplicaOp();
    const p = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'a1',
    });
    expect([...p.supportedLevels].sort()).toEqual(['ALL', 'ONE', 'QUORUM']);
  });

  test('with zoneTopology + localZone: advertises zone-aware variants too', () => {
    const cluster = new FakeCluster();
    cluster.setMember('a1', 'za');
    const zt = makeTopology(cluster, 'a1', {
      mode: 'multi-az',
      localZone: 'za',
      expectedZones: ['za', 'zb'],
    });
    const handoff = makeHandoff();
    const { op } = deferredReplicaOp();
    const p = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'a1',
      zoneTopology: zt,
      localZone: 'za',
    });
    expect([...p.supportedLevels].sort()).toEqual([
      'ALL',
      'EACH_QUORUM',
      'LOCAL_QUORUM',
      'ONE',
      'QUORUM',
    ]);
    zt.dispose();
  });
});

describe('QuorumProtocol — zone-aware level rejection without topology', () => {
  test('LOCAL_QUORUM throws UnsupportedConsistencyError when zoneTopology is missing', async () => {
    const handoff = makeHandoff();
    const { op } = deferredReplicaOp();
    const p = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'a1',
    });
    await expect(
      p.execute(partition('a1', ['a2']), { payload: 'x' }, 'LOCAL_QUORUM', 100),
    ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
  });

  test('EACH_QUORUM throws UnsupportedConsistencyError when zoneTopology is missing', async () => {
    const handoff = makeHandoff();
    const { op } = deferredReplicaOp();
    const p = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'a1',
    });
    await expect(
      p.execute(partition('a1', ['a2']), { payload: 'x' }, 'EACH_QUORUM', 100),
    ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
  });
});

describe('QuorumProtocol — LOCAL_QUORUM dispatch', () => {
  test('only in-zone replicas receive the op; out-of-zone replicas are NOT contacted', async () => {
    const cluster = new FakeCluster();
    // 3 replicas in za, 2 in zb. localZone=za → expect only za-targets dispatched.
    cluster.setMember('a1', 'za');
    cluster.setMember('a2', 'za');
    cluster.setMember('a3', 'za');
    cluster.setMember('b1', 'zb');
    cluster.setMember('b2', 'zb');
    const zt = makeTopology(cluster, 'a1', {
      mode: 'multi-az',
      localZone: 'za',
      expectedZones: ['za', 'zb'],
    });

    const dispatched: string[] = [];
    const op: ReplicaOp<{ payload: string }, string> = async (replica) => {
      dispatched.push(replica);
      return `r-${replica}`;
    };

    const handoff = makeHandoff();
    const p = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'a1',
      zoneTopology: zt,
      localZone: 'za',
    });

    const result = await p.execute(
      partition('a1', ['a2', 'a3', 'b1', 'b2']),
      { payload: 'x' },
      'LOCAL_QUORUM',
      1000,
    );
    expect(dispatched.sort()).toEqual(['a1', 'a2', 'a3']);
    // No hints — no zb dispatch attempted, so no zb hints either.
    expect(handoff.enqueue).not.toHaveBeenCalled();
    expect(result).toBeDefined();
    zt.dispose();
  });
});

describe('QuorumProtocol — EACH_QUORUM threshold semantics', () => {
  test('threshold met when EVERY zone has hit its per-zone quota', async () => {
    const cluster = new FakeCluster();
    // [za×3, zb×2] → per-zone needs: za:2, zb:2; total=4.
    cluster.setMember('a1', 'za');
    cluster.setMember('a2', 'za');
    cluster.setMember('a3', 'za');
    cluster.setMember('b1', 'zb');
    cluster.setMember('b2', 'zb');
    const zt = makeTopology(cluster, 'a1', {
      mode: 'multi-az',
      localZone: 'za',
      expectedZones: ['za', 'zb'],
    });

    const { op, calls } = deferredReplicaOp();
    const handoff = makeHandoff();
    const p = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'a1',
      zoneTopology: zt,
      localZone: 'za',
    });

    const promise = p.execute(
      partition('a1', ['a2', 'a3', 'b1', 'b2']),
      { payload: 'x' },
      'EACH_QUORUM',
      2000,
    );

    // Drain microtasks so dispatch populated the calls map.
    await Promise.resolve();
    await Promise.resolve();

    // Resolve 2 in za (hits za quota) + 2 in zb (hits zb quota) → ok.
    calls.get('a1')!.resolve('r-a1');
    calls.get('a2')!.resolve('r-a2');
    calls.get('b1')!.resolve('r-b1');
    calls.get('b2')!.resolve('r-b2');
    // Fail the leftover so finalize completes promptly.
    calls.get('a3')!.reject(new Error('down'));

    const result = await promise;
    expect(result).toBeDefined();
    zt.dispose();
  });

  test('total acks ≥ N is NOT enough if one zone fails to hit its quota', async () => {
    const cluster = new FakeCluster();
    // [za×3, zb×2] → per-zone needs: za:2, zb:2; total=4.
    cluster.setMember('a1', 'za');
    cluster.setMember('a2', 'za');
    cluster.setMember('a3', 'za');
    cluster.setMember('b1', 'zb');
    cluster.setMember('b2', 'zb');
    const zt = makeTopology(cluster, 'a1', {
      mode: 'multi-az',
      localZone: 'za',
      expectedZones: ['za', 'zb'],
    });

    const { op, calls } = deferredReplicaOp();
    const handoff = makeHandoff();
    const p = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'a1',
      zoneTopology: zt,
      localZone: 'za',
    });

    const promise = p.execute(
      partition('a1', ['a2', 'a3', 'b1', 'b2']),
      { payload: 'x' },
      'EACH_QUORUM',
      2000,
    );

    await Promise.resolve();
    await Promise.resolve();

    // za fully responds (3 acks) — total=3 acks. zb totally fails (2 down).
    // Even though total received (3) ≥ "naive" majority, zb's quota of 2 is
    // unreachable, so the protocol must bail.
    calls.get('a1')!.resolve('r-a1');
    calls.get('a2')!.resolve('r-a2');
    calls.get('a3')!.resolve('r-a3');
    calls.get('b1')!.reject(new Error('down'));
    calls.get('b2')!.reject(new Error('down'));

    await expect(promise).rejects.toBeInstanceOf(QuorumNotReachedError);
    // Hints enqueued for the 2 zb failures.
    expect(handoff.enqueue).toHaveBeenCalledTimes(2);
    const targets = handoff.enqueue.mock.calls.map((c) => c[0]).sort();
    expect(targets).toEqual(['b1', 'b2']);
    zt.dispose();
  });
});
