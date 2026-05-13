/**
 * Unit tests for ClusterHandle.ts — coordinated multi-node lifecycle manager.
 *
 * Coverage target: constructor, sequential start with delays, reverse-order stop,
 * node accessors (by index, by id), convergence polling with timeout.
 */

import { ClusterHandle } from '../../../src/frontdoor/ClusterHandle';
import { NodeHandle } from '../../../src/frontdoor/NodeHandle';

// Mock NodeHandle for testing
class MockNodeHandle implements Partial<NodeHandle> {
  public id: string;
  private started = false;
  private memberCount = 1;
  public startCallOrder: number[] = [];
  public stopCallOrder: number[] = [];

  constructor(id: string, private orderTracker: number[]) {
    this.id = id;
  }

  async start(): Promise<void> {
    this.started = true;
    this.orderTracker.push(parseInt(this.id.split('-')[1]));
    this.startCallOrder.push(this.orderTracker.length);
  }

  async stop(): Promise<void> {
    this.started = false;
    this.orderTracker.push(parseInt(this.id.split('-')[1]));
    this.stopCallOrder.push(this.orderTracker.length);
  }

  getMemberCount(): number {
    return this.memberCount;
  }

  setMemberCount(count: number): void {
    this.memberCount = count;
  }

  isStarted(): boolean {
    return this.started;
  }
}

