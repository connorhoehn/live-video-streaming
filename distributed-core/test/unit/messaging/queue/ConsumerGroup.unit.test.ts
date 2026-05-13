/**
 * Unit tests for the async ConsumerGroup contract + InMemoryConsumerGroup
 * (T6c / library-expansion-3).
 *
 * Coverage:
 *   - join → rebalance fires with the new member's assignment
 *   - leave → rebalance fires; member removed from assignment
 *   - heartbeat (no eviction) — generation unchanged, no rebalance event
 *   - heartbeat eviction → rebalance fires; evicted members listed
 *   - heartbeat for unknown member returns ok=false with reason
 *   - current() reflects latest snapshot incl. pendingRebalance
 *   - getAssignment() returns the same partitions as current().assignment
 *   - assignor pluggability — RangeAssignor vs RoundRobinAssignor
 *     produce different layouts for the same input
 *   - setPartitions() triggers rebalance only when set differs
 *   - on('rebalance') unsubscribe cleanly
 *   - multiple listeners receive every event
 *   - generation strictly monotonic across join/leave cycle (fencing token)
 */

import {
  InMemoryConsumerGroup,
  type ConsumerGroupRebalanceEvent,
} from '../../../../src/messaging/queue/ConsumerGroup';
import {
  RangeAssignor,
  RoundRobinAssignor,
} from '../../../../src/messaging/queue/Assignor';
import { InMemoryOffsetStore } from '../../../../src/messaging/queue/OffsetStore';
import { ConsumerGroupMetrics } from '../../../../src/messaging/queue/QueueMetrics';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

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

function newGroup(opts: Partial<{
  partitions: string[];
  sessionTimeoutMs: number;
  now: () => number;
  assignor: RangeAssignor | RoundRobinAssignor;
}> = {}) {
  return new InMemoryConsumerGroup({
    groupId: 'g1',
    assignor: opts.assignor ?? new RangeAssignor(),
    partitions: opts.partitions ?? ['p0', 'p1', 'p2'],
    sessionTimeoutMs: opts.sessionTimeoutMs,
    now: opts.now,
  });
}

describe('InMemoryConsumerGroup — join / leave', () => {
  it('join fires a rebalance event with the new member assignment', async () => {
    const group = newGroup();
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));

    const joinResult = await group.join({ memberId: 'm-a' });

    expect(events.length).toBe(1);
    expect(events[0].generation).toBeGreaterThan(0);
    expect(events[0].assignorName).toBe('range');
    expect(events[0].partitions).toEqual(['p0', 'p1', 'p2']);
    expect(events[0].assignment).toEqual([['m-a', ['p0', 'p1', 'p2']]]);

    expect(joinResult.partitions).toEqual(['p0', 'p1', 'p2']);
    expect(joinResult.generation).toBe(events[0].generation);
  });

  it('leave fires a rebalance event; departed member is gone from the assignment', async () => {
    const group = newGroup();
    await group.join({ memberId: 'm-a' });
    await group.join({ memberId: 'm-b' });
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));

    await group.leave('m-a');

    expect(events.length).toBe(1);
    expect(events[0].assignment.map(([m]) => m)).toEqual(['m-b']);
    expect(group.getAssignment('m-a')).toBeNull();
    expect(group.getAssignment('m-b')).toEqual(['p0', 'p1', 'p2']);
  });

  it('current() reflects the post-rebalance state', async () => {
    const group = newGroup();
    await group.join({ memberId: 'm-a', subscriptions: ['t1'] });
    await group.join({ memberId: 'm-b' });

    const cur = group.current();
    expect(cur.groupId).toBe('g1');
    expect(cur.members).toEqual(['m-a', 'm-b']);
    expect(cur.partitions).toEqual(['p0', 'p1', 'p2']);
    expect(cur.assignorName).toBe('range');
    expect(cur.pendingRebalance).toBe(false);
    // RangeAssignor with 3 partitions / 2 members → m-a gets 2, m-b gets 1.
    expect(cur.assignment).toEqual([['m-a', ['p0', 'p1']], ['m-b', ['p2']]]);
  });

  it('generation is strictly monotonic across join/leave cycles (fencing token)', async () => {
    const group = newGroup();
    await group.join({ memberId: 'm-a' });
    const g1 = group.current().generation;
    await group.leave('m-a');
    const g2 = group.current().generation;
    await group.join({ memberId: 'm-a' });
    const g3 = group.current().generation;
    expect(g2).toBeGreaterThan(g1);
    expect(g3).toBeGreaterThan(g2);
  });
});

