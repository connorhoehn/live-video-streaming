/**
 * Unit tests for `ClusterRouting`.
 *
 * ClusterRouting has four routing strategies accessed via `getNodesForKey`.
 * Tests use a minimal mock context so we can control hash-ring responses
 * and membership lists deterministically.
 *
 * Covers:
 *   - context guard: methods throw when context is not set
 *   - getNodeForKey: delegates to hashRing.getNode
 *   - getReplicaNodes: delegates to hashRing.getNodes with default count
 *   - getNodesForKey (CONSISTENT_HASH): delegates to hashRing.getNodes
 *   - getNodesForKey (ROUND_ROBIN): returns all alive member IDs
 *   - getNodesForKey (RANDOM): returns replicationFactor members from alive set
 *   - getNodesForKey (LOCALITY_AWARE, preferLocalZone=true, enough local nodes): returns local zone only
 *   - getNodesForKey (LOCALITY_AWARE, preferLocalZone=false): falls back to hashRing
 *   - getNodesForKey (LOCALITY_AWARE, preferLocalZone=true, insufficient local nodes): falls back to hashRing
 */

import { ClusterRouting } from '../../../src/routing/ClusterRouting';
import type { IClusterManagerContext } from '../../../src/cluster/core/IClusterManagerContext';
import type { MembershipEntry } from '../../../src/cluster/types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function aliveEntry(id: string, zone?: string): MembershipEntry {
  return {
    id,
    status: 'ALIVE',
    address: `${id}.example.com`,
    port: 9000,
    version: 1,
    lastSeen: Date.now(),
    lastUpdated: Date.now(),
    metadata: zone ? { zone } : {},
  } as MembershipEntry;
}