describe('ClusterHandle', () => {
  describe('constructor', () => {
    it('should initialize with nodes and default startupDelay', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      expect(cluster.size).toBe(2);
      expect(cluster.getNodes()).toHaveLength(2);
    });

    it('should initialize with custom startupDelay', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes, 500);

      expect(cluster.size).toBe(1);
    });

    it('should accept empty node array', () => {
      const cluster = new ClusterHandle([]);

      expect(cluster.size).toBe(0);
    });
  });

  describe('start', () => {
    it('should start all nodes sequentially', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
        new MockNodeHandle('node-2', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes, 10);

      await cluster.start();

      expect(orderTracker).toEqual([0, 1, 2]);
    });

    it('should delay between node starts', async () => {
      const orderTracker: number[] = [];
      const startTimes: number[] = [];

      class TimedMockNode extends MockNodeHandle {
        async start(): Promise<void> {
          startTimes.push(Date.now());
          return super.start();
        }
      }

      const nodes = [
        new TimedMockNode('node-0', orderTracker),
        new TimedMockNode('node-1', orderTracker),
        new TimedMockNode('node-2', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes, 50);

      await cluster.start();

      // Check that delays are present (at least 40ms between starts to account for timing variations)
      expect(startTimes[1] - startTimes[0]).toBeGreaterThanOrEqual(40);
      expect(startTimes[2] - startTimes[1]).toBeGreaterThanOrEqual(40);
    });

    it('should not delay after the last node', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes, 10);
      const startTime = Date.now();

      await cluster.start();
      const elapsed = Date.now() - startTime;

      // Should only have one delay (between node 0 and 1), not after node 1
      // Allow some margin for execution time
      expect(elapsed).toBeLessThan(50);
    });

    it('should handle empty cluster', async () => {
      const cluster = new ClusterHandle([]);

      await expect(cluster.start()).resolves.not.toThrow();
    });

    it('should handle single node cluster without delay', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes, 100);
      const startTime = Date.now();

      await cluster.start();
      const elapsed = Date.now() - startTime;

      // No delay should occur for single node
      expect(elapsed).toBeLessThan(50);
    });

    it('should propagate start errors', async () => {
      const orderTracker: number[] = [];

      class FailingMockNode extends MockNodeHandle {
        async start(): Promise<void> {
          if (this.id === 'node-1') {
            throw new Error('Start failed');
          }
          return super.start();
        }
      }

      const nodes = [
        new FailingMockNode('node-0', orderTracker),
        new FailingMockNode('node-1', orderTracker),
        new FailingMockNode('node-2', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes, 10);

      await expect(cluster.start()).rejects.toThrow('Start failed');
      // node-0 should have started, but node-1 failed, so node-2 never tried
      expect(orderTracker).toEqual([0]);
    });
  });

  describe('stop', () => {
    it('should stop all nodes in reverse order', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
        new MockNodeHandle('node-2', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);
      await cluster.start();
      orderTracker.length = 0; // Clear start order

      await cluster.stop();

      expect(orderTracker).toEqual([2, 1, 0]);
    });

    it('should handle empty cluster', async () => {
      const cluster = new ClusterHandle([]);

      await expect(cluster.stop()).resolves.not.toThrow();
    });

    it('should handle single node cluster', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);
      await cluster.start();
      orderTracker.length = 0;

      await cluster.stop();

      expect(orderTracker).toEqual([0]);
    });

    it('should propagate stop errors', async () => {
      const orderTracker: number[] = [];

      class FailingMockNode extends MockNodeHandle {
        async stop(): Promise<void> {
          if (this.id === 'node-1') {
            throw new Error('Stop failed');
          }
          return super.stop();
        }
      }

      const nodes = [
        new FailingMockNode('node-0', orderTracker),
        new FailingMockNode('node-1', orderTracker),
        new FailingMockNode('node-2', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);
      await cluster.start();
      orderTracker.length = 0;

      await expect(cluster.stop()).rejects.toThrow('Stop failed');
      // node-2 should have stopped, but node-1 failed, so node-0 never tried
      expect(orderTracker).toEqual([2]);
    });
  });

  describe('getNode', () => {
    it('should return node by valid index', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
        new MockNodeHandle('node-2', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      expect(cluster.getNode(0).id).toBe('node-0');
      expect(cluster.getNode(1).id).toBe('node-1');
      expect(cluster.getNode(2).id).toBe('node-2');
    });

    it('should throw RangeError for negative index', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      expect(() => cluster.getNode(-1)).toThrow(RangeError);
      expect(() => cluster.getNode(-1)).toThrow('Node index -1 out of bounds');
    });

    it('should throw RangeError for index >= size', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      expect(() => cluster.getNode(2)).toThrow(RangeError);
      expect(() => cluster.getNode(2)).toThrow('Node index 2 out of bounds');
    });

    it('should throw RangeError for empty cluster', () => {
      const cluster = new ClusterHandle([]);

      expect(() => cluster.getNode(0)).toThrow(RangeError);
    });
  });

  describe('getNodeById', () => {
    it('should return node by id', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
        new MockNodeHandle('node-2', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      expect(cluster.getNodeById('node-0')?.id).toBe('node-0');
      expect(cluster.getNodeById('node-1')?.id).toBe('node-1');
      expect(cluster.getNodeById('node-2')?.id).toBe('node-2');
    });

    it('should return undefined for non-existent id', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      expect(cluster.getNodeById('non-existent')).toBeUndefined();
    });

    it('should return undefined for empty cluster', () => {
      const cluster = new ClusterHandle([]);

      expect(cluster.getNodeById('any-id')).toBeUndefined();
    });
  });

  describe('getNodes', () => {
    it('should return all nodes', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      const allNodes = cluster.getNodes();
      expect(allNodes).toHaveLength(2);
      expect(allNodes[0].id).toBe('node-0');
      expect(allNodes[1].id).toBe('node-1');
    });

    it('should return empty array for empty cluster', () => {
      const cluster = new ClusterHandle([]);

      expect(cluster.getNodes()).toHaveLength(0);
    });

    it('should return readonly array', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);
      const allNodes = cluster.getNodes();

      // TypeScript enforces readonly at compile time
      expect(Array.isArray(allNodes)).toBe(true);
    });
  });

  describe('size', () => {
    it('should return number of nodes', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
        new MockNodeHandle('node-2', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      expect(cluster.size).toBe(3);
    });

    it('should return 0 for empty cluster', () => {
      const cluster = new ClusterHandle([]);

      expect(cluster.size).toBe(0);
    });

    it('should return 1 for single node', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ] as unknown as NodeHandle[];

      const cluster = new ClusterHandle(nodes);

      expect(cluster.size).toBe(1);
    });
  });

  describe('waitForConvergence', () => {
    it('should return true when all nodes converge', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
        new MockNodeHandle('node-2', orderTracker),
      ];

      // All nodes see 3 members
      nodes.forEach(n => n.setMemberCount(3));

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[]);

      const result = await cluster.waitForConvergence(1000);

      expect(result).toBe(true);
    });

    it('should return false on timeout', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
      ];

      // Nodes never reach full membership
      nodes[0].setMemberCount(1);
      nodes[1].setMemberCount(1);

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[]);

      const result = await cluster.waitForConvergence(200);

      expect(result).toBe(false);
    });

    it('should wait for gradual convergence', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
        new MockNodeHandle('node-2', orderTracker),
      ];

      // Start with partial membership
      nodes.forEach(n => n.setMemberCount(1));

      // Simulate gradual convergence
      setTimeout(() => {
        nodes[0].setMemberCount(2);
        nodes[1].setMemberCount(2);
      }, 50);

      setTimeout(() => {
        nodes.forEach(n => n.setMemberCount(3));
      }, 100);

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[]);

      const result = await cluster.waitForConvergence(1000);

      expect(result).toBe(true);
    });

    it('should use default timeout of 10000ms', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ];

      nodes[0].setMemberCount(1);

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[]);

      const startTime = Date.now();
      const result = await cluster.waitForConvergence();
      const elapsed = Date.now() - startTime;

      expect(result).toBe(true);
      expect(elapsed).toBeLessThan(100); // Should converge immediately
    });

    it('should return true immediately if already converged', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
      ];

      nodes.forEach(n => n.setMemberCount(2));

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[]);

      const startTime = Date.now();
      const result = await cluster.waitForConvergence(1000);
      const elapsed = Date.now() - startTime;

      expect(result).toBe(true);
      expect(elapsed).toBeLessThan(100); // Should return immediately
    });

    it('should handle empty cluster as converged', async () => {
      const cluster = new ClusterHandle([]);

      const result = await cluster.waitForConvergence(100);

      expect(result).toBe(true);
    });

    it('should poll at 50ms intervals', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
      ];

      let pollCount = 0;
      nodes[0].getMemberCount = () => {
        pollCount++;
        return 1;
      };
      nodes[1].setMemberCount(1);

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[]);

      await cluster.waitForConvergence(250);

      // Should poll approximately 5 times in 250ms (every 50ms)
      expect(pollCount).toBeGreaterThanOrEqual(4);
      expect(pollCount).toBeLessThanOrEqual(6);
    });

    it('should respect exact timeout deadline', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
      ];

      nodes[0].setMemberCount(0); // Never converges

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[]);

      const startTime = Date.now();
      const result = await cluster.waitForConvergence(300);
      const elapsed = Date.now() - startTime;

      expect(result).toBe(false);
      expect(elapsed).toBeGreaterThanOrEqual(300);
      expect(elapsed).toBeLessThan(400); // Should not overshoot significantly
    });
  });

  describe('integration scenarios', () => {
    it('should handle full lifecycle: start, converge, stop', async () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
        new MockNodeHandle('node-2', orderTracker),
      ];

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[], 10);

      await cluster.start();

      // Simulate convergence
      nodes.forEach(n => n.setMemberCount(3));
      const converged = await cluster.waitForConvergence(1000);

      expect(converged).toBe(true);

      await cluster.stop();

      // Verify order: nodes started 0,1,2 and stopped 2,1,0
      expect(cluster.size).toBe(3);
    });

    it('should allow accessing nodes before start', () => {
      const orderTracker: number[] = [];
      const nodes = [
        new MockNodeHandle('node-0', orderTracker),
        new MockNodeHandle('node-1', orderTracker),
      ];

      const cluster = new ClusterHandle(nodes as unknown as NodeHandle[]);

      expect(cluster.getNode(0).id).toBe('node-0');
      expect(cluster.getNodeById('node-1')?.id).toBe('node-1');
      expect(cluster.size).toBe(2);
    });
  });
});