describe('InMemoryConsumerGroup — heartbeat', () => {
  it('heartbeat without eviction does not emit rebalance and preserves generation', async () => {
    const group = newGroup();
    await group.join({ memberId: 'm-a' });
    const genBefore = group.current().generation;

    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));

    const result = await group.heartbeat('m-a');
    expect(result.ok).toBe(true);
    expect(result.evicted).toEqual([]);
    expect(result.generation).toBe(genBefore);
    expect(events.length).toBe(0);
  });

  it('heartbeat with sessionTimeout evicts stale members and triggers a rebalance', async () => {
    let now = 1_000;
    const group = newGroup({
      sessionTimeoutMs: 50,
      now: () => now,
    });
    await group.join({ memberId: 'm-a' });
    await group.join({ memberId: 'm-b' });
    await group.join({ memberId: 'm-c' });

    // Advance past the session timeout for everyone except m-a's pending hb.
    now = 1_500;

    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));

    const result = await group.heartbeat('m-a');
    expect(result.ok).toBe(true);
    expect([...result.evicted].sort()).toEqual(['m-b', 'm-c']);
    expect(events.length).toBe(1);
    expect(events[0].assignment.map(([m]) => m)).toEqual(['m-a']);
    expect(group.current().members).toEqual(['m-a']);
  });

  it('heartbeat for unknown member returns ok=false with a reason', async () => {
    const group = newGroup();
    const result = await group.heartbeat('ghost');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('unknown-group');
    expect(result.evicted).toEqual([]);

    await group.join({ memberId: 'm-a' });
    const result2 = await group.heartbeat('phantom');
    expect(result2.ok).toBe(false);
    expect(result2.reason).toBe('unknown-member');
  });
});

describe('InMemoryConsumerGroup — assignor pluggability', () => {
  it('RangeAssignor and RoundRobinAssignor produce different layouts', async () => {
    const range = new InMemoryConsumerGroup({
      groupId: 'g1', assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6'],
    });
    const rr = new InMemoryConsumerGroup({
      groupId: 'g1', assignor: new RoundRobinAssignor(),
      partitions: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6'],
    });
    for (const g of [range, rr]) {
      await g.join({ memberId: 'a' });
      await g.join({ memberId: 'b' });
      await g.join({ memberId: 'c' });
    }
    expect(range.getAssignment('a')).toEqual(['p0', 'p1', 'p2']);
    expect(range.getAssignment('b')).toEqual(['p3', 'p4']);
    expect(range.getAssignment('c')).toEqual(['p5', 'p6']);
    expect(rr.getAssignment('a')).toEqual(['p0', 'p3', 'p6']);
    expect(rr.getAssignment('b')).toEqual(['p1', 'p4']);
    expect(rr.getAssignment('c')).toEqual(['p2', 'p5']);
    expect(range.current().assignorName).toBe('range');
    expect(rr.current().assignorName).toBe('round-robin');
  });
});

describe('InMemoryConsumerGroup — setPartitions', () => {
  it('changing the partition set triggers a rebalance', async () => {
    const group = newGroup({ partitions: ['p0', 'p1'] });
    await group.join({ memberId: 'm-a' });
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));

    group.setPartitions(['p0', 'p1', 'p2', 'p3']);
    expect(events.length).toBe(1);
    expect(events[0].partitions).toEqual(['p0', 'p1', 'p2', 'p3']);
    expect(group.getAssignment('m-a')).toEqual(['p0', 'p1', 'p2', 'p3']);
  });

  it('setting an identical partition set is a no-op', async () => {
    const group = newGroup({ partitions: ['p0', 'p1'] });
    await group.join({ memberId: 'm-a' });
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));

    // Same set, different order — still a no-op.
    group.setPartitions(['p1', 'p0']);
    expect(events.length).toBe(0);
  });
});

