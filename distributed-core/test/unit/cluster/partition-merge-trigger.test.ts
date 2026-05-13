import {
  PartitionMergeAutoTrigger,
  PartitionMergeAutoTriggerConfig,
} from '../../../src/cluster/partition/PartitionMergeAutoTrigger';

describe('PartitionMergeAutoTrigger', () => {
  const FIFTEEN_MINUTES = 15 * 60 * 1000;

  function createTrigger(opts: {
    partitions?: string[];
    utilizations?: Map<string, number>;
    config?: PartitionMergeAutoTriggerConfig;
    nowFn?: () => number;
    mergeExecutor?: (a: string, b: string) => Promise<void>;
  }) {
    const partitions = opts.partitions ?? ['p1', 'p2', 'p3'];
    const utilizations = opts.utilizations ?? new Map();
    const merges: Array<{ a: string; b: string }> = [];
    const mergeExecutor = opts.mergeExecutor ?? (async (a: string, b: string) => {
      merges.push({ a, b });
      // Remove both from partition list and add merged
      const idx1 = partitions.indexOf(a);
      if (idx1 >= 0) partitions.splice(idx1, 1);
      const idx2 = partitions.indexOf(b);
      if (idx2 >= 0) partitions.splice(idx2, 1);
      partitions.push(`${a}+${b}`);
      partitions.sort();
    });

    const trigger = new PartitionMergeAutoTrigger(
      opts.config ?? {},
      () => [...partitions],
      (id) => utilizations.get(id) ?? 0,
      mergeExecutor,
      { nowFn: opts.nowFn },
    );

    return { trigger, merges, partitions, utilizations };
  }

  it('does not merge when only one partition exists', async () => {
    const { trigger } = createTrigger({ partitions: ['p1'] });
    const result = await trigger.evaluateAndMerge();
    expect(result).toHaveLength(0);
  });

  it('does not merge when utilization is above threshold', async () => {
    const utilizations = new Map([['p1', 0.5], ['p2', 0.5]]);
    const { trigger } = createTrigger({ partitions: ['p1', 'p2'], utilizations });
    const result = await trigger.evaluateAndMerge();
    expect(result).toHaveLength(0);
  });

  it('does not merge immediately when both below threshold', async () => {
    const utilizations = new Map([['p1', 0.1], ['p2', 0.1]]);
    let now = 0;
    const { trigger } = createTrigger({
      partitions: ['p1', 'p2'],
      utilizations,
      nowFn: () => now,
    });

    // First evaluation — starts tracking but should not merge yet
    const result = await trigger.evaluateAndMerge();
    expect(result).toHaveLength(0);
    expect(trigger.getPendingCount()).toBe(1);
  });

  it('merges after sustained duration is exceeded', async () => {
    const utilizations = new Map([['p1', 0.1], ['p2', 0.1]]);
    let now = 0;
    const { trigger, merges } = createTrigger({
      partitions: ['p1', 'p2'],
      utilizations,
      nowFn: () => now,
    });

    // First check — starts tracking
    await trigger.evaluateAndMerge();
    expect(merges).toHaveLength(0);

    // Advance time past the sustained duration (15 minutes)
    now = FIFTEEN_MINUTES + 1000;
    const result = await trigger.evaluateAndMerge();
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ partitionA: 'p1', partitionB: 'p2' });
    expect(merges).toHaveLength(1);
  });

  it('resets pending when one partition recovers', async () => {
    const utilizations = new Map([['p1', 0.1], ['p2', 0.1]]);
    let now = 0;
    const { trigger } = createTrigger({
      partitions: ['p1', 'p2'],
      utilizations,
      nowFn: () => now,
    });

    // First check — starts tracking
    await trigger.evaluateAndMerge();
    expect(trigger.getPendingCount()).toBe(1);

    // Partition recovers
    utilizations.set('p1', 0.5);
    now = 5 * 60 * 1000; // 5 minutes later
    await trigger.evaluateAndMerge();
    expect(trigger.getPendingCount()).toBe(0);
  });

  it('respects custom utilization threshold', async () => {
    const utilizations = new Map([['p1', 0.15], ['p2', 0.15]]);
    let now = 0;
    const { trigger } = createTrigger({
      partitions: ['p1', 'p2'],
      utilizations,
      config: { utilizationThreshold: 0.10 },
      nowFn: () => now,
    });

    // 0.15 > 0.10 threshold, so no pending merge
    await trigger.evaluateAndMerge();
    expect(trigger.getPendingCount()).toBe(0);
  });

  it('respects custom sustained duration', async () => {
    const utilizations = new Map([['p1', 0.05], ['p2', 0.05]]);
    let now = 0;
    const { trigger, merges } = createTrigger({
      partitions: ['p1', 'p2'],
      utilizations,
      config: { sustainedDurationMs: 5000 },
      nowFn: () => now,
    });

    // Start tracking
    await trigger.evaluateAndMerge();
    expect(merges).toHaveLength(0);

    // 3 seconds later — not enough
    now = 3000;
    await trigger.evaluateAndMerge();
    expect(merges).toHaveLength(0);

    // 6 seconds total — past 5s threshold
    now = 6000;
    await trigger.evaluateAndMerge();
    expect(merges).toHaveLength(1);
  });

  it('only merges one pair per cycle', async () => {
    const utilizations = new Map([['p1', 0.05], ['p2', 0.05], ['p3', 0.05]]);
    let now = 0;
    const { trigger, merges } = createTrigger({
      partitions: ['p1', 'p2', 'p3'],
      utilizations,
      nowFn: () => now,
    });

    // Start tracking
    await trigger.evaluateAndMerge();
    expect(trigger.getPendingCount()).toBe(2); // p1|p2 and p2|p3

    // Advance past sustained duration
    now = FIFTEEN_MINUTES + 1000;
    const result = await trigger.evaluateAndMerge();
    // Only one merge per cycle
    expect(result).toHaveLength(1);
    expect(merges).toHaveLength(1);
  });

  it('start/stop controls the evaluation loop', () => {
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

  it('cleans up stale pending entries when partitions are removed', async () => {
    const partitions = ['p1', 'p2', 'p3'];
    const utilizations = new Map([['p1', 0.05], ['p2', 0.05], ['p3', 0.05]]);
    let now = 0;

    const trigger = new PartitionMergeAutoTrigger(
      {},
      () => [...partitions],
      (id) => utilizations.get(id) ?? 0,
      async () => {},
      { nowFn: () => now },
    );

    // Start tracking — creates entries for p1|p2 and p2|p3
    await trigger.evaluateAndMerge();
    expect(trigger.getPendingCount()).toBe(2);

    // Remove p2 from the partition list
    partitions.splice(1, 1); // Now ['p1', 'p3']

    now = 5000;
    await trigger.evaluateAndMerge();
    // p1|p2 and p2|p3 should be cleaned up; p1|p3 is the new pair
    expect(trigger.getPendingCount()).toBe(1);
  });

  it('calls mergeExecutor with correct partition IDs', async () => {
    const utilizations = new Map([['alpha', 0.01], ['beta', 0.02]]);
    let now = 0;
    const executedPairs: Array<[string, string]> = [];

    const trigger = new PartitionMergeAutoTrigger(
      { sustainedDurationMs: 1000 },
      () => ['alpha', 'beta'],
      (id) => utilizations.get(id) ?? 0,
      async (a, b) => { executedPairs.push([a, b]); },
      { nowFn: () => now },
    );

    await trigger.evaluateAndMerge();
    now = 2000;
    await trigger.evaluateAndMerge();

    expect(executedPairs).toHaveLength(1);
    expect(executedPairs[0]).toEqual(['alpha', 'beta']);
  });

  it('handles merge executor failure gracefully', async () => {
    const utilizations = new Map([['p1', 0.01], ['p2', 0.01]]);
    let now = 0;

    const trigger = new PartitionMergeAutoTrigger(
      { sustainedDurationMs: 1000 },
      () => ['p1', 'p2'],
      (id) => utilizations.get(id) ?? 0,
      async () => { throw new Error('merge failed'); },
      { nowFn: () => now },
    );

    await trigger.evaluateAndMerge();
    now = 2000;

    // Should propagate the error
    await expect(trigger.evaluateAndMerge()).rejects.toThrow('merge failed');
  });

  it('getPendingCount returns 0 initially', () => {
    const { trigger } = createTrigger({});
    expect(trigger.getPendingCount()).toBe(0);
  });
});