function makeContext({
  nodes = ['n1', 'n2', 'n3'],
  aliveEntries,
  localZone,
  hashRingGetNode = (key: string) => nodes[0] ?? null,
  hashRingGetNodes = (key: string, count: number) => nodes.slice(0, count),
}: {
  nodes?: string[];
  aliveEntries?: MembershipEntry[];
  localZone?: string;
  hashRingGetNode?: (key: string) => string | null;
  hashRingGetNodes?: (key: string, count: number) => string[];
} = {}): IClusterManagerContext {
  const alive = aliveEntries ?? nodes.map((id) => aliveEntry(id));
  return {
    hashRing: {
      getNode: hashRingGetNode,
      getNodes: hashRingGetNodes,
    },
    membership: {
      getAllMembers: () => alive,
    },
    getLocalNodeInfo: () => ({
      id: 'local-node',
      status: 'ALIVE',
      metadata: localZone ? { zone: localZone } : {},
    }),
  } as unknown as IClusterManagerContext;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ClusterRouting', () => {
  let cr: ClusterRouting;

  beforeEach(() => {
    cr = new ClusterRouting();
  });

  // ─── context guard ─────────────────────────────────────────────────────────

  describe('context guard', () => {
    it('getNodeForKey throws when context is not set', () => {
      expect(() => cr.getNodeForKey('k')).toThrow('context');
    });

    it('getReplicaNodes throws when context is not set', () => {
      expect(() => cr.getReplicaNodes('k')).toThrow('context');
    });

    it('getNodesForKey throws when context is not set', () => {
      expect(() => cr.getNodesForKey('k')).toThrow('context');
    });
  });

  // ─── getNodeForKey ─────────────────────────────────────────────────────────

  describe('getNodeForKey', () => {
    it('returns the primary node from hashRing.getNode', () => {
      cr.setContext(makeContext({ hashRingGetNode: () => 'n2' }));
      expect(cr.getNodeForKey('some-key')).toBe('n2');
    });

    it('returns null when hashRing has no matching node', () => {
      cr.setContext(makeContext({ hashRingGetNode: () => null }));
      expect(cr.getNodeForKey('any-key')).toBeNull();
    });
  });

  // ─── getReplicaNodes ───────────────────────────────────────────────────────

  describe('getReplicaNodes', () => {
    it('returns nodes from hashRing.getNodes with default count of 3', () => {
      const spy = jest.fn().mockReturnValue(['n1', 'n2', 'n3']);
      cr.setContext(makeContext({ hashRingGetNodes: spy }));
      const result = cr.getReplicaNodes('my-key');
      expect(result).toEqual(['n1', 'n2', 'n3']);
      expect(spy).toHaveBeenCalledWith('my-key', 3);
    });

    it('accepts a custom replicaCount', () => {
      const spy = jest.fn().mockReturnValue(['n1', 'n2']);
      cr.setContext(makeContext({ hashRingGetNodes: spy }));
      cr.getReplicaNodes('k', 2);
      expect(spy).toHaveBeenCalledWith('k', 2);
    });
  });

  // ─── getNodesForKey — CONSISTENT_HASH ─────────────────────────────────────

  describe('getNodesForKey — CONSISTENT_HASH (default)', () => {
    it('calls hashRing.getNodes with the replicationFactor', () => {
      const spy = jest.fn().mockReturnValue(['n1', 'n2', 'n3']);
      cr.setContext(makeContext({ hashRingGetNodes: spy }));
      const result = cr.getNodesForKey('key1', { strategy: 'CONSISTENT_HASH', replicationFactor: 3 });
      expect(result).toEqual(['n1', 'n2', 'n3']);
      expect(spy).toHaveBeenCalledWith('key1', 3);
    });

    it('defaults to CONSISTENT_HASH strategy when no options supplied', () => {
      const spy = jest.fn().mockReturnValue(['n1']);
      cr.setContext(makeContext({ hashRingGetNodes: spy }));
      cr.getNodesForKey('key2');
      expect(spy).toHaveBeenCalled();
    });
  });

  // ─── getNodesForKey — ROUND_ROBIN ──────────────────────────────────────────

  describe('getNodesForKey — ROUND_ROBIN', () => {
    it('returns all alive member IDs', () => {
      cr.setContext(makeContext({ nodes: ['a', 'b', 'c'] }));
      const result = cr.getNodesForKey('k', { strategy: 'ROUND_ROBIN' });
      expect(result).toEqual(expect.arrayContaining(['a', 'b', 'c']));
      expect(result).toHaveLength(3);
    });

    it('returns an empty array when no alive members', () => {
      cr.setContext(makeContext({ nodes: [], aliveEntries: [] }));
      expect(cr.getNodesForKey('k', { strategy: 'ROUND_ROBIN' })).toEqual([]);
    });
  });

  // ─── getNodesForKey — RANDOM ───────────────────────────────────────────────

  describe('getNodesForKey — RANDOM', () => {
    it('returns replicationFactor nodes from the alive set', () => {
      cr.setContext(makeContext({ nodes: ['a', 'b', 'c', 'd', 'e'] }));
      const result = cr.getNodesForKey('k', { strategy: 'RANDOM', replicationFactor: 3 });
      expect(result).toHaveLength(3);
      // All returned nodes must be alive members
      for (const id of result) {
        expect(['a', 'b', 'c', 'd', 'e']).toContain(id);
      }
    });

    it('returns all alive nodes when replicationFactor >= alive count', () => {
      cr.setContext(makeContext({ nodes: ['a', 'b'] }));
      const result = cr.getNodesForKey('k', { strategy: 'RANDOM', replicationFactor: 5 });
      expect(result).toHaveLength(2);
    });
  });

  // ─── getNodesForKey — LOCALITY_AWARE ──────────────────────────────────────

  describe('getNodesForKey — LOCALITY_AWARE', () => {
    it('returns local-zone nodes when preferLocalZone=true and enough local nodes', () => {
      const entries = [
        aliveEntry('n1', 'us-east'),
        aliveEntry('n2', 'us-east'),
        aliveEntry('n3', 'us-east'),
        aliveEntry('n4', 'us-west'),
      ];
      cr.setContext(makeContext({
        aliveEntries: entries,
        localZone: 'us-east',
        hashRingGetNodes: () => ['n4'], // fallback should NOT be used
      }));
      const result = cr.getNodesForKey('k', {
        strategy: 'LOCALITY_AWARE',
        replicationFactor: 3,
        preferLocalZone: true,
      });
      // All 3 results should come from us-east
      expect(result.every(id => ['n1', 'n2', 'n3'].includes(id))).toBe(true);
      expect(result).toHaveLength(3);
    });

    it('falls back to hashRing when preferLocalZone=false', () => {
      const spy = jest.fn().mockReturnValue(['n4']);
      const entries = [
        aliveEntry('n1', 'us-east'),
        aliveEntry('n2', 'us-east'),
        aliveEntry('n3', 'us-east'),
        aliveEntry('n4', 'us-west'),
      ];
      cr.setContext(makeContext({
        aliveEntries: entries,
        localZone: 'us-east',
        hashRingGetNodes: spy,
      }));
      const result = cr.getNodesForKey('k', {
        strategy: 'LOCALITY_AWARE',
        replicationFactor: 1,
        preferLocalZone: false,
      });
      expect(spy).toHaveBeenCalled();
      expect(result).toEqual(['n4']);
    });

    it('falls back to hashRing when local zone has fewer nodes than replicationFactor', () => {
      const spy = jest.fn().mockReturnValue(['n1', 'n2', 'n4']);
      const entries = [
        aliveEntry('n1', 'us-east'),
        aliveEntry('n2', 'us-east'),
        aliveEntry('n4', 'us-west'),
        aliveEntry('n5', 'us-west'),
      ];
      cr.setContext(makeContext({
        aliveEntries: entries,
        localZone: 'us-east',
        hashRingGetNodes: spy,
      }));
      // Only 2 local nodes but we need 3 → fallback
      const result = cr.getNodesForKey('k', {
        strategy: 'LOCALITY_AWARE',
        replicationFactor: 3,
        preferLocalZone: true,
      });
      expect(spy).toHaveBeenCalledWith('k', 3);
      expect(result).toEqual(['n1', 'n2', 'n4']);
    });
  });
});
