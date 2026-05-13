/**
 * Unit tests for `ConsistentHashRing`.
 *
 * No network or external state — all methods are pure with respect to
 * the in-memory ring.
 *
 * Covers:
 *   - getNode(): empty ring, single node, wrap-around
 *   - getNodes(): empty ring, count > unique nodes, de-duplication
 *   - addNode() / removeNode(): adds/removes virtual nodes
 *   - rebuild(): only includes ALIVE members
 *   - getAllNodes(): returns unique node IDs
 *   - getStats(): reflects virtual-node counts
 *   - clearHashCache(): does not throw, hash still works after clear
 */

import { ConsistentHashRing } from '../../../src/routing/ConsistentHashRing';
import type { MembershipEntry } from '../../../src/cluster/types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMember(id: string, alive = true): MembershipEntry {
  return {
    id,
    status: alive ? 'ALIVE' : 'DEAD',
    lastSeen: Date.now(),
    version: 1,
    lastUpdated: Date.now(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ConsistentHashRing', () => {
  // ─── getNode ────────────────────────────────────────────────────────────

  describe('getNode()', () => {
    it('returns null on an empty ring', () => {
      const ring = new ConsistentHashRing();
      expect(ring.getNode('any-key')).toBeNull();
    });

    it('always returns the single node when only one is present', () => {
      const ring = new ConsistentHashRing(10);
      ring.addNode('n1');
      expect(ring.getNode('hello')).toBe('n1');
      expect(ring.getNode('world')).toBe('n1');
    });

    it('is deterministic — same key maps to the same node', () => {
      const ring = new ConsistentHashRing(50);
      ring.addNode('na');
      ring.addNode('nb');
      const first = ring.getNode('stable-key');
      expect(ring.getNode('stable-key')).toBe(first);
    });

    it('returns null after the only node is removed', () => {
      const ring = new ConsistentHashRing(10);
      ring.addNode('n1');
      ring.removeNode('n1');
      expect(ring.getNode('key')).toBeNull();
    });
  });

  // ─── getNodes ───────────────────────────────────────────────────────────

  describe('getNodes()', () => {
    it('returns [] on an empty ring', () => {
      const ring = new ConsistentHashRing();
      expect(ring.getNodes('k', 3)).toEqual([]);
    });

    it('returns [] when count is 0', () => {
      const ring = new ConsistentHashRing(10);
      ring.addNode('n1');
      expect(ring.getNodes('k', 0)).toEqual([]);
    });

    it('returns up to count unique nodes', () => {
      const ring = new ConsistentHashRing(50);
      ring.addNode('n1');
      ring.addNode('n2');
      ring.addNode('n3');
      const nodes = ring.getNodes('key', 2);
      expect(nodes).toHaveLength(2);
      expect(new Set(nodes).size).toBe(2); // all distinct
    });

    it('never returns more nodes than unique nodes in the ring', () => {
      const ring = new ConsistentHashRing(10);
      ring.addNode('n1');
      ring.addNode('n2');
      // ask for 10 but only 2 unique nodes exist
      const nodes = ring.getNodes('key', 10);
      expect(nodes.length).toBeLessThanOrEqual(2);
      expect(new Set(nodes).size).toBe(nodes.length);
    });
  });

  // ─── addNode / removeNode ───────────────────────────────────────────────

  describe('addNode() / removeNode()', () => {
    it('addNode adds virtualNodesPerNode virtual entries', () => {
      const ring = new ConsistentHashRing(5);
      ring.addNode('n1');
      expect(ring.getStats().totalVirtualNodes).toBe(5);
    });

    it('removeNode removes all virtual entries for that node', () => {
      const ring = new ConsistentHashRing(5);
      ring.addNode('n1');
      ring.addNode('n2');
      ring.removeNode('n1');
      expect(ring.getAllNodes()).toEqual(['n2']);
      expect(ring.getStats().totalVirtualNodes).toBe(5);
    });

    it('removeNode on unknown node is a no-op', () => {
      const ring = new ConsistentHashRing(5);
      ring.addNode('n1');
      expect(() => ring.removeNode('missing')).not.toThrow();
      expect(ring.getAllNodes()).toEqual(['n1']);
    });
  });

  // ─── rebuild ────────────────────────────────────────────────────────────

  describe('rebuild()', () => {
    it('only adds ALIVE members', () => {
      const ring = new ConsistentHashRing(10);
      ring.rebuild([
        makeMember('alive-1', true),
        makeMember('dead-2', false),
        makeMember('alive-3', true),
      ]);
      const nodes = ring.getAllNodes();
      expect(nodes).toContain('alive-1');
      expect(nodes).toContain('alive-3');
      expect(nodes).not.toContain('dead-2');
    });

    it('clears the previous ring contents', () => {
      const ring = new ConsistentHashRing(10);
      ring.addNode('old-node');
      ring.rebuild([makeMember('new-node', true)]);
      expect(ring.getAllNodes()).toEqual(['new-node']);
    });

    it('produces an empty ring when all members are dead', () => {
      const ring = new ConsistentHashRing(10);
      ring.rebuild([makeMember('n1', false), makeMember('n2', false)]);
      expect(ring.getAllNodes()).toEqual([]);
    });
  });

  // ─── getAllNodes ─────────────────────────────────────────────────────────

  describe('getAllNodes()', () => {
    it('returns unique node IDs even with many virtual nodes', () => {
      const ring = new ConsistentHashRing(100);
      ring.addNode('na');
      ring.addNode('nb');
      const nodes = ring.getAllNodes();
      expect(nodes.sort()).toEqual(['na', 'nb']);
    });

    it('returns [] on an empty ring', () => {
      expect(new ConsistentHashRing().getAllNodes()).toEqual([]);
    });
  });

  // ─── getStats ───────────────────────────────────────────────────────────

  describe('getStats()', () => {
    it('returns zeros on an empty ring', () => {
      const stats = new ConsistentHashRing().getStats();
      expect(stats.totalVirtualNodes).toBe(0);
      expect(stats.uniqueNodes).toBe(0);
      expect(stats.averageVirtualNodes).toBe(0);
    });

    it('averageVirtualNodes equals virtualNodesPerNode for a single node', () => {
      const ring = new ConsistentHashRing(20);
      ring.addNode('n1');
      const stats = ring.getStats();
      expect(stats.averageVirtualNodes).toBe(20);
    });
  });

  // ─── clearHashCache ──────────────────────────────────────────────────────

  describe('clearHashCache()', () => {
    it('does not throw on an empty ring', () => {
      expect(() => new ConsistentHashRing().clearHashCache()).not.toThrow();
    });

    it('hash results are the same before and after clearing the cache', () => {
      const ring = new ConsistentHashRing(20);
      ring.addNode('n1');
      ring.addNode('n2');
      const before = ring.getNode('hot-key');
      ring.clearHashCache();
      const after = ring.getNode('hot-key');
      expect(after).toBe(before);
    });
  });
});
