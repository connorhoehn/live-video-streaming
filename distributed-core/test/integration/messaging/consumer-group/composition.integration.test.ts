/**
 * Integration test for the T6d consumer-group composition (lib-expansion-3).
 *
 * Exercises the canonical compose pattern documented in
 * `docs/patterns/job-queue.md`:
 *
 *   ConsumerGroup ← (Assignor + OffsetStore + Metrics)
 *
 * The unit tests assert the wire-up in isolation. This integration test
 * walks a multi-generation lifecycle to verify the parts cooperate:
 *
 *   1. Member joins a fresh group; nothing has been committed → joiner's
 *      `committedOffsets` are all `null` → consumer would resume from
 *      earliest.
 *   2. The member processes a few messages and commits offsets to the
 *      shared `OffsetStore`.
 *   3. The original member crashes (heartbeat-driven eviction), a new
 *      member joins, and a rebalance hands the orphaned partitions to
 *      the survivor — the survivor's `JoinResult.committedOffsets`
 *      shows the offsets the previous owner committed, so it resumes
 *      from there.
 *   4. Metrics reflect the lifecycle: members gauge tracks the active
 *      set, rebalance counter ticks once per rebalance, committed_offset
 *      gauges populate on each join that finds prior commits.
 */

import {
  InMemoryConsumerGroup,
  InMemoryOffsetStore,
  RangeAssignor,
  ConsumerGroupMetrics,
} from '../../../../src/messaging/queue';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

function findGauge(
  registry: MetricsRegistry,
  name: string,
  labels: Record<string, string>,
): number | null {
  for (const m of registry.getSnapshot().metrics) {
    if (m.name !== name) continue;
    let match = true;
    for (const [k, v] of Object.entries(labels)) {
      if (m.labels[k] !== v) { match = false; break; }
    }
    if (match && typeof m.value === 'number') return m.value;
  }
  return null;
}

