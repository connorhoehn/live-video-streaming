/**
 * Unit tests for RaftConsumerGroup (T6 polish F7 / library-expansion-3).
 *
 * Coverage:
 *   - propose-then-apply ordering: join/leave/heartbeat go through
 *     `node.propose`, the wrapper awaits the apply, then reads from the
 *     shared SM
 *   - leader auto-follows up with a cg-rebalance proposal when the
 *     apply result reports `pendingRebalance: true`
 *   - rebalance event fires on the entry-applied listener with the
 *     authoritative generation
 *   - drop submits cg-drop-group; SM no longer carries the group
 *   - error propagation: NotLeaderError thrown by propose surfaces to
 *     the caller unchanged
 *   - close() detaches the entry-applied listener
 *   - committedOffsets pass-through when an OffsetStore is wired
 *   - metrics integration on rebalance + drop
 */

import {
  RaftConsumerGroup,
  type RaftConsumerGroupNode,
} from '../../../../src/messaging/queue/RaftConsumerGroup';
import {
  ConsumerGroupStateMachine,
  type ConsumerGroupCommand,
  type ConsumerGroupApplyResult,
} from '../../../../src/messaging/queue/ConsumerGroupStateMachine';
import { RangeAssignor } from '../../../../src/messaging/queue/Assignor';
import { InMemoryOffsetStore } from '../../../../src/messaging/queue/OffsetStore';
import { ConsumerGroupMetrics } from '../../../../src/messaging/queue/QueueMetrics';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';
import { NotLeaderError } from '../../../../src/cluster/raft/errors';
import type { ConsumerGroupRebalanceEvent } from '../../../../src/messaging/queue/ConsumerGroup';

interface AppliedListener {
  (info: { index: number; result: unknown }): void;
}

class MockRaftNode implements RaftConsumerGroupNode {
  readonly sm: ConsumerGroupStateMachine;
  private nextIndex = 1;
  private nextTerm = 1;
  private leader = true;
  private listeners = new Set<AppliedListener>();
  proposed: ConsumerGroupCommand[] = [];

  constructor(sm: ConsumerGroupStateMachine) {
    this.sm = sm;
  }

  setLeader(b: boolean): void {
    this.leader = b;
  }

  async propose(
    command: ConsumerGroupCommand,
  ): Promise<{ index: number; result: unknown }> {
    if (!this.leader) throw new NotLeaderError(null);
    this.proposed.push(command);
    const index = this.nextIndex++;
    const term = this.nextTerm;
    const result = this.sm.apply({ index, term, command });
    for (const l of this.listeners) l({ index, result });
    return { index, result };
  }

  on(event: 'entry-applied', listener: AppliedListener): void {
    if (event === 'entry-applied') this.listeners.add(listener);
  }

  off(event: 'entry-applied', listener: AppliedListener): void {
    if (event === 'entry-applied') this.listeners.delete(listener);
  }

  /**
   * Simulate a remote apply (something a follower receives from the
   * leader). Bypasses the leader gate; mirrors what RaftNode would do
   * inside its log apply loop.
   */
  apply(command: ConsumerGroupCommand): ConsumerGroupApplyResult {
    const index = this.nextIndex++;
    const term = this.nextTerm;
    const result = this.sm.apply({ index, term, command }) as ConsumerGroupApplyResult;
    for (const l of this.listeners) l({ index, result });
    return result;
  }
}

function findSample(
  registry: MetricsRegistry,
  name: string,
  labels: Record<string, string>,
): { value: number } | null {
  const snap = registry.getSnapshot();
  for (const m of snap.metrics) {
    if (m.name !== name) continue;
    let labelMatch = true;
    for (const [k, v] of Object.entries(labels)) {
      if (m.labels[k] !== v) {
        labelMatch = false;
        break;
      }
    }
    if (!labelMatch) continue;
    if (typeof m.value === 'number') return { value: m.value };
  }
  return null;
}

function newGroup(opts: { offsetStore?: InMemoryOffsetStore; metrics?: ConsumerGroupMetrics } = {}) {
  const sm = new ConsumerGroupStateMachine({ members: ['n1'] });
  const node = new MockRaftNode(sm);
  const group = new RaftConsumerGroup(node, {
    groupId: 'g1',
    assignor: new RangeAssignor(),
    stateMachine: sm,
    partitions: ['p0', 'p1', 'p2'],
    sessionTimeoutMs: 50,
    now: () => 1_000,
    offsetStore: opts.offsetStore,
    metrics: opts.metrics,
  });
  return { sm, node, group };
}

