/**
 * Unit tests for `InMemoryPartitionMap` (library-expansion Phase A1).
 *
 * Exercises:
 *   - `list()` returns partitions sorted by `keyRange.lo`, with nulls first
 *   - `partitionForKey` interior, boundary, and miss semantics
 *   - `byId` hit + miss
 *   - `version` bump rules: upsert on new id bumps; upsert with structural
 *     change bumps; upsert with identical record is idempotent (no bump);
 *     remove of present id bumps; remove of absent id is a no-op (no bump)
 *   - 5-partition round-trip: spot-check `partitionForKey` on each region
 *
 * Type-level smoke check: `PartitionMap<number>.partitionForKey(42)` is
 * `Partition<number> | null`.
 */

import { makePartition } from '../../../../src/cluster/partition/Partition';
import { InMemoryPartitionMap } from '../../../../src/cluster/partition/PartitionMap';
import type { Partition } from '../../../../src/cluster/partition/Partition';
import type { PartitionMap } from '../../../../src/cluster/partition/PartitionMap';

const numCompare = (a: number, b: number): number => a - b;

function num(
  id: string,
  lo: number | null,
  hi: number | null,
  overrides: Partial<{
    owner: string;
    replicas: readonly string[];
    version: number;
  }> = {},
): Partition<number> {
  return makePartition<number>({
    id,
    keyRange: { lo, hi },
    owner: overrides.owner ?? 'node-1',
    replicas: overrides.replicas,
    replicationPolicy: { kind: 'single' },
    version: overrides.version,
  });
}

