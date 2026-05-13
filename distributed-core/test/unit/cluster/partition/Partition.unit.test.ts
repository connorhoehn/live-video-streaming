/**
 * Unit tests for `Partition<K>` and the `makePartition` builder
 * (library-expansion Phase A1).
 *
 * These exercise the structural contract from
 * `docs/specs/library-expansion/00-system-context.md` section A1:
 *   - record shape (immutability, defaults)
 *   - input isolation (mutating inputs after construction does not affect
 *     the produced record)
 *   - the universal range (`{ lo: null, hi: null }`)
 *
 * The tests also serve as type-level smoke checks: importing the types
 * with concrete `K` parameters exercises `tsc --noEmit`.
 */

import { makePartition } from '../../../../src/cluster/partition/Partition';
import type { Partition } from '../../../../src/cluster/partition/Partition';
import type {
  KeyRange,
  ReplicationPolicy,
} from '../../../../src/cluster/partition/types';

describe('makePartition', () => {
  it('produces a frozen record with the supplied fields', () => {
    const p = makePartition<string>({
      id: 'p-1',
      keyRange: { lo: 'a', hi: 'z' },
      owner: 'node-1',
      replicas: ['node-2', 'node-3'],
      replicationPolicy: { kind: 'raft', quorumSize: 2 },
      version: 7,
    });

    expect(p.id).toBe('p-1');
    expect(p.keyRange).toEqual({ lo: 'a', hi: 'z' });
    expect(p.owner).toBe('node-1');
    expect(p.replicas).toEqual(['node-2', 'node-3']);
    expect(p.replicationPolicy).toEqual({ kind: 'raft', quorumSize: 2 });
    expect(p.version).toBe(7);

    // Top-level + nested objects are frozen.
    expect(Object.isFrozen(p)).toBe(true);
    expect(Object.isFrozen(p.keyRange)).toBe(true);
    expect(Object.isFrozen(p.replicas)).toBe(true);
    expect(Object.isFrozen(p.replicationPolicy)).toBe(true);
  });

  it('defaults `replicas` to `[]` and `version` to `0` when omitted', () => {
    const p = makePartition<number>({
      id: 'p-default',
      keyRange: { lo: 0, hi: 100 },
      owner: 'node-1',
      replicationPolicy: { kind: 'single' },
    });

    expect(p.replicas).toEqual([]);
    expect(p.version).toBe(0);
  });

  it('treats `{ lo: null, hi: null }` as the universal range', () => {
    const p = makePartition<number>({
      id: 'p-universal',
      keyRange: { lo: null, hi: null },
      owner: 'node-1',
      replicationPolicy: { kind: 'single' },
    });

    expect(p.keyRange.lo).toBeNull();
    expect(p.keyRange.hi).toBeNull();
  });

  it('isolates the partition from input-array mutation post-construction', () => {
    const replicas: string[] = ['node-2', 'node-3'];
    const p = makePartition<number>({
      id: 'p-isolate',
      keyRange: { lo: 0, hi: 10 },
      owner: 'node-1',
      replicas,
      replicationPolicy: { kind: 'raft', quorumSize: 2 },
    });

    // Mutate the original input array.
    replicas.push('node-4');

    // The partition's view is unchanged.
    expect(p.replicas).toEqual(['node-2', 'node-3']);
    expect(p.replicas.length).toBe(2);
  });

  it('isolates the partition from input keyRange mutation post-construction', () => {
    const keyRange: KeyRange<number> = { lo: 0, hi: 10 };
    const p = makePartition<number>({
      id: 'p-keyrange-isolate',
      keyRange,
      owner: 'node-1',
      replicationPolicy: { kind: 'single' },
    });

    // Try to mutate the input. (TypeScript wouldn't allow it, but we
    // simulate user code that bypasses the readonly contract.)
    (keyRange as { lo: number | null }).lo = 99;

    // The partition snapshot still reports the original bound.
    expect(p.keyRange.lo).toBe(0);
  });

  it('isolates the partition from replication-policy mutation post-construction', () => {
    const policy: ReplicationPolicy = { kind: 'quorum', rf: 3, r: 2, w: 2 };
    const p = makePartition<string>({
      id: 'p-policy-isolate',
      keyRange: { lo: null, hi: null },
      owner: 'node-1',
      replicationPolicy: policy,
    });

    (policy as { rf: number }).rf = 5;

    expect(p.replicationPolicy).toEqual({ kind: 'quorum', rf: 3, r: 2, w: 2 });
  });

  it('rejects attempts to mutate the produced record', () => {
    const p = makePartition<string>({
      id: 'p-mutate',
      keyRange: { lo: 'a', hi: 'z' },
      owner: 'node-1',
      replicationPolicy: { kind: 'single' },
    });

    // Mutating a frozen object throws in strict mode (which ts-jest uses
    // by default for ES modules); silently fails in sloppy mode. Either
    // way, the value should remain unchanged.
    try {
      (p as { id: string }).id = 'mutated';
    } catch {
      /* expected in strict mode */
    }
    expect(p.id).toBe('p-mutate');
  });

  // Type-level smoke checks (compiled by tsc --noEmit at test time).
  it('propagates type parameter K through the record', () => {
    const stringPartition: Partition<string> = makePartition<string>({
      id: 'p-string',
      keyRange: { lo: 'a', hi: null },
      owner: 'node-1',
      replicationPolicy: { kind: 'single' },
    });
    const lo: string | null = stringPartition.keyRange.lo;
    expect(lo).toBe('a');

    const numberPartition: Partition<number> = makePartition<number>({
      id: 'p-number',
      keyRange: { lo: null, hi: 100 },
      owner: 'node-1',
      replicationPolicy: { kind: 'raft', quorumSize: 1 },
    });
    const hi: number | null = numberPartition.keyRange.hi;
    expect(hi).toBe(100);
  });
});