describe('InMemoryConsumerGroup — listener lifecycle', () => {
  it('on() returns an unsubscribe; multiple listeners both receive events', async () => {
    const group = newGroup();
    const a: ConsumerGroupRebalanceEvent[] = [];
    const b: ConsumerGroupRebalanceEvent[] = [];
    const offA = group.on('rebalance', (e) => a.push(e));
    group.on('rebalance', (e) => b.push(e));

    await group.join({ memberId: 'm-a' });
    expect(a.length).toBe(1);
    expect(b.length).toBe(1);

    offA();
    await group.join({ memberId: 'm-b' });
    expect(a.length).toBe(1); // unsubscribed
    expect(b.length).toBe(2);
  });
});

describe('InMemoryConsumerGroup — rebalanceCoalesceMs', () => {
  it('default (off): each join fires a rebalance synchronously', async () => {
    const group = newGroup();
    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));

    await group.join({ memberId: 'm-a' });
    await group.join({ memberId: 'm-b' });
    await group.join({ memberId: 'm-c' });

    expect(events.length).toBe(3);
  });

  it('on: a burst of joins coalesces into a single rebalance event after the cadence', async () => {
    jest.useFakeTimers();
    try {
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1', 'p2', 'p3'],
        rebalanceCoalesceMs: 25,
      });
      const events: ConsumerGroupRebalanceEvent[] = [];
      group.on('rebalance', (e) => events.push(e));

      const r1 = await group.join({ memberId: 'm-a' });
      const r2 = await group.join({ memberId: 'm-b' });
      const r3 = await group.join({ memberId: 'm-c' });

      // Joiners during the coalesce window get an empty assignment shortcut —
      // they MUST listen on 'rebalance' for the authoritative layout.
      expect(r1.partitions).toEqual([]);
      expect(r2.partitions).toEqual([]);
      expect(r3.partitions).toEqual([]);
      expect(events.length).toBe(0);

      jest.advanceTimersByTime(25);
      expect(events.length).toBe(1);
      expect(events[0].assignment.map(([m]) => m)).toEqual(['m-a', 'm-b', 'm-c']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('on: heartbeat-driven eviction bypasses the cadence and fires immediately', async () => {
    jest.useFakeTimers();
    try {
      let now = 1_000;
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1', 'p2'],
        sessionTimeoutMs: 50,
        now: () => now,
        rebalanceCoalesceMs: 1_000,
      });
      // Joins under coalesce — drained synchronously by flushing once.
      await group.join({ memberId: 'm-a' });
      await group.join({ memberId: 'm-b' });
      await group.join({ memberId: 'm-c' });
      group.flushPendingRebalance();

      const events: ConsumerGroupRebalanceEvent[] = [];
      group.on('rebalance', (e) => events.push(e));

      now = 1_500;
      const result = await group.heartbeat('m-a');
      expect([...result.evicted].sort()).toEqual(['m-b', 'm-c']);
      // No timer advance — eviction took the immediate path.
      expect(events.length).toBe(1);
      expect(events[0].assignment.map(([m]) => m)).toEqual(['m-a']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('on: setPartitions bypasses the cadence and fires immediately', async () => {
    jest.useFakeTimers();
    try {
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1'],
        rebalanceCoalesceMs: 1_000,
      });
      await group.join({ memberId: 'm-a' });
      group.flushPendingRebalance();

      const events: ConsumerGroupRebalanceEvent[] = [];
      group.on('rebalance', (e) => events.push(e));

      group.setPartitions(['p0', 'p1', 'p2']);
      // No timer advance — setPartitions is operator-driven and synchronous.
      expect(events.length).toBe(1);
      expect(events[0].partitions).toEqual(['p0', 'p1', 'p2']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('flushPendingRebalance drains a pending coalesced rebalance on demand', async () => {
    jest.useFakeTimers();
    try {
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1'],
        rebalanceCoalesceMs: 10_000,
      });
      const events: ConsumerGroupRebalanceEvent[] = [];
      group.on('rebalance', (e) => events.push(e));

      await group.join({ memberId: 'm-a' });
      expect(events.length).toBe(0);

      group.flushPendingRebalance();
      expect(events.length).toBe(1);

      // Idempotent — calling again with nothing pending is a no-op.
      group.flushPendingRebalance();
      expect(events.length).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('InMemoryConsumerGroup — drop()', () => {
  it('drop reclaims the group; current() reverts to zero-state', async () => {
    const group = newGroup();
    await group.join({ memberId: 'm-a' });
    expect(group.current().members).toEqual(['m-a']);

    await group.drop();
    const cur = group.current();
    expect(cur.members).toEqual([]);
    expect(cur.assignment).toEqual([]);
    expect(cur.generation).toBe(0);
    expect(cur.assignorName).toBeNull();
  });

  it('drop is idempotent — calling on an already-dropped group is a no-op', async () => {
    const group = newGroup();
    await group.join({ memberId: 'm-a' });
    await group.drop();
    await expect(group.drop()).resolves.toBeUndefined();
  });

  it('a join after drop re-creates the group and fires a fresh rebalance', async () => {
    const group = newGroup();
    await group.join({ memberId: 'm-a' });
    await group.drop();

    const events: ConsumerGroupRebalanceEvent[] = [];
    group.on('rebalance', (e) => events.push(e));

    const r = await group.join({ memberId: 'm-b' });
    expect(r.partitions).toEqual(['p0', 'p1', 'p2']);
    expect(events.length).toBe(1);
    expect(events[0].assignment.map(([m]) => m)).toEqual(['m-b']);
  });

  it('drop clears any pending coalesced rebalance', async () => {
    jest.useFakeTimers();
    try {
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1'],
        rebalanceCoalesceMs: 10_000,
      });
      const events: ConsumerGroupRebalanceEvent[] = [];
      group.on('rebalance', (e) => events.push(e));

      await group.join({ memberId: 'm-a' });
      expect(events.length).toBe(0); // armed, not fired

      await group.drop();
      jest.advanceTimersByTime(10_000);
      // Drop should have cancelled the timer; no rebalance after the cadence.
      expect(events.length).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drop with metrics resets the members gauge', async () => {
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1'],
      metrics,
    });
    await group.join({ memberId: 'm-a' });
    await group.join({ memberId: 'm-b' });
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(2);
    await group.drop();
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(0);
  });
});

describe('InMemoryConsumerGroup — idleTtlMs auto-prune', () => {
  it('does not drop a still-active group', async () => {
    jest.useFakeTimers();
    let now = 1_000;
    try {
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1'],
        now: () => now,
        idleTtlMs: 100,
      });
      await group.join({ memberId: 'm-a' });
      now = 10_000;
      jest.advanceTimersByTime(100);
      expect(group.current().members).toEqual(['m-a']);
      group.stopIdleSweep();
    } finally {
      jest.useRealTimers();
    }
  });

  it('prunes a group whose last rebalance is older than idleTtlMs and has no members', async () => {
    jest.useFakeTimers();
    let now = 1_000;
    try {
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1'],
        now: () => now,
        idleTtlMs: 100,
      });
      await group.join({ memberId: 'm-a' });
      await group.leave('m-a');
      // Group is empty; lastRebalanceAtMs = 1000.
      now = 1_500; // > 1000 + 100
      jest.advanceTimersByTime(100);
      expect(group.current().members).toEqual([]);
      // After auto-prune the group record is gone — current() returns zero-state.
      expect(group.current().assignorName).toBeNull();
      group.stopIdleSweep();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not prune a never-rebalanced fresh group (lastRebalanceAtMs = null)', async () => {
    jest.useFakeTimers();
    let now = 1_000;
    try {
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1'],
        now: () => now,
        idleTtlMs: 100,
      });
      // No join — group stays at the SM-empty state machine.
      now = 100_000;
      jest.advanceTimersByTime(100);
      // Nothing to prune; no exception.
      expect(group.current().members).toEqual([]);
      group.stopIdleSweep();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stopIdleSweep cancels the timer; sweep stops firing', async () => {
    jest.useFakeTimers();
    let now = 1_000;
    try {
      const group = new InMemoryConsumerGroup({
        groupId: 'g1',
        assignor: new RangeAssignor(),
        partitions: ['p0', 'p1'],
        now: () => now,
        idleTtlMs: 100,
      });
      await group.join({ memberId: 'm-a' });
      group.stopIdleSweep();
      await group.leave('m-a');
      now = 100_000;
      jest.advanceTimersByTime(1_000);
      // No prune — sweep was stopped before the leave.
      expect(group.current().members).toEqual([]);
      // The SM still holds the empty record (lastRebalanceAtMs is set;
      // pendingRebalance reflects post-leave state). assignorName confirms
      // the group record is still alive.
      expect(group.current().assignorName).toBe('range');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('InMemoryConsumerGroup — subscriptions wired to the assignor (F4 + F11)', () => {
  class RecordingAssignor {
    readonly name = 'recording';
    readonly seen: Array<{
      members: ReadonlyArray<string>;
      subscriptions: Map<string, ReadonlyArray<string>> | null;
    }> = [];
    private inner = new RangeAssignor();
    assign(
      members: ReadonlyArray<string>,
      partitions: ReadonlyArray<string>,
      subscriptions?: ReadonlyMap<string, ReadonlyArray<string>>,
    ): Map<string, string[]> {
      this.seen.push({
        members: [...members],
        subscriptions: subscriptions
          ? new Map([...subscriptions.entries()].map(([k, v]) => [k, [...v]]))
          : null,
      });
      return this.inner.assign(members, partitions);
    }
  }

  it('proposeRebalance forwards the per-member subscription map (sorted) to the assignor', async () => {
    const recording = new RecordingAssignor();
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: recording,
      partitions: ['p0', 'p1', 'p2'],
    });
    await group.join({ memberId: 'm-a', subscriptions: ['orders', 'audit'] });
    await group.join({ memberId: 'm-b', subscriptions: ['payments'] });
    const last = recording.seen[recording.seen.length - 1];
    expect(last.members).toEqual(['m-a', 'm-b']);
    expect(last.subscriptions!.get('m-a')).toEqual(['audit', 'orders']); // sorted
    expect(last.subscriptions!.get('m-b')).toEqual(['payments']);
  });

  it('a re-join with new subscriptions triggers a fresh rebalance (F11)', async () => {
    const recording = new RecordingAssignor();
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: recording,
      partitions: ['p0', 'p1'],
    });
    await group.join({ memberId: 'm-a', subscriptions: ['orders'] });
    const callsAfterFirstJoin = recording.seen.length;

    // Re-join with a CHANGED set — must propose a new rebalance.
    await group.join({ memberId: 'm-a', subscriptions: ['orders', 'payments'] });
    expect(recording.seen.length).toBeGreaterThan(callsAfterFirstJoin);
    const latest = recording.seen[recording.seen.length - 1];
    expect(latest.subscriptions!.get('m-a')).toEqual(['orders', 'payments']);
  });

  it('a re-join with the SAME subscriptions does NOT trigger a fresh rebalance', async () => {
    const recording = new RecordingAssignor();
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: recording,
      partitions: ['p0', 'p1'],
    });
    await group.join({ memberId: 'm-a', subscriptions: ['orders'] });
    const callsAfterFirstJoin = recording.seen.length;

    // Same set, even in different order — no new rebalance.
    await group.join({ memberId: 'm-a', subscriptions: ['orders'] });
    expect(recording.seen.length).toBe(callsAfterFirstJoin);
  });
});

