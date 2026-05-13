import {
  PartitionSplitAutoTrigger,
  PartitionSplitAutoTriggerConfig,
} from '../../../src/cluster/partition/PartitionSplitAutoTrigger';

describe('PartitionSplitAutoTrigger', () => {
  const FIVE_MINUTES = 5 * 60 * 1000;

  function createTrigger(opts: {
    partitions?: string[];
    utilizations?: Map<string, number>;
    config?: PartitionSplitAutoTriggerConfig;
    nowFn?: () => number;
    splitExecutor?: (partitionId: string) => Promise<void>;
  }) {
    const partitions = opts.partitions ?? ['p1', 'p2', 'p3'];
    const utilizations = opts.utilizations ?? new Map();
    const splits: string[] = [];
    const splitExecutor = opts.splitExecutor ?? (async (partitionId: string) => {
      splits.push(partitionId);
    });

    const trigger = new PartitionSplitAutoTrigger(
      opts.config ?? {},
      () => [...partitions],
      (id) => utilizations.get(id) ?? 0,
      splitExecutor,
      { nowFn: opts.nowFn },
    );

    return { trigger, splits, partitions, utilizations };
  }

  it('does not split when no partitions are hot', async () => {
    const utilizations = new Map([['p1', 0.5], ['p2', 0.5], ['p3', 0.5]]);
    const { trigger } = createTrigger({ utilizations });
    const result = await trigger.evaluate();
    expect(result).toHaveLength(0);
  });

  it('does not split immediately when partition becomes hot (starts tracking)', async () => {
    const utilizations = new Map([['p1', 0.95], ['p2', 0.5]]);
    let now = 0;
    const { trigger, splits } = createTrigger({
      partitions: ['p1', 'p2'],
      utilizations,
      nowFn: () => now,
    });

    // First evaluation — starts tracking but should not split yet
    const result = await trigger.evaluate();
    expect(result).toHaveLength(0);
    expect(splits).toHaveLength(0);
    expect(trigger.getHotCount()).toBe(1);
  });

  it('splits after sustained hot duration exceeded', async () => {
    const utilizations = new Map([['p1', 0.95], ['p2', 0.5]]);
    let now = 0;
    const { trigger, splits } = createTrigger({
      partitions: ['p1', 'p2'],
      utilizations,
      nowFn: () => now,
    });

    // First check — starts tracking
    await trigger.evaluate();
    expect(splits).toHaveLength(0);

    // Advance time past the sustained duration (5 minutes)
    now = FIVE_MINUTES + 1000;
    const result = await trigger.evaluate();
    expect(result).toHaveLength(1);
    expect(result[0]).toBe('p1');
    expect(splits).toHaveLength(1);
    expect(splits[0]).toBe('p1');
  });

  it('resets tracking when partition drops below threshold', async () => {
    const utilizations = new Map([['p1', 0.95], ['p2', 0.5]]);
    let now = 0;
    const { trigger } = createTrigger({
      partitions: ['p1', 'p2'],
      utilizations,
      nowFn: () => now,
    });

    // First check — starts tracking
    await trigger.evaluate();
    expect(trigger.getHotCount()).toBe(1);

    // Partition cools down
    utilizations.set('p1', 0.5);
    now = 2 * 60 * 1000;
    await trigger.evaluate();
    expect(trigger.getHotCount()).toBe(0);
  });

  it('respects cooldown (no re-split within cooldownMs)', async () => {
    const utilizations = new Map([['p1', 0.95]]);
    let now = 0;
    const { trigger, splits } = createTrigger({
      partitions: ['p1'],
      utilizations,
      config: { sustainedDurationMs: 1000, cooldownMs: 10000 },
      nowFn: () => now,
    });

    // Start tracking
    await trigger.evaluate();
    now = 2000;
    // Trigger first split
    await trigger.evaluate();
    expect(splits).toHaveLength(1);

    // Partition is still hot — should start tracking again
    now = 3000;
    await trigger.evaluate();
    // Enough sustained duration, but cooldown has not expired
    now = 5000;
    const result = await trigger.evaluate();
    expect(result).toHaveLength(0);
    expect(splits).toHaveLength(1);

    // Now cooldown expires (at now=12000, which is 10000 after split at now=2000)
    // The partition has been tracked as hot since now=3000, sustained duration is met,
    // and cooldown is now expired, so it should split immediately.
    now = 12001;
    const result2 = await trigger.evaluate();
    expect(result2).toHaveLength(1);
    expect(splits).toHaveLength(2);
  });

  it('only one split per evaluation cycle (even with multiple hot partitions)', async () => {
    const utilizations = new Map([['p1', 0.95], ['p2', 0.95], ['p3', 0.95]]);
    let now = 0;
    const { trigger, splits } = createTrigger({
      partitions: ['p1', 'p2', 'p3'],
      utilizations,
      nowFn: () => now,
    });

    // Start tracking
    await trigger.evaluate();
    expect(trigger.getHotCount()).toBe(3);

    // Advance past sustained duration
    now = FIVE_MINUTES + 1000;
    const result = await trigger.evaluate();
    // Only one split per cycle
    expect(result).toHaveLength(1);
    expect(splits).toHaveLength(1);
  });

  it('start/stop/isRunning lifecycle', () => {
    const { trigger } = createTrigger({});
    expect(trigger.isRunning()).toBe(false);
    trigger.start();
    expect(trigger.isRunning()).toBe(true);
    trigger.stop();
    expect(trigger.isRunning()).toBe(false);
  });

  it('start is idempotent', () => {
    const { trigger } = createTrigger({});
    trigger.start();
    trigger.start(); // Should not throw or create duplicate timers
    expect(trigger.isRunning()).toBe(true);
    trigger.stop();
  });

  it('cleans up stale tracked entries when partition disappears', async () => {
    const partitions = ['p1', 'p2', 'p3'];
    const utilizations = new Map([['p1', 0.95], ['p2', 0.95], ['p3', 0.95]]);
    let now = 0;

    const trigger = new PartitionSplitAutoTrigger(
      {},
      () => [...partitions],
      (id) => utilizations.get(id) ?? 0,
      async () => {},
      { nowFn: () => now },
    );

    // Start tracking — all three hot
    await trigger.evaluate();
    expect(trigger.getHotCount()).toBe(3);

    // Remove p2 from the partition list
    partitions.splice(1, 1); // Now ['p1', 'p3']

    now = 5000;
    await trigger.evaluate();
    // p2 should be cleaned up
    expect(trigger.getHotCount()).toBe(2);
  });

  it('calls splitExecutor with correct partition ID', async () => {
    const utilizations = new Map([['alpha', 0.99]]);
    let now = 0;
    const executedIds: string[] = [];

    const trigger = new PartitionSplitAutoTrigger(
      { sustainedDurationMs: 1000 },
      () => ['alpha'],
      (id) => utilizations.get(id) ?? 0,
      async (partitionId) => { executedIds.push(partitionId); },
      { nowFn: () => now },
    );

    await trigger.evaluate();
    now = 2000;
    await trigger.evaluate();

    expect(executedIds).toHaveLength(1);
    expect(executedIds[0]).toBe('alpha');
  });

  it('handles splitExecutor failure gracefully (rejects promise)', async () => {
    const utilizations = new Map([['p1', 0.95]]);
    let now = 0;

    const trigger = new PartitionSplitAutoTrigger(
      { sustainedDurationMs: 1000 },
      () => ['p1'],
      (id) => utilizations.get(id) ?? 0,
      async () => { throw new Error('split failed'); },
      { nowFn: () => now },
    );

    await trigger.evaluate();
    now = 2000;

    // Should propagate the error
    await expect(trigger.evaluate()).rejects.toThrow('split failed');
  });

  it('getHotCount returns correct count', async () => {
    const utilizations = new Map([['p1', 0.95], ['p2', 0.5], ['p3', 0.92]]);
    const { trigger } = createTrigger({
      partitions: ['p1', 'p2', 'p3'],
      utilizations,
    });

    expect(trigger.getHotCount()).toBe(0);
    await trigger.evaluate();
    expect(trigger.getHotCount()).toBe(2); // p1 and p3 are hot
  });

  it('custom config values are respected', async () => {
    const utilizations = new Map([['p1', 0.80]]);
    let now = 0;
    const { trigger, splits } = createTrigger({
      partitions: ['p1'],
      utilizations,
      config: {
        hotThreshold: 0.75,
        sustainedDurationMs: 2000,
        cooldownMs: 3000,
      },
      nowFn: () => now,
    });

    // 0.80 >= 0.75 threshold, so it should be tracked
    await trigger.evaluate();
    expect(trigger.getHotCount()).toBe(1);

    // Not enough time yet (only 1s vs 2s threshold)
    now = 1000;
    await trigger.evaluate();
    expect(splits).toHaveLength(0);

    // Past 2s threshold
    now = 3000;
    await trigger.evaluate();
    expect(splits).toHaveLength(1);
  });

  it('oldest hot partition gets split first (deterministic ordering)', async () => {
    const utilizations = new Map<string, number>();
    let now = 0;
    const splits: string[] = [];

    const partitions = ['p1', 'p2', 'p3'];

    const trigger = new PartitionSplitAutoTrigger(
      { sustainedDurationMs: 5000 },
      () => [...partitions],
      (id) => utilizations.get(id) ?? 0,
      async (partitionId) => { splits.push(partitionId); },
      { nowFn: () => now },
    );

    // At t=0, p2 becomes hot
    utilizations.set('p1', 0.5);
    utilizations.set('p2', 0.95);
    utilizations.set('p3', 0.5);
    await trigger.evaluate();

    // At t=2000, p3 also becomes hot
    now = 2000;
    utilizations.set('p3', 0.95);
    await trigger.evaluate();

    // At t=6000, p2 has been hot for 6s (>=5s), p3 only 4s
    // Only p2 should be eligible and split
    now = 6000;
    const result = await trigger.evaluate();
    expect(result).toHaveLength(1);
    expect(result[0]).toBe('p2'); // oldest hot partition
    expect(splits[0]).toBe('p2');
  });
});