describe('RaftConsumerGroup — propose path', () => {
  it('join proposes cg-join, then proposes cg-rebalance because pendingRebalance was true', async () => {
    const { node, group } = newGroup();
    const r = await group.join({ memberId: 'm-a' });
    const types = node.proposed.map((c) => c.type);
    expect(types).toEqual(['cg-join', 'cg-rebalance']);
    expect(r.partitions).toEqual(['p0', 'p1', 'p2']);
    expect(r.generation).toBeGreaterThan(0);
  });

  it('leave proposes cg-leave + a follow-up cg-rebalance', async () => {
    const { node, group } = newGroup();
    await group.join({ memberId: 'm-a' });
    await group.join({ memberId: 'm-b' });
    node.proposed = [];
    await group.leave('m-a');
    expect(node.proposed.map((c) => c.type)).toEqual(['cg-leave', 'cg-rebalance']);
    expect(group.getAssignment('m-a')).toBeNull();
  });

  it('heartbeat without eviction does NOT trigger a follow-up rebalance', async () => {
    const { node, group } = newGroup();
    await group.join({ memberId: 'm-a' });
    node.proposed = [];
    const r = await group.heartbeat('m-a');
    expect(node.proposed.map((c) => c.type)).toEqual(['cg-heartbeat']);
    expect(r.evicted).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('heartbeat for an unknown member returns ok=false with reason', async () => {
    const { group } = newGroup();
    const r = await group.heartbeat('ghost');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('unknown-group');
  });

  it('drop proposes cg-drop-group and removes the group from the SM', async () => {
    const { node, sm, group } = newGroup();
    await group.join({ memberId: 'm-a' });
    node.proposed = [];
    await group.drop();
    expect(node.proposed).toEqual([
      { type: 'cg-drop-group', groupId: 'g1' },
    ]);
    expect(sm.getGroup('g1')).toBeNull();
  });
});

describe('RaftConsumerGroup — rebalance event mirroring', () => {
  it('emits a rebalance event after the cg-rebalance apply', async () => {
    const { group } = newGroup();
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));
    await group.join({ memberId: 'm-a' });
    expect(events.length).toBe(1);
    expect(events[0].assignment.map(([m]) => m)).toEqual(['m-a']);
  });

  it('a remote-applied rebalance (e.g. from another leader) also emits to local listeners', async () => {
    const { node, group } = newGroup();
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));
    // Simulate the leader proposing-and-applying a join+rebalance pair
    // that this follower receives via Raft replication.
    node.apply({
      type: 'cg-join',
      groupId: 'g1',
      memberId: 'm-x',
      subscriptions: [],
      nowMs: 1_000,
    });
    node.apply({
      type: 'cg-rebalance',
      groupId: 'g1',
      assignmentEntries: [['m-x', ['p0', 'p1', 'p2']]],
      partitionsKnown: ['p0', 'p1', 'p2'],
      assignorName: 'range',
      nowMs: 1_000,
    });
    expect(events.length).toBe(1);
    expect(events[0].assignment).toEqual([['m-x', ['p0', 'p1', 'p2']]]);
  });

  it('does not double-emit when the same generation re-arrives via apply (idempotent)', async () => {
    const { node, group } = newGroup();
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));
    await group.join({ memberId: 'm-a' });
    expect(events.length).toBe(1);
    // Re-applying nothing new — the generation field equals the last
    // emitted one, so no duplicate event.
    const snap = node.sm.getGroup('g1')!;
    // Manually fire a synthesized apply for the same generation: this
    // would happen if the listener saw a stale event during snapshot
    // install. We expect the wrapper to dedupe.
    (node as unknown as { listeners: Set<(info: { index: number; result: unknown }) => void> }).listeners.forEach(
      (l) => l({
        index: 999,
        result: {
          kind: 'rebalanced',
          groupId: 'g1',
          generation: snap.generation,
          assignedMembers: 1,
        } satisfies ConsumerGroupApplyResult,
      }),
    );
    expect(events.length).toBe(1);
  });

  it('ignores apply results for other groupIds', async () => {
    const { node, group } = newGroup();
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));
    node.apply({
      type: 'cg-join',
      groupId: 'other',
      memberId: 'm-x',
      subscriptions: [],
      nowMs: 1_000,
    });
    node.apply({
      type: 'cg-rebalance',
      groupId: 'other',
      assignmentEntries: [['m-x', []]],
      partitionsKnown: [],
      assignorName: 'range',
      nowMs: 1_000,
    });
    expect(events.length).toBe(0);
  });
});