describe('InMemoryConsumerGroup — empty group view', () => {
  it('current() before any join returns a zero-state membership', () => {
    const group = newGroup();
    const cur = group.current();
    expect(cur.generation).toBe(0);
    expect(cur.members).toEqual([]);
    expect(cur.assignment).toEqual([]);
    expect(cur.partitions).toEqual(['p0', 'p1', 'p2']);
    expect(cur.assignorName).toBeNull();
    expect(cur.pendingRebalance).toBe(false);
  });
});

describe('InMemoryConsumerGroup — T6d OffsetStore wiring', () => {
  it('without an OffsetStore, JoinResult.committedOffsets is undefined', async () => {
    const group = newGroup();
    const r = await group.join({ memberId: 'm-a' });
    expect(r.committedOffsets).toBeUndefined();
  });

  it('with an OffsetStore, JoinResult exposes per-partition commits (null when never committed)', async () => {
    const offsetStore = new InMemoryOffsetStore();
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
      offsetStore,
    });
    const r = await group.join({ memberId: 'm-a' });
    expect(r.committedOffsets).toBeDefined();
    expect([...r.committedOffsets!.keys()].sort()).toEqual(['p0', 'p1', 'p2']);
    for (const v of r.committedOffsets!.values()) expect(v).toBeNull();
  });

  it('with prior commits, joiners see the last-committed offset on their assigned partitions', async () => {
    const offsetStore = new InMemoryOffsetStore();
    await offsetStore.commit('g1', 'p0', 42);
    await offsetStore.commit('g1', 'p2', 7, 'meta-7');
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
      offsetStore,
    });
    const r = await group.join({ memberId: 'm-a' });
    expect(r.partitions).toEqual(['p0', 'p1', 'p2']);
    expect(r.committedOffsets!.get('p0')!.offset).toBe(42);
    expect(r.committedOffsets!.get('p1')).toBeNull();
    expect(r.committedOffsets!.get('p2')!.offset).toBe(7);
    expect(r.committedOffsets!.get('p2')!.metadata).toBe('meta-7');
  });

  it('after a rebalance the second joiner sees commits only for its newly-owned partitions', async () => {
    const offsetStore = new InMemoryOffsetStore();
    await offsetStore.commit('g1', 'p0', 100);
    await offsetStore.commit('g1', 'p1', 200);
    await offsetStore.commit('g1', 'p2', 300);
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
      offsetStore,
    });
    await group.join({ memberId: 'm-a' });
    const r = await group.join({ memberId: 'm-b' });
    // RangeAssignor with 3 partitions / 2 members: m-a → [p0, p1], m-b → [p2].
    expect(r.partitions).toEqual(['p2']);
    expect([...r.committedOffsets!.keys()]).toEqual(['p2']);
    expect(r.committedOffsets!.get('p2')!.offset).toBe(300);
  });
});