describe('ConsumerGroup composition (T6d) — Assignor + OffsetStore + Metrics', () => {
  it('survives a member crash, rebalances, and the new owner resumes from committed offsets', async () => {
    const partitions = ['p0', 'p1', 'p2', 'p3'];
    const offsetStore = new InMemoryOffsetStore();
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'orders' });

    let now = 1_000;
    const group = new InMemoryConsumerGroup({
      groupId: 'orders',
      assignor: new RangeAssignor(),
      partitions,
      offsetStore,
      metrics,
      sessionTimeoutMs: 50,
      now: () => now,
    });

    // ── generation 1: solo joiner, no prior commits.
    const joinA = await group.join({ memberId: 'm-a' });
    expect(joinA.partitions).toEqual(['p0', 'p1', 'p2', 'p3']);
    expect(joinA.committedOffsets).toBeDefined();
    for (const v of joinA.committedOffsets!.values()) expect(v).toBeNull();

    expect(findGauge(registry, 'dc_consumer_group_members', { groupId: 'orders' })).toBe(1);
    expect(
      findGauge(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'orders' }),
    ).toBe(1);

    // ── m-a processes work and commits offsets across all four partitions.
    await offsetStore.commit('orders', 'p0', 100);
    await offsetStore.commit('orders', 'p1', 250);
    await offsetStore.commit('orders', 'p2', 17);
    await offsetStore.commit('orders', 'p3', 999);

    // ── m-a's pod crashes — no leave call; eviction comes from a stale
    //    heartbeat sweep when the survivor heartbeats.
    now = 1_010; // m-a recorded its hb at 1000 on join.
    await group.heartbeat('m-a'); // refreshes hb, no eviction.

    // m-b boots; before it joins, m-a goes silent and a quiet period
    // passes. m-b's join command lands at now=1100 — m-a's hb is stale.
    now = 1_100;
    const joinB = await group.join({ memberId: 'm-b' });
    // join doesn't auto-evict — m-a is still a member. m-b gets the slice
    // of partitions assigned to it by the rebalance triggered on join.
    // After m-a actually departs (eviction), the next rebalance hands all
    // four partitions to m-b.
    expect(joinB.partitions.length).toBeGreaterThan(0);

    // ── m-b heartbeats; m-a is now stale and gets evicted, triggering
    //    a rebalance that hands every partition to m-b.
    now = 1_200;
    const hb = await group.heartbeat('m-b');
    expect(hb.ok).toBe(true);
    expect(hb.evicted).toEqual(['m-a']);

    expect(group.current().members).toEqual(['m-b']);
    expect(findGauge(registry, 'dc_consumer_group_members', { groupId: 'orders' })).toBe(1);

    // ── m-b leaves and rejoins to simulate a fresh worker booting onto
    //    the orphaned partitions. On this join, the OffsetStore returns
    //    the offsets m-a committed pre-crash → m-b resumes from those.
    await group.leave('m-b');
    now = 1_300;
    const joinB2 = await group.join({ memberId: 'm-b' });
    expect(joinB2.partitions).toEqual(['p0', 'p1', 'p2', 'p3']);
    expect(joinB2.committedOffsets!.get('p0')!.offset).toBe(100);
    expect(joinB2.committedOffsets!.get('p1')!.offset).toBe(250);
    expect(joinB2.committedOffsets!.get('p2')!.offset).toBe(17);
    expect(joinB2.committedOffsets!.get('p3')!.offset).toBe(999);

    // ── committed_offset gauges reflect the resume points.
    expect(findGauge(registry, 'dc_consumer_group_committed_offset', { groupId: 'orders', partitionId: 'p0' })).toBe(100);
    expect(findGauge(registry, 'dc_consumer_group_committed_offset', { groupId: 'orders', partitionId: 'p1' })).toBe(250);
    expect(findGauge(registry, 'dc_consumer_group_committed_offset', { groupId: 'orders', partitionId: 'p2' })).toBe(17);
    expect(findGauge(registry, 'dc_consumer_group_committed_offset', { groupId: 'orders', partitionId: 'p3' })).toBe(999);

    // ── rebalance counter ticked at every state change above.
    //    join(m-a) → 1, join(m-b) → 2, eviction-of-m-a → 3,
    //    leave(m-b) → 4, join(m-b) → 5.
    expect(
      findGauge(registry, 'dc_consumer_group_rebalance_count_total', { groupId: 'orders' }),
    ).toBe(5);
  });

  it('per-member partition commits surface only on that member\'s join (not foreign partitions)', async () => {
    const offsetStore = new InMemoryOffsetStore();
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'orders' });

    // Partition p0 has a commit; p1 and p2 do not.
    await offsetStore.commit('orders', 'p0', 50);

    const group = new InMemoryConsumerGroup({
      groupId: 'orders',
      assignor: new RangeAssignor(),
      partitions: ['p0', 'p1', 'p2'],
      offsetStore,
      metrics,
    });

    // m-a joins solo, owns everything.
    const joinA = await group.join({ memberId: 'm-a' });
    expect([...joinA.committedOffsets!.keys()].sort()).toEqual(['p0', 'p1', 'p2']);
    expect(joinA.committedOffsets!.get('p0')!.offset).toBe(50);
    expect(joinA.committedOffsets!.get('p1')).toBeNull();
    expect(joinA.committedOffsets!.get('p2')).toBeNull();

    // m-b joins; RangeAssignor with 3 partitions / 2 members hands m-b
    // only [p2]. Its committedOffsets must be exactly that single key.
    const joinB = await group.join({ memberId: 'm-b' });
    expect(joinB.partitions).toEqual(['p2']);
    expect([...joinB.committedOffsets!.keys()]).toEqual(['p2']);
    expect(joinB.committedOffsets!.get('p2')).toBeNull();

    // p0 gauge populated from m-a's join lookup; p1/p2 stayed null and
    // therefore did NOT register a committed_offset gauge.
    expect(findGauge(registry, 'dc_consumer_group_committed_offset', { groupId: 'orders', partitionId: 'p0' })).toBe(50);
    expect(findGauge(registry, 'dc_consumer_group_committed_offset', { groupId: 'orders', partitionId: 'p1' })).toBeNull();
    expect(findGauge(registry, 'dc_consumer_group_committed_offset', { groupId: 'orders', partitionId: 'p2' })).toBeNull();
  });
});