describe('InMemoryPartitionMap', () => {
  describe('list()', () => {
    it('returns partitions sorted by keyRange.lo, with nulls first', () => {
      const map = new InMemoryPartitionMap<number>({
        compare: numCompare,
        partitions: [
          num('mid', 50, 100),
          num('high', 100, null),
          num('low', null, 50),
        ],
      });

      const order = map.list().map((p) => p.id);
      expect(order).toEqual(['low', 'mid', 'high']);
    });

    it('returns empty list when empty', () => {
      const map = new InMemoryPartitionMap<number>({ compare: numCompare });
      expect(map.list()).toEqual([]);
    });
  });

  describe('partitionForKey()', () => {
    const map = new InMemoryPartitionMap<number>({
      compare: numCompare,
      partitions: [
        num('a', null, 10),
        num('b', 10, 20),
        num('c', 20, 30),
        num('d', 30, null),
      ],
    });

    it('finds the right partition for an interior key', () => {
      expect(map.partitionForKey(5)?.id).toBe('a');
      expect(map.partitionForKey(15)?.id).toBe('b');
      expect(map.partitionForKey(25)?.id).toBe('c');
      expect(map.partitionForKey(99)?.id).toBe('d');
    });

    it('treats lo as inclusive and hi as exclusive (half-open)', () => {
      // The split key 10 is the lo of `b` and the hi of `a`. Half-open
      // means key=10 belongs to `b`, not `a`.
      expect(map.partitionForKey(10)?.id).toBe('b');
      expect(map.partitionForKey(20)?.id).toBe('c');
      expect(map.partitionForKey(30)?.id).toBe('d');
    });

    it('handles unbounded-below and unbounded-above partitions', () => {
      expect(map.partitionForKey(-1000)?.id).toBe('a');
      expect(map.partitionForKey(1_000_000)?.id).toBe('d');
    });

    it('returns null when no partition contains the key', () => {
      // Map with a gap between [0,10) and [20,30); key=15 has no owner.
      const sparse = new InMemoryPartitionMap<number>({
        compare: numCompare,
        partitions: [num('left', 0, 10), num('right', 20, 30)],
      });
      expect(sparse.partitionForKey(15)).toBeNull();
    });

    it('returns null when the map is empty', () => {
      const empty = new InMemoryPartitionMap<number>({ compare: numCompare });
      expect(empty.partitionForKey(0)).toBeNull();
    });
  });

  describe('byId()', () => {
    const map = new InMemoryPartitionMap<number>({
      compare: numCompare,
      partitions: [num('a', 0, 10), num('b', 10, 20)],
    });

    it('returns the partition for a known id', () => {
      expect(map.byId('a')?.keyRange).toEqual({ lo: 0, hi: 10 });
      expect(map.byId('b')?.keyRange).toEqual({ lo: 10, hi: 20 });
    });

    it('returns null for an unknown id', () => {
      expect(map.byId('does-not-exist')).toBeNull();
    });
  });

  describe('version', () => {
    it('starts at 0 for an empty map', () => {
      const map = new InMemoryPartitionMap<number>({ compare: numCompare });
      expect(map.version).toBe(0);
    });

    it('starts at 0 even when seeded with initial partitions', () => {
      // Seeding is treated as the initial state, not a mutation.
      const map = new InMemoryPartitionMap<number>({
        compare: numCompare,
        partitions: [num('a', 0, 10)],
      });
      expect(map.version).toBe(0);
    });

    it('bumps on upsert of a new id', () => {
      const map = new InMemoryPartitionMap<number>({ compare: numCompare });
      map.upsert(num('a', 0, 10));
      expect(map.version).toBe(1);
      map.upsert(num('b', 10, 20));
      expect(map.version).toBe(2);
    });

    it('bumps on upsert that structurally changes an existing partition', () => {
      const map = new InMemoryPartitionMap<number>({
        compare: numCompare,
        partitions: [num('a', 0, 10, { version: 1 })],
      });
      expect(map.version).toBe(0);

      map.upsert(num('a', 0, 10, { version: 2 }));
      expect(map.version).toBe(1);

      map.upsert(num('a', 0, 10, { owner: 'node-2', version: 3 }));
      expect(map.version).toBe(2);

      map.upsert(num('a', 0, 10, { owner: 'node-2', replicas: ['node-3'], version: 4 }));
      expect(map.version).toBe(3);
    });

    it('does NOT bump on idempotent upsert (same record reinserted)', () => {
      const seed = num('a', 0, 10, { version: 5, owner: 'node-1', replicas: ['node-2'] });
      const map = new InMemoryPartitionMap<number>({
        compare: numCompare,
        partitions: [seed],
      });
      expect(map.version).toBe(0);

      // Build a structurally-equal but not reference-equal record.
      const equal = num('a', 0, 10, { version: 5, owner: 'node-1', replicas: ['node-2'] });
      map.upsert(equal);
      expect(map.version).toBe(0);

      // Reinsert the original reference too — still idempotent.
      map.upsert(seed);
      expect(map.version).toBe(0);
    });

    it('bumps on remove of a present id', () => {
      const map = new InMemoryPartitionMap<number>({
        compare: numCompare,
        partitions: [num('a', 0, 10)],
      });
      map.remove('a');
      expect(map.version).toBe(1);
      expect(map.byId('a')).toBeNull();
    });

    it('does NOT bump on remove of an absent id', () => {
      const map = new InMemoryPartitionMap<number>({ compare: numCompare });
      map.remove('does-not-exist');
      expect(map.version).toBe(0);
    });
  });

  describe('round-trip: 5-partition map', () => {
    it('spot-checks partitionForKey across every region', () => {
      const partitions = [
        num('p0', null, 0),
        num('p1', 0, 100),
        num('p2', 100, 200),
        num('p3', 200, 300),
        num('p4', 300, null),
      ];

      const map = new InMemoryPartitionMap<number>({
        compare: numCompare,
        partitions,
      });

      // Order check.
      expect(map.list().map((p) => p.id)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);

      // Spot-check one key from each region.
      expect(map.partitionForKey(-50)?.id).toBe('p0');
      expect(map.partitionForKey(50)?.id).toBe('p1');
      expect(map.partitionForKey(150)?.id).toBe('p2');
      expect(map.partitionForKey(250)?.id).toBe('p3');
      expect(map.partitionForKey(500)?.id).toBe('p4');

      // Boundary keys go to the partition with that lo (half-open).
      expect(map.partitionForKey(0)?.id).toBe('p1');
      expect(map.partitionForKey(100)?.id).toBe('p2');
      expect(map.partitionForKey(200)?.id).toBe('p3');
      expect(map.partitionForKey(300)?.id).toBe('p4');
    });
  });

  describe('type-level smoke', () => {
    it('PartitionMap<number>.partitionForKey(42) returns Partition<number> | null', () => {
      const map: PartitionMap<number> = new InMemoryPartitionMap<number>({
        compare: numCompare,
        partitions: [num('a', null, null)],
      });
      const found: Partition<number> | null = map.partitionForKey(42);
      expect(found?.id).toBe('a');
    });
  });
});