describe('InMemoryConsumerGroup — T6d ConsumerGroupMetrics wiring', () => {
  it('emits dc_consumer_group_members + rebalance_count_total on every rebalance', async () => {
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
      metrics,
    });

    await group.join({ memberId: 'm-a' });
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(1);
    expect(findSample(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'g1' })?.value).toBe(1);

    await group.join({ memberId: 'm-b' });
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(2);
    expect(findSample(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'g1' })?.value).toBe(2);

    await group.leave('m-a');
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(1);
    expect(findSample(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'g1' })?.value).toBe(3);
  });

  it('heartbeat eviction increments the rebalance counter and updates members gauge', async () => {
    let now = 1_000;
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
      sessionTimeoutMs: 50,
      now: () => now,
      metrics,
    });
    await group.join({ memberId: 'm-a' });
    await group.join({ memberId: 'm-b' });
    await group.join({ memberId: 'm-c' });
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(3);
    const beforeRebalance = findSample(
      registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'g1' },
    )!.value;
    now = 1_500;
    await group.heartbeat('m-a');
    expect(findSample(registry, 'dc_consumer_group_members', { groupId: 'g1' })?.value).toBe(1);
    expect(
      findSample(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'g1' })!.value,
    ).toBe(beforeRebalance + 1);
  });

  it('with both OffsetStore and metrics, joiner offsets surface as committed_offset gauges', async () => {
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'g1' });
    const offsetStore = new InMemoryOffsetStore();
    await offsetStore.commit('g1', 'p0', 11);
    await offsetStore.commit('g1', 'p2', 33);
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
      offsetStore,
      metrics,
    });
    await group.join({ memberId: 'm-a' });
    expect(
      findSample(registry, 'dc_consumer_group_committed_offset', { groupId: 'g1', partitionId: 'p0' })?.value,
    ).toBe(11);
    expect(
      findSample(registry, 'dc_consumer_group_committed_offset', { groupId: 'g1', partitionId: 'p2' })?.value,
    ).toBe(33);
    // p1 had no prior commit — gauge should not have been created.
    expect(
      findSample(registry, 'dc_consumer_group_committed_offset', { groupId: 'g1', partitionId: 'p1' }),
    ).toBeNull();
  });

  it('omitting metrics keeps the registry untouched', async () => {
    const registry = new MetricsRegistry('node-a');
    const group = new InMemoryConsumerGroup({
      groupId: 'g1',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
    });
    await group.join({ memberId: 'm-a' });
    expect(registry.getSnapshot().metrics.length).toBe(0);
  });
});
