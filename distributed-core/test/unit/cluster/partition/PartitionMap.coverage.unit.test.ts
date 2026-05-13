/**
 * Coverage-gap tests for PartitionMap (src/cluster/partition/PartitionMap.ts).
 * The existing InMemoryPartitionMap tests only use { kind: 'single' }.
 * This covers the uncovered replicationPolicyEqual switch cases:
 *   181-182  case 'raft'   — quorumSize comparison
 *   183-185  case 'quorum' — rf/r/w comparison
 */

import { makePartition } from '../../../../src/cluster/partition/Partition';
import { InMemoryPartitionMap } from '../../../../src/cluster/partition/PartitionMap';

const strCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

describe("PartitionMap — replicationPolicyEqual 'raft' case (lines 181-182)", () => {
  it("identical raft partitions: upsert is idempotent (quorumSize matches)", () => {
    const p = makePartition<string>({
      id: 'p1', keyRange: { lo: null, hi: null },
      owner: 'n1', replicationPolicy: { kind: 'raft', quorumSize: 3 },
    });
    const map = new InMemoryPartitionMap<string>({ compare: strCompare, partitions: [p] });
    const v0 = map.version;
    map.upsert(p); // same → no version bump (enters 'raft' case, returns true)
    expect(map.version).toBe(v0);
  });

  it("different quorumSize bumps version (raft case returns false)", () => {
    const base = makePartition<string>({
      id: 'p1', keyRange: { lo: null, hi: null },
      owner: 'n1', replicationPolicy: { kind: 'raft', quorumSize: 3 },
    });
    const changed = { ...base, replicationPolicy: { kind: 'raft' as const, quorumSize: 5 } };
    const map = new InMemoryPartitionMap<string>({ compare: strCompare, partitions: [base] });
    const v0 = map.version;
    map.upsert(changed);
    expect(map.version).toBe(v0 + 1);
  });
});

describe("PartitionMap — replicationPolicyEqual 'quorum' case (lines 183-185)", () => {
  it("identical quorum partitions: upsert is idempotent", () => {
    const p = makePartition<string>({
      id: 'p2', keyRange: { lo: null, hi: null },
      owner: 'n1', replicationPolicy: { kind: 'quorum', rf: 3, r: 2, w: 2 },
    });
    const map = new InMemoryPartitionMap<string>({ compare: strCompare, partitions: [p] });
    const v0 = map.version;
    map.upsert(p);
    expect(map.version).toBe(v0);
  });

  it("different rf bumps version (quorum case returns false)", () => {
    const base = makePartition<string>({
      id: 'p2', keyRange: { lo: null, hi: null },
      owner: 'n1', replicationPolicy: { kind: 'quorum', rf: 3, r: 2, w: 2 },
    });
    const changed = { ...base, replicationPolicy: { kind: 'quorum' as const, rf: 5, r: 3, w: 3 } };
    const map = new InMemoryPartitionMap<string>({ compare: strCompare, partitions: [base] });
    const v0 = map.version;
    map.upsert(changed);
    expect(map.version).toBe(v0 + 1);
  });

  it("same kind but different r or w bumps version", () => {
    const base = makePartition<string>({
      id: 'p3', keyRange: { lo: null, hi: null },
      owner: 'n1', replicationPolicy: { kind: 'quorum', rf: 3, r: 2, w: 2 },
    });
    const changedR = { ...base, replicationPolicy: { kind: 'quorum' as const, rf: 3, r: 1, w: 2 } };
    const map = new InMemoryPartitionMap<string>({ compare: strCompare, partitions: [base] });
    const v0 = map.version;
    map.upsert(changedR);
    expect(map.version).toBe(v0 + 1);
  });

  it("mismatched kind short-circuits before quorum comparison", () => {
    const raftP = makePartition<string>({
      id: 'p4', keyRange: { lo: null, hi: null },
      owner: 'n1', replicationPolicy: { kind: 'raft', quorumSize: 3 },
    });
    const quorumP = { ...raftP, replicationPolicy: { kind: 'quorum' as const, rf: 3, r: 2, w: 2 } };
    const map = new InMemoryPartitionMap<string>({ compare: strCompare, partitions: [raftP] });
    const v0 = map.version;
    map.upsert(quorumP);
    expect(map.version).toBe(v0 + 1);
  });
});
