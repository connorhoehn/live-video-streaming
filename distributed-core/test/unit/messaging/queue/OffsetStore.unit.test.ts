/**
 * Unit tests for the offset commit log (T7 / library-expansion-3).
 *
 * Coverage:
 *   - commit / fetch round-trips with metadata + committedAtMs
 *   - commit overwrites prior value (non-monotonic by design)
 *   - commit rejects non-finite / negative offsets
 *   - fetch returns null for unknown (groupId, partitionId)
 *   - listGroups / listPartitionsForGroup deduplicate + sort
 *   - reset to explicit number, 'earliest' (=0), 'latest' (via resolver)
 *   - reset to 'latest' without a resolver throws
 *   - reset rejects negative numbers
 *   - remove returns true on present, false on missing
 *   - clock injection drives committedAtMs
 */

import {
  InMemoryOffsetStore,
  FencedOffsetStore,
  StaleGenerationError,
  MeteredOffsetStore,
  ConsumerGroupMetrics,
  type OffsetStore,
} from '../../../../src/messaging/queue';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

function findMetricSample(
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

describe('InMemoryOffsetStore (T7) — commit / fetch', () => {
  it('round-trips offset + metadata + committedAtMs', async () => {
    const store = new InMemoryOffsetStore({ now: () => 1_000 });
    await store.commit('group-a', 'p-0', 42, 'consumer-x');
    const result = await store.fetch('group-a', 'p-0');
    expect(result).toEqual({ offset: 42, metadata: 'consumer-x', committedAtMs: 1_000 });
  });

  it('metadata is optional', async () => {
    const store = new InMemoryOffsetStore({ now: () => 1_000 });
    await store.commit('group-a', 'p-0', 42);
    const result = await store.fetch('group-a', 'p-0');
    expect(result?.offset).toBe(42);
    expect(result?.metadata).toBeUndefined();
  });

  it('overwrites prior value (no monotonicity enforcement)', async () => {
    const store = new InMemoryOffsetStore({ now: () => 1_000 });
    await store.commit('group-a', 'p-0', 100);
    await store.commit('group-a', 'p-0', 50);
    expect((await store.fetch('group-a', 'p-0'))?.offset).toBe(50);
  });

  it('fetch returns null for unknown (group, partition)', async () => {
    const store = new InMemoryOffsetStore();
    expect(await store.fetch('ghost', 'p-0')).toBeNull();
    await store.commit('group-a', 'p-0', 1);
    expect(await store.fetch('group-a', 'p-1')).toBeNull();
    expect(await store.fetch('other-group', 'p-0')).toBeNull();
  });

  it('rejects non-finite / negative offset', async () => {
    const store = new InMemoryOffsetStore();
    await expect(store.commit('g', 'p', -1)).rejects.toThrow();
    await expect(store.commit('g', 'p', NaN)).rejects.toThrow();
    await expect(store.commit('g', 'p', Infinity)).rejects.toThrow();
  });

  it('committedAtMs reflects injected clock', async () => {
    let now = 1_000;
    const store = new InMemoryOffsetStore({ now: () => now });
    await store.commit('g', 'p-0', 1);
    now = 5_000;
    await store.commit('g', 'p-1', 2);
    expect((await store.fetch('g', 'p-0'))?.committedAtMs).toBe(1_000);
    expect((await store.fetch('g', 'p-1'))?.committedAtMs).toBe(5_000);
  });
});

describe('InMemoryOffsetStore (T7) — listGroups / listPartitionsForGroup', () => {
  it('listGroups deduplicates across partitions', async () => {
    const store = new InMemoryOffsetStore();
    await store.commit('group-a', 'p-0', 1);
    await store.commit('group-a', 'p-1', 2);
    await store.commit('group-b', 'p-0', 3);
    expect(await store.listGroups()).toEqual(['group-a', 'group-b']);
  });

  it('listPartitionsForGroup returns only the requested group', async () => {
    const store = new InMemoryOffsetStore();
    await store.commit('group-a', 'p-0', 1);
    await store.commit('group-a', 'p-1', 2);
    await store.commit('group-b', 'p-99', 3);
    expect(await store.listPartitionsForGroup('group-a')).toEqual(['p-0', 'p-1']);
    expect(await store.listPartitionsForGroup('group-b')).toEqual(['p-99']);
    expect(await store.listPartitionsForGroup('ghost')).toEqual([]);
  });

  it('tolerates ids with spaces / colons / arbitrary chars', async () => {
    const store = new InMemoryOffsetStore();
    await store.commit('group with space', 'p with space', 1);
    await store.commit('group:with:colons', 'p:0', 2);
    expect(await store.listGroups()).toEqual(['group with space', 'group:with:colons']);
    expect(await store.listPartitionsForGroup('group with space')).toEqual(['p with space']);
    expect(await store.listPartitionsForGroup('group:with:colons')).toEqual(['p:0']);
  });
});

describe('InMemoryOffsetStore (T7) — reset', () => {
  it("reset to explicit number sets the offset", async () => {
    const store = new InMemoryOffsetStore({ now: () => 1_000 });
    await store.commit('g', 'p', 42, 'previous');
    await store.reset('g', 'p', 0);
    const result = await store.fetch('g', 'p');
    expect(result?.offset).toBe(0);
    // metadata cleared on reset.
    expect(result?.metadata).toBeUndefined();
  });

  it("reset to 'earliest' sets offset to 0", async () => {
    const store = new InMemoryOffsetStore({ now: () => 1_000 });
    await store.commit('g', 'p', 42);
    await store.reset('g', 'p', 'earliest');
    expect((await store.fetch('g', 'p'))?.offset).toBe(0);
  });

  it("reset to 'latest' uses the supplied resolver", async () => {
    const calls: Array<{ groupId: string; partitionId: string }> = [];
    const store = new InMemoryOffsetStore({
      latestResolver: async (groupId, partitionId) => {
        calls.push({ groupId, partitionId });
        return 99;
      },
    });
    await store.reset('g', 'p', 'latest');
    expect(calls).toEqual([{ groupId: 'g', partitionId: 'p' }]);
    expect((await store.fetch('g', 'p'))?.offset).toBe(99);
  });

  it("reset to 'latest' without resolver throws", async () => {
    const store = new InMemoryOffsetStore();
    await expect(store.reset('g', 'p', 'latest')).rejects.toThrow(/latestResolver/);
  });

  it('rejects negative reset target', async () => {
    const store = new InMemoryOffsetStore();
    await expect(store.reset('g', 'p', -1)).rejects.toThrow();
  });

  it("works on a previously-uncommitted (group, partition)", async () => {
    const store = new InMemoryOffsetStore();
    await store.reset('g', 'p', 5);
    expect((await store.fetch('g', 'p'))?.offset).toBe(5);
  });
});

describe('InMemoryOffsetStore (T7) — remove', () => {
  it('returns true on present, false on missing', async () => {
    const store = new InMemoryOffsetStore();
    await store.commit('g', 'p', 1);
    expect(await store.remove('g', 'p')).toBe(true);
    expect(await store.fetch('g', 'p')).toBeNull();
    expect(await store.remove('g', 'p')).toBe(false);
  });
});

describe('InMemoryOffsetStore (T7) — interface conformance', () => {
  it('reference impl satisfies OffsetStore', () => {
    const store: OffsetStore = new InMemoryOffsetStore();
    expect(store).toBeDefined();
  });
});

describe('FencedOffsetStore (T6 hardening F1) — generation fencing', () => {
  it('first-write at any generation is accepted (no prior commit to fence against)', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await fenced.commitFenced('g', 'p0', 100, 5);
    expect((await fenced.fetch('g', 'p0'))?.offset).toBe(100);
    expect(fenced.generationFor('g', 'p0')).toBe(5);
  });

  it('higher generation overwrites prior commit', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await fenced.commitFenced('g', 'p0', 100, 5);
    await fenced.commitFenced('g', 'p0', 200, 10);
    expect((await fenced.fetch('g', 'p0'))?.offset).toBe(200);
    expect(fenced.generationFor('g', 'p0')).toBe(10);
  });

  it('equal generation is accepted (idempotent retry)', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await fenced.commitFenced('g', 'p0', 100, 5);
    await fenced.commitFenced('g', 'p0', 150, 5);
    expect((await fenced.fetch('g', 'p0'))?.offset).toBe(150);
    expect(fenced.generationFor('g', 'p0')).toBe(5);
  });

  it('lower generation throws StaleGenerationError and does NOT update the inner store', async () => {
    const inner = new InMemoryOffsetStore();
    const fenced = new FencedOffsetStore(inner);
    await fenced.commitFenced('g', 'p0', 200, 10);
    await expect(fenced.commitFenced('g', 'p0', 99, 5)).rejects.toBeInstanceOf(
      StaleGenerationError,
    );
    // Inner store still holds the high-generation value.
    expect((await inner.fetch('g', 'p0'))?.offset).toBe(200);
    expect(fenced.generationFor('g', 'p0')).toBe(10);
  });

  it('StaleGenerationError carries diagnostic fields', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await fenced.commitFenced('g-a', 'p-7', 50, 12);
    try {
      await fenced.commitFenced('g-a', 'p-7', 60, 8);
      fail('expected StaleGenerationError');
    } catch (e) {
      expect(e).toBeInstanceOf(StaleGenerationError);
      const err = e as StaleGenerationError;
      expect(err.groupId).toBe('g-a');
      expect(err.partitionId).toBe('p-7');
      expect(err.attemptedGeneration).toBe(8);
      expect(err.currentGeneration).toBe(12);
    }
  });

  it('fencing is per-(groupId, partitionId) — independent partitions stay independent', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await fenced.commitFenced('g', 'p0', 1, 100);
    // p1 has no prior commit; any generation is accepted.
    await fenced.commitFenced('g', 'p1', 1, 5);
    expect(fenced.generationFor('g', 'p0')).toBe(100);
    expect(fenced.generationFor('g', 'p1')).toBe(5);
  });

  it('fencing is per-groupId — independent groups stay independent', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await fenced.commitFenced('g-a', 'p', 1, 50);
    await fenced.commitFenced('g-b', 'p', 1, 5);
    expect(fenced.generationFor('g-a', 'p')).toBe(50);
    expect(fenced.generationFor('g-b', 'p')).toBe(5);
  });

  it('rejects non-finite or negative generations', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await expect(fenced.commitFenced('g', 'p', 1, -1)).rejects.toThrow(/non-negative/);
    await expect(fenced.commitFenced('g', 'p', 1, NaN)).rejects.toThrow(/non-negative/);
    await expect(fenced.commitFenced('g', 'p', 1, Infinity)).rejects.toThrow(/non-negative/);
  });

  it('generationFor returns null for never-committed (groupId, partitionId)', () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    expect(fenced.generationFor('g', 'p')).toBeNull();
  });

  it('undecorated commit() bypasses fencing (operator-reset path)', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await fenced.commitFenced('g', 'p', 100, 10);
    // commit() does not touch generation tracking — this is the
    // operator-controlled bypass path.
    await fenced.commit('g', 'p', 0);
    expect((await fenced.fetch('g', 'p'))?.offset).toBe(0);
    // But subsequent fenced commits still see generation 10 as the floor.
    await expect(fenced.commitFenced('g', 'p', 5, 9)).rejects.toBeInstanceOf(
      StaleGenerationError,
    );
  });

  it('passthroughs (fetch / listGroups / listPartitionsForGroup / reset / remove) work transparently', async () => {
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    await fenced.commitFenced('g-a', 'p0', 1, 1);
    await fenced.commitFenced('g-a', 'p1', 2, 1);
    await fenced.commitFenced('g-b', 'p0', 3, 1);
    expect(await fenced.listGroups()).toEqual(['g-a', 'g-b']);
    expect(await fenced.listPartitionsForGroup('g-a')).toEqual(['p0', 'p1']);
    expect(await fenced.remove('g-a', 'p0')).toBe(true);
    await fenced.reset('g-b', 'p0', 'earliest');
    expect((await fenced.fetch('g-b', 'p0'))?.offset).toBe(0);
  });
});

