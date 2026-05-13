/**
 * U5 — Integration test: `VersionedKVStoreCAS` × B1 RequestCoordinator
 * × B2 QuorumProtocol.
 *
 * Wires three in-process "replicas", each with its own
 * `VersionedKVStoreCAS` over an in-memory KVStore. Each CAS request
 * fans out via `QuorumProtocol`; the per-replica `replicaOp` runs the
 * CAS locally on that replica's store and returns the per-replica
 * result. A custom aggregator combines the per-replica `CASResult`s into
 * a single overall outcome (commit iff a strict majority committed).
 *
 * Tests:
 *   1. CAS via coordinator succeeds when majority acks.
 *   2. Concurrent CAS attempts on same key — at most one wins; others
 *      see the post-write current state.
 */

import { HintedHandoffQueue } from '../../../../src/messaging/handoff/HintedHandoffQueue';
import { QuorumProtocol } from '../../../../src/cluster/quorum/QuorumProtocol';
import {
  type ReplicaOp,
  type ResponseAggregator,
} from '../../../../src/cluster/quorum/types';
import { quorumFanOut } from '../../../../src/cluster/quorum/quorumFanOut';
import { RequestCoordinator } from '../../../../src/cluster/coordinator/RequestCoordinator';
import type { Partition } from '../../../../src/cluster/partition';
import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import {
  VersionedKVStoreCAS,
  type VersionedValue,
} from '../../../../src/cluster/conditional/VersionedKVStoreCAS';
import type { CASResult } from '../../../../src/cluster/conditional/ConditionalProtocol';

// ---------------------------------------------------------------------------
// Per-test fixture: 3 replicas, each with its own KVStore + CAS wrapper.
// ---------------------------------------------------------------------------

interface CASRequest {
  key: string;
  // We exercise the version-CAS path because consistent versions across
  // replicas are easier to reason about than value-CAS over per-replica
  // canonical encodings.
  expectedVersion: number;
  next: string | undefined;
}

interface ReplicaCASResp {
  replicaId: string;
  result: CASResult<string>;
}

function stringCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function partitionWithThreeReplicas(): Partition<unknown> {
  return {
    id: 'p1',
    keyRange: { lo: null, hi: null },
    owner: 'r1',
    replicas: ['r2', 'r3'],
    replicationPolicy: { kind: 'quorum', rf: 3, r: 2, w: 2 },
    version: 1,
  };
}

/**
 * Aggregator: a CAS commit is "real" iff a strict majority of replicas
 * commit at the same post-version. Otherwise return any aborted result
 * (with the current state from one of the replicas).
 *
 * This mirrors how a real consumer would treat per-replica CAS outcomes
 * under a quorum protocol — the protocol layer already guarantees we
 * received >= W replies before we reach the aggregator.
 */
function makeAggregator(majority: number): ResponseAggregator<ReplicaCASResp> {
  return {
    aggregate(responses: readonly ReplicaCASResp[]): ReplicaCASResp {
      const committed = responses.filter((r) => r.result.kind === 'committed');
      if (committed.length >= majority) {
        // First committed is fine — they should all agree on (value, version).
        return committed[0];
      }
      // No quorum on commit — surface an aborted view. Prefer an aborted
      // response so the caller sees the current value.
      const aborted = responses.find((r) => r.result.kind === 'aborted');
      return aborted ?? responses[0];
    },
  };
}

interface ReplicaFixture {
  id: string;
  store: MemoryKVStore<string, VersionedValue<string>>;
  cas: VersionedKVStoreCAS<string, string>;
}