describe('RaftConsumerGroup — error propagation', () => {
  it('NotLeaderError from propose surfaces to the caller unchanged', async () => {
    const { node, group } = newGroup();
    node.setLeader(false);
    await expect(group.join({ memberId: 'm-a' })).rejects.toBeInstanceOf(NotLeaderError);
    await expect(group.leave('m-a')).rejects.toBeInstanceOf(NotLeaderError);
    await expect(group.heartbeat('m-a')).rejects.toBeInstanceOf(NotLeaderError);
    await expect(group.drop()).rejects.toBeInstanceOf(NotLeaderError);
  });

  it('on a follower, current() and getAssignment() still work (read from SM)', async () => {
    const sm = new ConsumerGroupStateMachine({ members: ['n1'] });
    const node = new MockRaftNode(sm);
    const group = new RaftConsumerGroup(node, {
      groupId: 'g1',
      assignor: new RangeAssignor(),
      stateMachine: sm,
      partitions: ['p0', 'p1', 'p2'],
    });
    // Pretend the leader replicated a join+rebalance to us.
    node.apply({ type: 'cg-join', groupId: 'g1', memberId: 'm-a',
      subscriptions: [], nowMs: 1_000 });
    node.apply({
      type: 'cg-rebalance',
      groupId: 'g1',
      assignmentEntries: [['m-a', ['p0', 'p1', 'p2']]],
      partitionsKnown: ['p0', 'p1', 'p2'],
      assignorName: 'range',
      nowMs: 1_000,
    });
    node.setLeader(false);
    expect(group.current().members).toEqual(['m-a']);
    expect(group.getAssignment('m-a')).toEqual(['p0', 'p1', 'p2']);
  });
});

describe('RaftConsumerGroup — lifecycle', () => {
  it('close() detaches the entry-applied listener; later applies do not emit', async () => {
    const { node, group } = newGroup();
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));
    group.close();
    node.apply({
      type: 'cg-join',
      groupId: 'g1',
      memberId: 'm-x',
      subscriptions: [],
      nowMs: 1_000,
    });
    node.apply({
      type: 'cg-rebalance',
      groupId: 'g1',
      assignmentEntries: [['m-x', ['p0', 'p1', 'p2']]],
      partitionsKnown: ['p0', 'p1', 'p2'],
      assignorName: 'range',
      nowMs: 1_000,
    });
    expect(events.length).toBe(0);
  });

  it('close() is idempotent', async () => {
    const { group } = newGroup();
    group.close();
    expect(() => group.close()).not.toThrow();
  });
});

describe('RaftConsumerGroup — composition (offsetStore + metrics)', () => {
  it('joiner sees committed offsets when offsetStore is wired', async () => {
    const offsetStore = new InMemoryOffsetStore();
    await offsetStore.commit('g1', 'p0', 11);
    await offsetStore.commit('g1', 'p2', 33);
    const { group } = newGroup({ offsetStore });
    const r = await group.join({ memberId: 'm-a' });
    expect(r.committedOffsets!.get('p0')!.offset).toBe(11);
    expect(r.committedOffsets!.get('p1')).toBeNull();
    expect(r.committedOffsets!.get('p2')!.offset).toBe(33);
  });

  it('metrics tick on each replicated rebalance, and reset on drop', async () => {
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    const { group } = newGroup({ metrics });
    await group.join({ memberId: 'm-a' });
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(1);
    expect(findSample(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'g1' })?.value).toBe(1);
    await group.join({ memberId: 'm-b' });
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(2);
    expect(findSample(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'g1' })?.value).toBe(2);
    await group.drop();
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(0);
  });
});
