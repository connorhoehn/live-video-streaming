/**
 * B1 — RequestCoordinator integration test.
 *
 * Wires the coordinator to a mock fan-out that talks to N in-process
 * "replicas" — confirms the full request lifecycle, including:
 *
 *   - fan-out across multiple replicas under different consistency levels
 *   - aggregation when N >= R replicas respond
 *   - abort signal propagation: when the coordinator times out, all
 *     in-flight replica calls receive abort
 */

import {
  CoordinatorTimeoutError,
  RequestCoordinator,
} from '../../../../src/cluster/coordinator';
import type { Partition, ReplicationPolicy } from '../../../../src/cluster/partition';
import type { ConsistencyLevel } from '../../../../src/cluster/consistency';

// ---------------------------------------------------------------------------
// Mock replica + fan-out
// ---------------------------------------------------------------------------

interface ReadReq {
  key: string;
}
interface ReadResp {
  key: string;
  value: string;
  fromReplicas: string[];
}

interface MockReplica {
  id: string;
  /** Number of times this replica's read was invoked. */
  invocations: number;
  /** Number of times this replica's signal aborted. */
  aborts: number;
  /** Whether this replica should hang until aborted. */
  hang: boolean;
  /** Latency (ms) before resolving. Ignored when hang=true. */
  latencyMs: number;
  /** Optional override for the replica's response value. */
  value?: string;
}

function makeReplicas(ids: string[]): MockReplica[] {
  return ids.map((id) => ({
    id,
    invocations: 0,
    aborts: 0,
    hang: false,
    latencyMs: 1,
  }));
}

function readFromReplica(
  replica: MockReplica,
  key: string,
  signal: AbortSignal,
): Promise<{ replicaId: string; key: string; value: string }> {
  replica.invocations++;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      replica.aborts++;
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = () => {
      replica.aborts++;
      reject(signal.reason ?? new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    if (replica.hang) {
      // Never resolves on its own; only via abort.
      return;
    }
    setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve({
        replicaId: replica.id,
        key,
        value: replica.value ?? `${replica.id}:${key}`,
      });
    }, replica.latencyMs);
  });
}

/**
 * Fan-out: dispatch the read to every replica (owner + replicas), wait
 * for the consistency-level-required N responses, return aggregated
 * value with the contributing replica ids.
 */
function makeFanOut(replicas: MockReplica[]) {
  const byId = new Map(replicas.map((r) => [r.id, r] as const));
  return async (
    partition: Partition<unknown>,
    consistency: ConsistencyLevel,
    req: ReadReq,
    signal: AbortSignal,
  ): Promise<ReadResp> => {
    const ids = [partition.owner, ...partition.replicas];
    const required = ((): number => {
      switch (consistency) {
        case 'ONE':
          return 1;
        case 'QUORUM':
          return Math.floor(ids.length / 2) + 1;
        case 'ALL':
          return ids.length;
        case 'LINEAR':
          // not exercised in this test, but defensive default
          return ids.length;
      }
    })();
    const promises = ids.map((id) => {
      const replica = byId.get(id)!;
      return readFromReplica(replica, req.key, signal);
    });
    // Wait for `required` successes; reject if too many fail.
    const results: { replicaId: string; key: string; value: string }[] = [];
    let failures = 0;
    return new Promise<ReadResp>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (!settled) {
          settled = true;
          reject(signal.reason ?? new Error('aborted'));
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promises.forEach((p) => {
        p.then(
          (r) => {
            if (settled) return;
            results.push(r);
            if (results.length >= required) {
              settled = true;
              signal.removeEventListener('abort', onAbort);
              // Aggregator: pick first; collect contributing replicas.
              resolve({
                key: r.key,
                value: results[0].value,
                fromReplicas: results.map((x) => x.replicaId),
              });
            }
          },
          () => {
            if (settled) return;
            failures++;
            if (failures > ids.length - required) {
              settled = true;
              signal.removeEventListener('abort', onAbort);
              reject(new Error('not enough replicas responded'));
            }
          },
        );
      });
    });
  };
}