describe('MeteredOffsetStore (T6 hardening F2) — live committed_offset gauge', () => {
  function makeRig() {
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'orders' });
    const inner = new InMemoryOffsetStore();
    const metered = new MeteredOffsetStore(inner, metrics);
    return { registry, metrics, inner, metered };
  }

  it('commit propagates to dc_consumer_group_committed_offset gauge live', async () => {
    const { registry, metered } = makeRig();
    await metered.commit('orders', 'p0', 100);
    expect(findMetricSample(registry, 'dc_consumer_group_committed_offset', {
      groupId: 'orders', partitionId: 'p0',
    })).toBe(100);
    await metered.commit('orders', 'p0', 250);
    expect(findMetricSample(registry, 'dc_consumer_group_committed_offset', {
      groupId: 'orders', partitionId: 'p0',
    })).toBe(250);
  });

  it('commit error from inner store prevents gauge update', async () => {
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'orders' });
    const failingInner: OffsetStore = {
      commit: () => Promise.reject(new Error('boom')),
      fetch: () => Promise.resolve(null),
      listGroups: () => Promise.resolve([]),
      listPartitionsForGroup: () => Promise.resolve([]),
      reset: () => Promise.resolve(),
      remove: () => Promise.resolve(false),
    };
    const metered = new MeteredOffsetStore(failingInner, metrics);
    await expect(metered.commit('orders', 'p0', 100)).rejects.toThrow('boom');
    expect(findMetricSample(registry, 'dc_consumer_group_committed_offset', {
      groupId: 'orders', partitionId: 'p0',
    })).toBeNull();
  });

  it('reset to explicit number updates the gauge with the post-reset value', async () => {
    const { registry, metered } = makeRig();
    await metered.commit('orders', 'p0', 500);
    await metered.reset('orders', 'p0', 0);
    expect(findMetricSample(registry, 'dc_consumer_group_committed_offset', {
      groupId: 'orders', partitionId: 'p0',
    })).toBe(0);
  });

  it('decorator preserves all OffsetStore interface methods', async () => {
    const { metered } = makeRig();
    await metered.commit('orders', 'p0', 1);
    await metered.commit('orders', 'p1', 2);
    expect((await metered.fetch('orders', 'p0'))?.offset).toBe(1);
    expect(await metered.listGroups()).toEqual(['orders']);
    expect(await metered.listPartitionsForGroup('orders')).toEqual(['p0', 'p1']);
    expect(await metered.remove('orders', 'p0')).toBe(true);
    expect(await metered.fetch('orders', 'p0')).toBeNull();
  });

  it('composes with FencedOffsetStore — both behaviors applied', async () => {
    const registry = new MetricsRegistry('node-a');
    const metrics = new ConsumerGroupMetrics({ registry, groupId: 'orders' });
    const fenced = new FencedOffsetStore(new InMemoryOffsetStore());
    const metered = new MeteredOffsetStore(fenced, metrics);
    // Commits flow through Metered → Fenced → Inner; the metered layer
    // sees the success and emits the gauge. Note: only fenced.commitFenced
    // takes the generation arg — the composed `commit()` path goes
    // through the unfenced bypass on FencedOffsetStore (operator-reset
    // semantics). Tests both layers cooperate without interference.
    await metered.commit('orders', 'p0', 100);
    expect(findMetricSample(registry, 'dc_consumer_group_committed_offset', {
      groupId: 'orders', partitionId: 'p0',
    })).toBe(100);
    // Direct fenced commit through the inner layer still tracks generation:
    await fenced.commitFenced('orders', 'p0', 200, 1);
    expect(fenced.generationFor('orders', 'p0')).toBe(1);
  });
});
