/**
 * Unit tests for partition assignors (T6a / library-expansion-3).
 *
 * Coverage:
 *   - empty members → empty map (both strategies)
 *   - empty partitions → every member maps to []
 *   - more members than partitions → trailing members get []
 *   - single member → all partitions
 *   - single partition → first member only
 *   - even split (members | partitions)
 *   - uneven split → range gives extras to first members; round-robin
 *     spreads them
 *   - deterministic across input ordering (sort-based)
 *   - assignment is a partition (every input partition assigned exactly
 *     once; no duplication, no loss)
 *   - name field is the documented constant
 */

import {
  RangeAssignor,
  RoundRobinAssignor,
  type Assignor,
  type MemberId,
  type AssignmentPartitionId,
} from '../../../../src/messaging/queue';

function flatten(
  result: Map<MemberId, AssignmentPartitionId[]>,
): { allAssigned: AssignmentPartitionId[]; counts: Map<MemberId, number> } {
  const allAssigned: AssignmentPartitionId[] = [];
  const counts = new Map<MemberId, number>();
  for (const [m, ps] of result.entries()) {
    counts.set(m, ps.length);
    allAssigned.push(...ps);
  }
  return { allAssigned, counts };
}

function expectPartition(
  result: Map<MemberId, AssignmentPartitionId[]>,
  members: ReadonlyArray<MemberId>,
  partitions: ReadonlyArray<AssignmentPartitionId>,
): void {
  expect(new Set(result.keys())).toEqual(new Set(members));
  const { allAssigned } = flatten(result);
  expect(allAssigned.sort()).toEqual([...partitions].sort());
  expect(new Set(allAssigned).size).toBe(allAssigned.length);
}

const strategies: ReadonlyArray<{ name: string; build: () => Assignor }> = [
  { name: 'range', build: () => new RangeAssignor() },
  { name: 'round-robin', build: () => new RoundRobinAssignor() },
];

describe('Assignor — shared invariants', () => {
  for (const { name, build } of strategies) {
    describe(name, () => {
      it('exposes the expected name', () => {
        expect(build().name).toBe(name);
      });

      it('returns empty map when there are no members', () => {
        const a = build();
        expect(a.assign([], ['p0', 'p1'])).toEqual(new Map());
      });

      it('returns each member mapped to [] when there are no partitions', () => {
        const a = build();
        const result = a.assign(['m-a', 'm-b'], []);
        expect(result.get('m-a')).toEqual([]);
        expect(result.get('m-b')).toEqual([]);
        expect(result.size).toBe(2);
      });

      it('partitions inputs exactly (no loss, no duplication)', () => {
        const members = ['m-1', 'm-2', 'm-3'];
        const partitions = ['p-0', 'p-1', 'p-2', 'p-3', 'p-4', 'p-5', 'p-6'];
        const result = build().assign(members, partitions);
        expectPartition(result, members, partitions);
      });

      it('is deterministic across input argument order', () => {
        const a = build();
        const r1 = a.assign(['c', 'a', 'b'], ['p2', 'p0', 'p3', 'p1']);
        const r2 = a.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3']);
        expect([...r1.entries()].sort()).toEqual([...r2.entries()].sort());
        // Each member's partition array is also stable
        expect(r1.get('a')).toEqual(r2.get('a'));
        expect(r1.get('b')).toEqual(r2.get('b'));
        expect(r1.get('c')).toEqual(r2.get('c'));
      });

      it('single member receives every partition', () => {
        const a = build();
        const result = a.assign(['solo'], ['p0', 'p1', 'p2']);
        expect(result.get('solo')).toEqual(['p0', 'p1', 'p2']);
      });

      it('handles more members than partitions — trailing members get []', () => {
        const a = build();
        const result = a.assign(['a', 'b', 'c', 'd'], ['p0', 'p1']);
        expectPartition(result, ['a', 'b', 'c', 'd'], ['p0', 'p1']);
        const sizes = [...result.values()].map((arr) => arr.length).sort();
        expect(sizes).toEqual([0, 0, 1, 1]);
      });
    });
  }
});

describe('RangeAssignor — strategy-specific', () => {
  it('gives each member a contiguous range', () => {
    const a = new RangeAssignor();
    const result = a.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
    expect(result.get('a')).toEqual(['p0', 'p1']);
    expect(result.get('b')).toEqual(['p2', 'p3']);
    expect(result.get('c')).toEqual(['p4', 'p5']);
  });

  it('gives the first (partitions % members) members the extra partition', () => {
    // 7 partitions / 3 members → 7 % 3 = 1 extra; first member gets it.
    const a = new RangeAssignor();
    const result = a.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    expect(result.get('a')).toEqual(['p0', 'p1', 'p2']);
    expect(result.get('b')).toEqual(['p3', 'p4']);
    expect(result.get('c')).toEqual(['p5', 'p6']);
  });

  it('distributes 8 partitions across 3 members as 3/3/2', () => {
    const a = new RangeAssignor();
    const result = a.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
    expect(result.get('a')!.length).toBe(3);
    expect(result.get('b')!.length).toBe(3);
    expect(result.get('c')!.length).toBe(2);
  });

  it('uses lex sort for member ordering — extras land on lex-min members', () => {
    const a = new RangeAssignor();
    const result = a.assign(['z', 'a', 'm'], ['p0', 'p1', 'p2', 'p3']);
    // Sorted members: a, m, z. 4 / 3 = 1 base, 1 extra → a gets 2, m gets 1, z gets 1.
    expect(result.get('a')!.length).toBe(2);
    expect(result.get('m')!.length).toBe(1);
    expect(result.get('z')!.length).toBe(1);
  });
});