function makePartition(policy: ReplicationPolicy): Partition<unknown> {
  return {
    id: 'p1',
    keyRange: { lo: null, hi: null },
    owner: 'r1',
    replicas: ['r2', 'r3'],
    replicationPolicy: policy,
    version: 1,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RequestCoordinator + mock fan-out (integration)', () => {
  it('ONE: returns after first replica responds', async () => {
    const replicas = makeReplicas(['r1', 'r2', 'r3']);
    replicas[0].latencyMs = 5;
    replicas[1].latencyMs = 50;
    replicas[2].latencyMs = 50;
    const fanOut = makeFanOut(replicas);
    const partition = makePartition({ kind: 'quorum', rf: 3, r: 1, w: 1 });
    const coord = new RequestCoordinator<ReadReq, ReadResp>({
      resolvePartition: () => partition,
      fanOut,
    });

    const resp = await coord.coordinate({ key: 'k' }, { consistency: 'ONE' });
    expect(resp.key).toBe('k');
    expect(resp.fromReplicas.length).toBeGreaterThanOrEqual(1);
  });

  it('QUORUM: waits for majority before resolving', async () => {
    const replicas = makeReplicas(['r1', 'r2', 'r3']);
    replicas[0].latencyMs = 1;
    replicas[1].latencyMs = 1;
    replicas[2].latencyMs = 1;
    const fanOut = makeFanOut(replicas);
    const partition = makePartition({ kind: 'quorum', rf: 3, r: 2, w: 2 });
    const coord = new RequestCoordinator<ReadReq, ReadResp>({
      resolvePartition: () => partition,
      fanOut,
    });

    const resp = await coord.coordinate({ key: 'k' }, { consistency: 'QUORUM' });
    expect(resp.fromReplicas.length).toBeGreaterThanOrEqual(2);
  });

  it('ALL: requires every replica to respond', async () => {
    const replicas = makeReplicas(['r1', 'r2', 'r3']);
    replicas.forEach((r) => (r.latencyMs = 1));
    const fanOut = makeFanOut(replicas);
    const partition = makePartition({ kind: 'quorum', rf: 3, r: 3, w: 3 });
    const coord = new RequestCoordinator<ReadReq, ReadResp>({
      resolvePartition: () => partition,
      fanOut,
    });

    const resp = await coord.coordinate({ key: 'k' }, { consistency: 'ALL' });
    expect(resp.fromReplicas.length).toBe(3);
    expect(replicas.every((r) => r.invocations === 1)).toBe(true);
  });

  it('propagates abort to in-flight replica calls on coordinator timeout', async () => {
    const replicas = makeReplicas(['r1', 'r2', 'r3']);
    // All replicas hang until aborted.
    replicas.forEach((r) => (r.hang = true));
    const fanOut = makeFanOut(replicas);
    const partition = makePartition({ kind: 'quorum', rf: 3, r: 2, w: 2 });
    const coord = new RequestCoordinator<ReadReq, ReadResp>({
      resolvePartition: () => partition,
      fanOut,
    });

    await expect(
      coord.coordinate({ key: 'k' }, { consistency: 'QUORUM', timeoutMs: 25 }),
    ).rejects.toBeInstanceOf(CoordinatorTimeoutError);

    // Allow microtasks to drain abort listeners.
    await new Promise((r) => setImmediate(r));

    expect(replicas.every((r) => r.invocations === 1)).toBe(true);
    expect(replicas.every((r) => r.aborts === 1)).toBe(true);
  });

  it('does not abort replicas when fan-out resolves under timeout', async () => {
    const replicas = makeReplicas(['r1', 'r2', 'r3']);
    replicas.forEach((r) => (r.latencyMs = 5));
    const fanOut = makeFanOut(replicas);
    const partition = makePartition({ kind: 'quorum', rf: 3, r: 2, w: 2 });
    const coord = new RequestCoordinator<ReadReq, ReadResp>({
      resolvePartition: () => partition,
      fanOut,
    });

    const resp = await coord.coordinate(
      { key: 'k' },
      { consistency: 'QUORUM', timeoutMs: 200 },
    );
    expect(resp.fromReplicas.length).toBeGreaterThanOrEqual(2);
    expect(replicas.every((r) => r.aborts === 0)).toBe(true);
  });
});
