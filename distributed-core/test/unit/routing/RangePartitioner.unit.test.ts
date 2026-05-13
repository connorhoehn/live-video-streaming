import { RangePartitioner } from '../../../src/routing/RangePartitioner';
import type {
  Partition,
  PartitionId,
  ReplicationPolicy,
} from '../../../src/cluster/partition';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const numericPolicy: ReplicationPolicy = { kind: 'single' };

function p(
  id: PartitionId,
  lo: number | null,
  hi: number | null,
  overrides: Partial<Partition<number>> = {},
): Partition<number> {
  return {
    id,
    keyRange: { lo, hi },
    owner: overrides.owner ?? 'node-1',
    replicas: overrides.replicas ?? ['node-2'],
    replicationPolicy: overrides.replicationPolicy ?? numericPolicy,
    version: overrides.version ?? 1,
  };
}

function buildFour(): RangePartitioner<number> {
  return new RangePartitioner<number>({
    compare: (a, b) => a - b,
    partitions: [
      p('A', null, 100),
      p('B', 100, 200),
      p('C', 200, 300),
      p('D', 300, null),
    ],
  });
}

// ---------------------------------------------------------------------------
// partitionForKey
// ---------------------------------------------------------------------------

describe('RangePartitioner.partitionForKey', () => {
  it('routes a key in the interior of a range to that partition', () => {
    const rp = buildFour();
    expect(rp.partitionForKey(150)?.id).toBe('B');
  });

  it('routes a key at the lower bound to that partition (inclusive lo)', () => {
    const rp = buildFour();
    expect(rp.partitionForKey(100)?.id).toBe('B');
    expect(rp.partitionForKey(200)?.id).toBe('C');
  });

  it('routes a key at the upper bound to the next partition (exclusive hi)', () => {
    const rp = buildFour();
    // For [100, 200) ↔ [200, 300), key 200 belongs to C, not B.
    expect(rp.partitionForKey(200)?.id).toBe('C');
  });

  it('routes keys in the unbounded-lo range to the first partition', () => {
    const rp = buildFour();
    expect(rp.partitionForKey(-9999)?.id).toBe('A');
    expect(rp.partitionForKey(0)?.id).toBe('A');
    expect(rp.partitionForKey(99)?.id).toBe('A');
  });

  it('routes keys in the unbounded-hi range to the last partition', () => {
    const rp = buildFour();
    expect(rp.partitionForKey(300)?.id).toBe('D');
    expect(rp.partitionForKey(99999)?.id).toBe('D');
  });

  it('returns null when there are no partitions', () => {
    const rp = new RangePartitioner<number>({ compare: (a, b) => a - b });
    expect(rp.partitionForKey(0)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// split
// ---------------------------------------------------------------------------

describe('RangePartitioner.split', () => {
  it('splits [100, 200) at 150 into [100, 150) and [150, 200)', () => {
    const rp = buildFour();
    const [left, right] = rp.split('B', 150);
    expect(left.keyRange).toEqual({ lo: 100, hi: 150 });
    expect(right.keyRange).toEqual({ lo: 150, hi: 200 });

    // Routing reflects the new layout.
    expect(rp.partitionForKey(125)?.id).toBe(left.id);
    expect(rp.partitionForKey(150)?.id).toBe(right.id);
    expect(rp.partitionForKey(199)?.id).toBe(right.id);
    // Untouched neighbours still route correctly.
    expect(rp.partitionForKey(50)?.id).toBe('A');
    expect(rp.partitionForKey(250)?.id).toBe('C');
  });

  it('throws if splitKey is at the partition lo', () => {
    const rp = buildFour();
    expect(() => rp.split('B', 100)).toThrow(/at or before partition lo/);
  });

  it('throws if splitKey is at the partition hi', () => {
    const rp = buildFour();
    expect(() => rp.split('B', 200)).toThrow(/at or after partition hi/);
  });

  it('throws if splitKey is below the partition lo', () => {
    const rp = buildFour();
    expect(() => rp.split('B', 50)).toThrow(/at or before partition lo/);
  });

  it('throws if splitKey is above the partition hi', () => {
    const rp = buildFour();
    expect(() => rp.split('B', 250)).toThrow(/at or after partition hi/);
  });

  it('throws if the partition id is unknown', () => {
    const rp = buildFour();
    expect(() => rp.split('Z', 150)).toThrow(/unknown partition/);
  });

  it('produces partitions whose version is old.version + 1', () => {
    const rp = buildFour();
    // Pre-conditions: B has version 1.
    const [left, right] = rp.split('B', 150);
    expect(left.version).toBe(2);
    expect(right.version).toBe(2);
  });

  it('preserves owner, replicas, and replication policy on both sides', () => {
    const initial = new RangePartitioner<number>({
      compare: (a, b) => a - b,
      partitions: [
        p('B', 100, 200, {
          owner: 'node-7',
          replicas: ['node-8', 'node-9'],
          replicationPolicy: { kind: 'raft', quorumSize: 3 },
        }),
      ],
    });
    const [left, right] = initial.split('B', 150);
    expect(left.owner).toBe('node-7');
    expect(right.owner).toBe('node-7');
    expect(left.replicas).toEqual(['node-8', 'node-9']);
    expect(right.replicas).toEqual(['node-8', 'node-9']);
    expect(left.replicationPolicy).toEqual({ kind: 'raft', quorumSize: 3 });
    expect(right.replicationPolicy).toEqual({ kind: 'raft', quorumSize: 3 });
  });

  it('can split unbounded sides', () => {
    const rp = buildFour();
    const [leftA, rightA] = rp.split('A', 50);
    expect(leftA.keyRange).toEqual({ lo: null, hi: 50 });
    expect(rightA.keyRange).toEqual({ lo: 50, hi: 100 });

    const [leftD, rightD] = rp.split('D', 500);
    expect(leftD.keyRange).toEqual({ lo: 300, hi: 500 });
    expect(rightD.keyRange).toEqual({ lo: 500, hi: null });
  });
});

// ---------------------------------------------------------------------------
// merge
// ---------------------------------------------------------------------------

describe('RangePartitioner.merge', () => {
  it('merges adjacent [100, 150) and [150, 200) into [100, 200)', () => {
    const rp = buildFour();
    const [left, right] = rp.split('B', 150);
    const merged = rp.merge(left.id, right.id);
    expect(merged.keyRange).toEqual({ lo: 100, hi: 200 });
    expect(merged.version).toBe(Math.max(left.version, right.version) + 1);
    expect(rp.partitionForKey(150)?.id).toBe(merged.id);
  });

  it('throws for non-adjacent partitions (skipping a neighbour)', () => {
    const rp = buildFour();
    // A and C are not adjacent (B is between them).
    expect(() => rp.merge('A', 'C')).toThrow(/not adjacent/);
  });

  it('throws if owner differs', () => {
    const rp = new RangePartitioner<number>({
      compare: (a, b) => a - b,
      partitions: [
        p('L', 0, 50, { owner: 'node-a' }),
        p('R', 50, 100, { owner: 'node-b' }),
      ],
    });
    expect(() => rp.merge('L', 'R')).toThrow(/owner mismatch/);
  });

  it('throws if replicas differ', () => {
    const rp = new RangePartitioner<number>({
      compare: (a, b) => a - b,
      partitions: [
        p('L', 0, 50, { replicas: ['node-2'] }),
        p('R', 50, 100, { replicas: ['node-3'] }),
      ],
    });
    expect(() => rp.merge('L', 'R')).toThrow(/replicas mismatch/);
  });

  it('throws if replication policy differs', () => {
    const rp = new RangePartitioner<number>({
      compare: (a, b) => a - b,
      partitions: [
        p('L', 0, 50, { replicationPolicy: { kind: 'raft', quorumSize: 3 } }),
        p('R', 50, 100, { replicationPolicy: { kind: 'raft', quorumSize: 5 } }),
      ],
    });
    expect(() => rp.merge('L', 'R')).toThrow(/replication policy mismatch/);
  });

  it('throws if either id is unknown', () => {
    const rp = buildFour();
    expect(() => rp.merge('A', 'Z')).toThrow(/unknown partition/);
    expect(() => rp.merge('Z', 'A')).toThrow(/unknown partition/);
  });
});

// ---------------------------------------------------------------------------
// iterate / iterateReverse
// ---------------------------------------------------------------------------

describe('RangePartitioner.iterate / iterateReverse', () => {
  it('with no bounds yields all 4 partitions in key order', () => {
    const rp = buildFour();
    const ids = Array.from(rp.iterate()).map((x) => x.id);
    expect(ids).toEqual(['A', 'B', 'C', 'D']);
  });

  it('with lo/hi yields only the partitions whose ranges overlap', () => {
    const rp = buildFour();
    const ids = Array.from(rp.iterate({ lo: 150, hi: 250 })).map((x) => x.id);
    expect(ids).toEqual(['B', 'C']);
  });

  it('skips partitions wholly below lo', () => {
    const rp = buildFour();
    const ids = Array.from(rp.iterate({ lo: 250 })).map((x) => x.id);
    // [200, 300) overlaps [250, ∞), [300, ∞) overlaps [250, ∞)
    expect(ids).toEqual(['C', 'D']);
  });

  it('skips partitions wholly above hi', () => {
    const rp = buildFour();
    const ids = Array.from(rp.iterate({ hi: 100 })).map((x) => x.id);
    // Only [-∞, 100) overlaps [-∞, 100).
    expect(ids).toEqual(['A']);
  });

  it('iterateReverse yields partitions in descending key order', () => {
    const rp = buildFour();
    const ids = Array.from(rp.iterateReverse()).map((x) => x.id);
    expect(ids).toEqual(['D', 'C', 'B', 'A']);
  });

  it('iterateReverse respects bounds', () => {
    const rp = buildFour();
    const ids = Array.from(rp.iterateReverse({ lo: 150, hi: 250 })).map(
      (x) => x.id,
    );
    expect(ids).toEqual(['C', 'B']);
  });
});

// ---------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------

describe('RangePartitioner.snapshot', () => {
  it('snapshot.partitionForKey agrees with the partitioner', () => {
    const rp = buildFour();
    const snap = rp.snapshot();
    for (const key of [-1, 0, 99, 100, 150, 199, 200, 250, 300, 5000]) {
      expect(snap.partitionForKey(key)?.id).toBe(rp.partitionForKey(key)?.id);
    }
  });

  it('snapshot.list returns partitions in deterministic order', () => {
    const rp = buildFour();
    const snap = rp.snapshot();
    expect(snap.list().map((x) => x.id)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('snapshot.byId looks up by id', () => {
    const rp = buildFour();
    const snap = rp.snapshot();
    expect(snap.byId('B')?.keyRange).toEqual({ lo: 100, hi: 200 });
    expect(snap.byId('NOPE')).toBeNull();
  });

  it('snapshot.version is monotonic across mutations', () => {
    const rp = buildFour();
    const v0 = rp.snapshot().version;
    rp.split('B', 150);
    const v1 = rp.snapshot().version;
    expect(v1).toBeGreaterThan(v0);

    // Find the new B-l + B-r ids and merge them; version still bumps.
    const ids = rp.snapshot().list().map((x) => x.id);
    const left = ids.find((id) => id.startsWith('B-') && id.endsWith('-l'))!;
    const right = ids.find((id) => id.startsWith('B-') && id.endsWith('-r'))!;
    rp.merge(left, right);
    const v2 = rp.snapshot().version;
    expect(v2).toBeGreaterThan(v1);
  });

  it('snapshot is detached — later mutations do not change earlier snapshots', () => {
    const rp = buildFour();
    const snap0 = rp.snapshot();
    const v0 = snap0.version;
    const idsBefore = snap0.list().map((x) => x.id);

    rp.split('B', 150);

    expect(snap0.version).toBe(v0);
    expect(snap0.list().map((x) => x.id)).toEqual(idsBefore);
  });
});

// ---------------------------------------------------------------------------
// Type-level smoke tests (string + structural keys)
// ---------------------------------------------------------------------------

describe('RangePartitioner — generic key types', () => {
  it('works with strings + a string comparator', () => {
    const rp = new RangePartitioner<string>({
      compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
      partitions: [
        {
          id: 'lo',
          keyRange: { lo: null, hi: 'm' },
          owner: 'node-1',
          replicas: [],
          replicationPolicy: { kind: 'single' },
          version: 1,
        },
        {
          id: 'hi',
          keyRange: { lo: 'm', hi: null },
          owner: 'node-1',
          replicas: [],
          replicationPolicy: { kind: 'single' },
          version: 1,
        },
      ],
    });
    expect(rp.partitionForKey('apple')?.id).toBe('lo');
    expect(rp.partitionForKey('mango')?.id).toBe('hi');
    expect(rp.partitionForKey('zebra')?.id).toBe('hi');
  });

  it('works with structural keys + a structural comparator', () => {
    type TsKey = { ts: number };
    const rp = new RangePartitioner<TsKey>({
      compare: (a, b) => a.ts - b.ts,
      partitions: [
        {
          id: 'past',
          keyRange: { lo: null, hi: { ts: 1000 } },
          owner: 'node-1',
          replicas: [],
          replicationPolicy: { kind: 'single' },
          version: 1,
        },
        {
          id: 'future',
          keyRange: { lo: { ts: 1000 }, hi: null },
          owner: 'node-1',
          replicas: [],
          replicationPolicy: { kind: 'single' },
          version: 1,
        },
      ],
    });
    expect(rp.partitionForKey({ ts: 500 })?.id).toBe('past');
    expect(rp.partitionForKey({ ts: 1000 })?.id).toBe('future');
    expect(rp.partitionForKey({ ts: 9999 })?.id).toBe('future');
  });
});