describe('RoundRobinAssignor — strategy-specific', () => {
  it('cycles partitions across members', () => {
    const a = new RoundRobinAssignor();
    const result = a.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    expect(result.get('a')).toEqual(['p0', 'p3', 'p6']);
    expect(result.get('b')).toEqual(['p1', 'p4']);
    expect(result.get('c')).toEqual(['p2', 'p5']);
  });

  it('spread is at most 1 even when uneven', () => {
    const a = new RoundRobinAssignor();
    const result = a.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    const sizes = [...result.values()].map((arr) => arr.length).sort();
    expect(sizes[sizes.length - 1] - sizes[0]).toBeLessThanOrEqual(1);
  });

  it('uses lex sort for member ordering', () => {
    const a = new RoundRobinAssignor();
    const result = a.assign(['z', 'a', 'm'], ['p0', 'p1', 'p2']);
    // Sorted members: a, m, z. p0→a, p1→m, p2→z.
    expect(result.get('a')).toEqual(['p0']);
    expect(result.get('m')).toEqual(['p1']);
    expect(result.get('z')).toEqual(['p2']);
  });
});

describe('Assignor — member-loss / member-add stability', () => {
  it('range: removing a member at the end concentrates partitions on remaining members', () => {
    const a = new RangeAssignor();
    const before = a.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
    const after = a.assign(['a', 'b'], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
    // Before: a=[p0,p1] b=[p2,p3] c=[p4,p5]
    // After:  a=[p0,p1,p2] b=[p3,p4,p5]
    expect(before.get('a')!.length + before.get('b')!.length + before.get('c')!.length).toBe(6);
    expect(after.get('a')!.length + after.get('b')!.length).toBe(6);
    expect(after.has('c')).toBe(false);
  });

  it('round-robin: adding a new member redistributes evenly', () => {
    const a = new RoundRobinAssignor();
    const before = a.assign(['a', 'b'], ['p0', 'p1', 'p2', 'p3']);
    const after = a.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3']);
    // Before: a=[p0,p2] b=[p1,p3]
    // After:  a=[p0,p3] b=[p1] c=[p2]
    expect(before.get('a')!.length).toBe(2);
    expect(before.get('b')!.length).toBe(2);
    expect(after.get('a')!.length + after.get('b')!.length + after.get('c')!.length).toBe(4);
    // Spread is still at most 1
    const sizes = [...after.values()].map((arr) => arr.length).sort();
    expect(sizes[sizes.length - 1] - sizes[0]).toBeLessThanOrEqual(1);
  });
});

describe('Assignor — optional subscriptions argument (F4)', () => {
  it('shipped assignors ignore subscriptions; same output with or without the arg', () => {
    const range = new RangeAssignor();
    const rr = new RoundRobinAssignor();
    const subs = new Map<string, ReadonlyArray<string>>([
      ['a', ['topic-x']],
      ['b', ['topic-y', 'topic-z']],
      ['c', []],
    ]);
    expect(range.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4'], subs))
      .toEqual(range.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4']));
    expect(rr.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4'], subs))
      .toEqual(rr.assign(['a', 'b', 'c'], ['p0', 'p1', 'p2', 'p3', 'p4']));
  });

  it('a topic-aware assignor can read subscriptions to narrow per-member partitions', () => {
    // Demonstrates the hook: a custom assignor that only assigns
    // topic-prefixed partitions to members subscribed to that topic.
    class TopicFilterAssignor implements Assignor {
      readonly name = 'topic-filter';
      assign(
        members: ReadonlyArray<string>,
        partitions: ReadonlyArray<string>,
        subscriptions?: ReadonlyMap<string, ReadonlyArray<string>>,
      ): Map<string, string[]> {
        const result = new Map<string, string[]>();
        for (const m of members) result.set(m, []);
        if (!subscriptions) {
          for (const p of partitions) result.get(members[0])!.push(p);
          return result;
        }
        // partitionId format: "topic:partN" — read the topic prefix.
        for (const p of partitions) {
          const topic = p.split(':')[0];
          for (const [m, subs] of subscriptions) {
            if (subs.includes(topic)) {
              result.get(m)!.push(p);
              break;
            }
          }
        }
        return result;
      }
    }
    const tfa = new TopicFilterAssignor();
    const subs = new Map<string, ReadonlyArray<string>>([
      ['a', ['orders']],
      ['b', ['payments']],
    ]);
    const result = tfa.assign(
      ['a', 'b'],
      ['orders:p0', 'orders:p1', 'payments:p0'],
      subs,
    );
    expect(result.get('a')).toEqual(['orders:p0', 'orders:p1']);
    expect(result.get('b')).toEqual(['payments:p0']);
  });
});