function makeReplica(id: string): ReplicaFixture {
  const store = new MemoryKVStore<string, VersionedValue<string>>({
    compare: stringCompare,
  });
  const cas = new VersionedKVStoreCAS<string, string>({ store });
  return { id, store, cas };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('VersionedKVStoreCAS × RequestCoordinator × QuorumProtocol', () => {
  let handoff: HintedHandoffQueue;
  let replicas: ReplicaFixture[];

  beforeEach(async () => {
    handoff = new HintedHandoffQueue({
      retentionMs: 60_000,
      maxQueueDepth: 100,
    });
    await handoff.start();
    replicas = ['r1', 'r2', 'r3'].map(makeReplica);
  });

  afterEach(async () => {
    await handoff.stop();
  });

  function buildCoordinator() {
    const byId = new Map(replicas.map((r) => [r.id, r] as const));

    const replicaOp: ReplicaOp<CASRequest, ReplicaCASResp> = async (
      replicaId,
      req,
    ) => {
      const fixture = byId.get(replicaId);
      if (!fixture) throw new Error(`unknown replica ${replicaId}`);
      const result = await fixture.cas.casVersion(
        req.key,
        req.expectedVersion,
        req.next,
      );
      return { replicaId, result };
    };

    const protocol = new QuorumProtocol<CASRequest, ReplicaCASResp>({
      replicaOp,
      aggregator: makeAggregator(2),
      handoff,
      localNodeId: 'r1',
    });

    const partition = partitionWithThreeReplicas();
    const coord = new RequestCoordinator<CASRequest, ReplicaCASResp>({
      resolvePartition: () => partition,
      fanOut: quorumFanOut(protocol, { timeoutMs: 5_000 }),
    });
    return { coord, partition };
  }

  test('CAS via coordinator succeeds when majority acks', async () => {
    const { coord } = buildCoordinator();

    const resp = await coord.coordinate(
      { key: 'k1', expectedVersion: 0, next: 'v1' },
      { consistency: 'QUORUM', timeoutMs: 5_000 },
    );

    expect(resp.result.kind).toBe('committed');
    if (resp.result.kind === 'committed') {
      expect(resp.result.value).toBe('v1');
      expect(resp.result.version).toBe(1);
    }

    // Each replica processed the CAS locally — verify their stores
    // converged. (QuorumProtocol fans out to all RF replicas regardless
    // of the consistency level; the level only governs the ack
    // threshold.)
    for (const r of replicas) {
      const v = await r.store.get('k1');
      expect(v).toEqual({ value: 'v1', version: 1 });
    }
  }, 15_000);

  test('majority unavailable → coordinator surfaces failure', async () => {
    // Two of three replicas reject; only one can ack — quorum (2) is
    // unreachable. The protocol throws QuorumNotReachedError.
    const byId = new Map(replicas.map((r) => [r.id, r] as const));
    const replicaOp: ReplicaOp<CASRequest, ReplicaCASResp> = async (
      replicaId,
      req,
    ) => {
      if (replicaId === 'r2' || replicaId === 'r3') {
        throw new Error(`${replicaId} unavailable`);
      }
      const fixture = byId.get(replicaId)!;
      const result = await fixture.cas.casVersion(
        req.key,
        req.expectedVersion,
        req.next,
      );
      return { replicaId, result };
    };

    const protocol = new QuorumProtocol<CASRequest, ReplicaCASResp>({
      replicaOp,
      aggregator: makeAggregator(2),
      handoff,
      localNodeId: 'r1',
    });
    const partition = partitionWithThreeReplicas();
    const coord = new RequestCoordinator<CASRequest, ReplicaCASResp>({
      resolvePartition: () => partition,
      fanOut: quorumFanOut(protocol, { timeoutMs: 1_500 }),
    });

    await expect(
      coord.coordinate(
        { key: 'k1', expectedVersion: 0, next: 'v1' },
        { consistency: 'QUORUM', timeoutMs: 1_500 },
      ),
    ).rejects.toThrow(/quorum not reached/);
  }, 15_000);

  test('concurrent CAS on same key — at most one commit wins; others see post-write state', async () => {
    const { coord } = buildCoordinator();

    // Fire 5 concurrent CAS attempts, all expecting version 0 (i.e.,
    // "I want to be the first writer"). Each replica's local
    // VersionedKVStoreCAS serializes per-key, so on each replica the
    // FIRST request to land is the only one that commits there — the
    // rest abort because the version moved.
    //
    // QuorumProtocol fans out each top-level request to all 3 replicas
    // in parallel, and aggregates per-request. Net effect: across all
    // 5 requests, exactly one will see a quorum of `committed` results.
    // The remaining 4 will aggregate to `aborted` because at most 1
    // replica per request was first-in-line.
    //
    // (Strictly speaking, the order in which the per-replica queues
    // pick up the 5 fan-outs can vary; what's invariant is that at most
    // one request observes (≥majority) committed. Here the in-process
    // ordering is deterministic enough that exactly one wins.)
    const reqs: CASRequest[] = Array.from({ length: 5 }, (_, i) => ({
      key: 'kc',
      expectedVersion: 0,
      next: `winner-${i}`,
    }));
    const results = await Promise.all(
      reqs.map((req) =>
        coord.coordinate(req, { consistency: 'QUORUM', timeoutMs: 5_000 }),
      ),
    );

    const committed = results.filter((r) => r.result.kind === 'committed');
    const aborted = results.filter((r) => r.result.kind === 'aborted');

    expect(committed.length).toBeLessThanOrEqual(1);
    // We expect at least one commit since all replicas are healthy.
    expect(committed.length).toBe(1);
    expect(aborted.length).toBe(4);

    // All aborts should report current version >= 1 (i.e., somebody
    // else already won) and current value matching one of the inputs.
    for (const r of aborted) {
      expect(r.result.kind).toBe('aborted');
      if (r.result.kind === 'aborted') {
        expect(r.result.reason).toBe('mismatch');
        expect(r.result.currentVersion).toBeGreaterThanOrEqual(1);
        expect(typeof r.result.current).toBe('string');
      }
    }

    // All replicas converged on the same final value+version.
    const finals = await Promise.all(replicas.map((r) => r.store.get('kc')));
    expect(finals.every((f) => f?.version === 1)).toBe(true);
    const value = finals[0]?.value;
    expect(finals.every((f) => f?.value === value)).toBe(true);
  }, 20_000);
});
