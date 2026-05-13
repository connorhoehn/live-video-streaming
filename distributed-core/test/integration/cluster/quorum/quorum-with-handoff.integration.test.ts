/**
 * B2 — `QuorumProtocol` × `HintedHandoffQueue` integration test.
 *
 * Wires a real `HintedHandoffQueue` (backed by `InMemoryQueueStore`) to
 * `QuorumProtocol`. Three mock replicas; replica #2 is "down" so its
 * `replicaOp` rejects. After the quorum write succeeds with R+W=2 of 3,
 * the queue must contain exactly one hint targeting replica #2. When
 * replica #2 is "marked ALIVE" (the test simulates this by switching its
 * `replicaOp` behavior), draining the queue calls `replicaOp` for it.
 */

import { HintedHandoffQueue } from '../../../../src/messaging/handoff/HintedHandoffQueue';
import { QuorumProtocol } from '../../../../src/cluster/quorum/QuorumProtocol';
import {
  type ReplicaOp,
  type ResponseAggregator,
} from '../../../../src/cluster/quorum/types';
import type { Partition } from '../../../../src/cluster/partition';
import { quorumFanOut } from '../../../../src/cluster/quorum/quorumFanOut';
import { RequestCoordinator } from '../../../../src/cluster/coordinator/RequestCoordinator';

interface WriteReq {
  key: string;
  value: string;
}

const okAggregator: ResponseAggregator<{ ok: true; from: string }> = {
  aggregate: (responses) => responses[0],
};

function rfThreePartition(): Partition<unknown> {
  return {
    id: 'p1',
    keyRange: { lo: null, hi: null },
    owner: 'r1',
    replicas: ['r2', 'r3'],
    replicationPolicy: { kind: 'quorum', rf: 3, r: 2, w: 2 },
    version: 1,
  };
}

describe('QuorumProtocol × HintedHandoffQueue integration', () => {
  let handoff: HintedHandoffQueue;

  beforeEach(async () => {
    handoff = new HintedHandoffQueue({
      retentionMs: 60_000,
      maxQueueDepth: 100,
    });
    await handoff.start();
  });

  afterEach(async () => {
    await handoff.stop();
  });

  test('QUORUM write succeeds with 2 of 3; replica #2 gets a hint; drain replays it', async () => {
    // Track calls so we can flip replica #2's behavior at "recovery".
    const calls: Array<{ replica: string; req: WriteReq }> = [];
    let r2IsDown = true;

    const replicaOp: ReplicaOp<WriteReq, { ok: true; from: string }> = async (
      replica,
      req,
    ) => {
      calls.push({ replica, req });
      if (replica === 'r2' && r2IsDown) {
        throw new Error('replica 2 is down');
      }
      return { ok: true, from: replica };
    };

    const protocol = new QuorumProtocol<WriteReq, { ok: true; from: string }>(
      {
        replicaOp,
        aggregator: okAggregator,
        handoff,
        localNodeId: 'r1',
        // Custom serializer so the integration test can decode the hint
        // payload deterministically.
        serializeHint: (req) => JSON.stringify(req),
      },
    );

    const partition = rfThreePartition();
    const req: WriteReq = { key: 'k1', value: 'v1' };

    // Use the B1 adapter to verify quorumFanOut composes.
    const coord = new RequestCoordinator<
      WriteReq,
      { ok: true; from: string }
    >({
      resolvePartition: () => partition,
      fanOut: quorumFanOut(protocol, { timeoutMs: 2000 }),
    });

    const result = await coord.coordinate(req, {
      consistency: 'QUORUM',
      timeoutMs: 2000,
    });
    expect(result.ok).toBe(true);

    // The protocol fired against all 3 replicas.
    const replicasCalled = calls.map((c) => c.replica).sort();
    expect(replicasCalled).toEqual(['r1', 'r2', 'r3']);

    // Hint queue has exactly one hint targeting r2.
    expect(handoff.size()).toBe(1);
    expect(handoff.sizeFor('r2')).toBe(1);

    // Recovery: r2 is now ALIVE. Drain the queue and replay each hint
    // through replicaOp.
    r2IsDown = false;
    let drained = 0;
    for await (const hint of handoff.drain('r2')) {
      const decoded = JSON.parse(hint.payload.toString('utf8')) as WriteReq;
      const resp = await replicaOp('r2', decoded, new AbortController().signal);
      expect(resp).toEqual({ ok: true, from: 'r2' });
      await handoff.ack(hint.id);
      drained++;
    }
    expect(drained).toBe(1);
    expect(handoff.size()).toBe(0);

    // Sanity: r2 was called once during the drain (in addition to the
    // initial failed call).
    const r2Calls = calls.filter((c) => c.replica === 'r2').length;
    expect(r2Calls).toBe(2);
  }, 10_000);
});
