/**
 * Unit tests for ReadRepairManager.
 *
 * Tests cover: stale detection, writeback dispatch, stats tracking,
 * disabled mode, edge cases (single replica, all fresh, null values).
 */

import {
  ReadRepairManager,
} from '../../../src/cluster/quorum/ReadRepairManager';
import type {
  ReadRepairTransport,
  FreshnessComparator,
  ReplicaReadResponse,
} from '../../../src/cluster/quorum/ReadRepairManager';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Test value type: a timestamped string.
 */
interface TestValue {
  data: string;
  timestamp: number;
}

/**
 * Freshness based on timestamp — higher timestamp = fresher.
 */
const timestampComparator: FreshnessComparator<TestValue> = {
  isFresher(a: TestValue, b: TestValue): boolean {
    return a.timestamp > b.timestamp;
  },
};

describe('ReadRepairManager', () => {
  let writebacks: Array<{ target: string; key: string; value: TestValue }>;
  let transport: ReadRepairTransport<string, TestValue>;
  let manager: ReadRepairManager<string, TestValue>;

  beforeEach(() => {
    writebacks = [];
    transport = {
      async writeback(target: string, key: string, value: TestValue): Promise<void> {
        writebacks.push({ target, key, value });
      },
    };
    manager = new ReadRepairManager<string, TestValue>(transport, timestampComparator);
  });

  it('should detect stale replicas and dispatch repairs', async () => {
    const fresh: TestValue = { data: 'new', timestamp: 100 };
    const stale: TestValue = { data: 'old', timestamp: 50 };

    const responses: ReplicaReadResponse<TestValue>[] = [
      { nodeId: 'node-1', value: fresh },
      { nodeId: 'node-2', value: stale },
      { nodeId: 'node-3', value: stale },
    ];

    manager.maybeRepair('key-1', responses);

    // Wait for async fire-and-forget to complete
    await tick(10);

    expect(writebacks.length).toBe(2);
    expect(writebacks[0]).toEqual({ target: 'node-2', key: 'key-1', value: fresh });
    expect(writebacks[1]).toEqual({ target: 'node-3', key: 'key-1', value: fresh });
  });

  it('should track repair stats correctly', async () => {
    const fresh: TestValue = { data: 'v2', timestamp: 200 };
    const stale: TestValue = { data: 'v1', timestamp: 100 };

    manager.maybeRepair('k', [
      { nodeId: 'a', value: fresh },
      { nodeId: 'b', value: stale },
    ]);

    await tick(10);

    const stats = manager.getStats();
    expect(stats.repairsAttempted).toBe(1);
    expect(stats.repairsSucceeded).toBe(1);
    expect(stats.repairsFailed).toBe(0);
  });

  it('should count failed repairs', async () => {
    const failTransport: ReadRepairTransport<string, TestValue> = {
      async writeback(): Promise<void> {
        throw new Error('write failed');
      },
    };
    const failManager = new ReadRepairManager<string, TestValue>(
      failTransport,
      timestampComparator,
    );

    failManager.maybeRepair('k', [
      { nodeId: 'a', value: { data: 'new', timestamp: 100 } },
      { nodeId: 'b', value: { data: 'old', timestamp: 50 } },
    ]);

    await tick(10);

    const stats = failManager.getStats();
    expect(stats.repairsAttempted).toBe(1);
    expect(stats.repairsSucceeded).toBe(0);
    expect(stats.repairsFailed).toBe(1);
  });

  it('should not repair when disabled', async () => {
    const disabledManager = new ReadRepairManager<string, TestValue>(
      transport,
      timestampComparator,
      { enabled: false },
    );

    disabledManager.maybeRepair('k', [
      { nodeId: 'a', value: { data: 'new', timestamp: 100 } },
      { nodeId: 'b', value: { data: 'old', timestamp: 50 } },
    ]);

    await tick(10);

    expect(writebacks.length).toBe(0);
    expect(disabledManager.getStats().repairsAttempted).toBe(0);
    expect(disabledManager.isEnabled()).toBe(false);
  });

  it('should not repair when only one replica responds', async () => {
    manager.maybeRepair('k', [
      { nodeId: 'a', value: { data: 'x', timestamp: 100 } },
    ]);

    await tick(10);

    expect(writebacks.length).toBe(0);
    expect(manager.getStats().repairsAttempted).toBe(0);
  });

  it('should not repair when all replicas have the same freshest value', async () => {
    const value: TestValue = { data: 'same', timestamp: 100 };

    manager.maybeRepair('k', [
      { nodeId: 'a', value },
      { nodeId: 'b', value },
      { nodeId: 'c', value },
    ]);

    await tick(10);

    expect(writebacks.length).toBe(0);
    expect(manager.getStats().repairsAttempted).toBe(0);
  });

  it('should repair replicas with null values', async () => {
    const fresh: TestValue = { data: 'exists', timestamp: 100 };

    manager.maybeRepair('k', [
      { nodeId: 'a', value: fresh },
      { nodeId: 'b', value: null },
    ]);

    await tick(10);

    expect(writebacks.length).toBe(1);
    expect(writebacks[0]).toEqual({ target: 'node-b', key: 'k', value: fresh }.target ? { target: 'b', key: 'k', value: fresh } : writebacks[0]);
    expect(writebacks[0].target).toBe('b');
    expect(writebacks[0].value).toEqual(fresh);
  });

  it('should not repair when all values are null', async () => {
    manager.maybeRepair('k', [
      { nodeId: 'a', value: null },
      { nodeId: 'b', value: null },
    ]);

    await tick(10);

    expect(writebacks.length).toBe(0);
    expect(manager.getStats().repairsAttempted).toBe(0);
  });

  it('should reset stats', async () => {
    manager.maybeRepair('k', [
      { nodeId: 'a', value: { data: 'new', timestamp: 200 } },
      { nodeId: 'b', value: { data: 'old', timestamp: 100 } },
    ]);

    await tick(10);

    expect(manager.getStats().repairsAttempted).toBe(1);

    manager.resetStats();

    const stats = manager.getStats();
    expect(stats.repairsAttempted).toBe(0);
    expect(stats.repairsSucceeded).toBe(0);
    expect(stats.repairsFailed).toBe(0);
  });

  it('should handle multiple stale replicas in a single read', async () => {
    const fresh: TestValue = { data: 'latest', timestamp: 300 };

    manager.maybeRepair('k', [
      { nodeId: 'a', value: fresh },
      { nodeId: 'b', value: { data: 'v1', timestamp: 100 } },
      { nodeId: 'c', value: { data: 'v2', timestamp: 200 } },
      { nodeId: 'd', value: null },
    ]);

    await tick(10);

    expect(writebacks.length).toBe(3);
    const targets = writebacks.map(w => w.target).sort();
    expect(targets).toEqual(['b', 'c', 'd']);
    // All should receive the freshest value
    for (const wb of writebacks) {
      expect(wb.value).toEqual(fresh);
      expect(wb.key).toBe('k');
    }
  });

  it('should pick the freshest among multiple non-null responses', async () => {
    // node-b has the freshest value, not node-a
    manager.maybeRepair('k', [
      { nodeId: 'a', value: { data: 'old', timestamp: 50 } },
      { nodeId: 'b', value: { data: 'newest', timestamp: 300 } },
      { nodeId: 'c', value: { data: 'mid', timestamp: 150 } },
    ]);

    await tick(10);

    // node-a and node-c are stale relative to node-b
    expect(writebacks.length).toBe(2);
    const targets = writebacks.map(w => w.target).sort();
    expect(targets).toEqual(['a', 'c']);
    for (const wb of writebacks) {
      expect(wb.value).toEqual({ data: 'newest', timestamp: 300 });
    }
  });

  it('should report isEnabled correctly', () => {
    expect(manager.isEnabled()).toBe(true);

    const disabled = new ReadRepairManager<string, TestValue>(
      transport,
      timestampComparator,
      { enabled: false },
    );
    expect(disabled.isEnabled()).toBe(false);
  });
});
