/**
 * Two-partition transaction integration test — Phase C4.
 *
 * Wires:
 *   - LocalSequencer for global ordering.
 *   - In-memory K/V Map per partition (A, B).
 *   - Executor that mutates the right partition's map deterministically.
 *
 * Verifies:
 *   - A tx with one op per partition mutates both maps.
 *   - Two interleaved txs each touching both partitions land in
 *     deterministic order on every partition (txOrder threaded
 *     through; ops apply in submission order within each tx).
 */

import { TransactionCoordinator } from '../../../../src/cluster/transaction/TransactionCoordinator';
import { LocalSequencer } from '../../../../src/cluster/transaction/TransactionSequencer';
import type { TransactionExecutor } from '../../../../src/cluster/transaction/TransactionExecutor';
import type {
  PartitionId,
  Transaction,
  TransactionStepResult,
} from '../../../../src/cluster/transaction/types';

interface KvOp {
  readonly partition: PartitionId;
  readonly type: 'put';
  readonly key: string;
  readonly value: string;
}

/**
 * Per-partition K/V backed by in-memory Maps. Records the order in
 * which each partition saw `(txOrder, key, value)` triples so we can
 * assert deterministic ordering.
 */
class TwoPartitionKvExecutor implements TransactionExecutor<KvOp> {
  readonly partitions = new Map<PartitionId, Map<string, string>>();
  readonly applyLog = new Map<PartitionId, Array<{ txOrder: number; key: string; value: string }>>();

  constructor(partitionIds: readonly PartitionId[]) {
    for (const id of partitionIds) {
      this.partitions.set(id, new Map());
      this.applyLog.set(id, []);
    }
  }

  async apply(
    partitionId: PartitionId,
    op: KvOp,
    txOrder: number,
  ): Promise<TransactionStepResult> {
    const partition = this.partitions.get(partitionId);
    const log = this.applyLog.get(partitionId);
    if (!partition || !log) {
      return {
        partitionId,
        status: 'failed',
        error: new Error(`unknown partition ${partitionId}`),
      };
    }
    if (op.type === 'put') {
      partition.set(op.key, op.value);
      log.push({ txOrder, key: op.key, value: op.value });
    }
    return { partitionId, status: 'ok' };
  }
}

function tx(id: string, ops: KvOp[]): Transaction<KvOp> {
  return { id, ops };
}

describe('two-partition transaction integration', () => {
  it('mutates both partitions when a tx spans them', async () => {
    const executor = new TwoPartitionKvExecutor(['A', 'B']);
    const sequencer = new LocalSequencer();
    const coordinator = new TransactionCoordinator<KvOp>({
      sequencer,
      executor,
      partitionsFor: (tx) =>
        Array.from(new Set(tx.ops.map((o) => o.partition))),
      partitionForOp: (op) => op.partition,
    });

    const result = await coordinator.submit(
      tx('tx-1', [
        { partition: 'A', type: 'put', key: 'a-key', value: 'a-val' },
        { partition: 'B', type: 'put', key: 'b-key', value: 'b-val' },
      ]),
    );

    expect(result.status).toBe('committed');
    expect(executor.partitions.get('A')!.get('a-key')).toBe('a-val');
    expect(executor.partitions.get('B')!.get('b-key')).toBe('b-val');
  });

  it('two interleaved txs each touching both partitions land in deterministic order', async () => {
    const executor = new TwoPartitionKvExecutor(['A', 'B']);
    const sequencer = new LocalSequencer();
    const coordinator = new TransactionCoordinator<KvOp>({
      sequencer,
      executor,
      partitionsFor: (tx) =>
        Array.from(new Set(tx.ops.map((o) => o.partition))),
      partitionForOp: (op) => op.partition,
    });

    // Submit two txs back-to-back; each touches both partitions.
    // tx-1 writes 'first'; tx-2 writes 'second' to the same keys.
    const r1 = await coordinator.submit(
      tx('tx-1', [
        { partition: 'A', type: 'put', key: 'shared', value: 'first' },
        { partition: 'B', type: 'put', key: 'shared', value: 'first' },
      ]),
    );
    const r2 = await coordinator.submit(
      tx('tx-2', [
        { partition: 'A', type: 'put', key: 'shared', value: 'second' },
        { partition: 'B', type: 'put', key: 'shared', value: 'second' },
      ]),
    );

    expect(r1.status).toBe('committed');
    expect(r2.status).toBe('committed');

    // Final values reflect the last writer (tx-2) on both partitions.
    expect(executor.partitions.get('A')!.get('shared')).toBe('second');
    expect(executor.partitions.get('B')!.get('shared')).toBe('second');

    // Apply log on both partitions reflects monotonic txOrder + same
    // logical sequence — Calvin's determinism guarantee.
    const logA = executor.applyLog.get('A')!;
    const logB = executor.applyLog.get('B')!;
    expect(logA.map((e) => e.txOrder)).toEqual([0, 1]);
    expect(logB.map((e) => e.txOrder)).toEqual([0, 1]);
    expect(logA.map((e) => e.value)).toEqual(['first', 'second']);
    expect(logB.map((e) => e.value)).toEqual(['first', 'second']);
  });

  it('a tx with three ops (2 on A, 1 on B) applies all and aggregates ok', async () => {
    const executor = new TwoPartitionKvExecutor(['A', 'B']);
    const sequencer = new LocalSequencer();
    const coordinator = new TransactionCoordinator<KvOp>({
      sequencer,
      executor,
      partitionsFor: (tx) =>
        Array.from(new Set(tx.ops.map((o) => o.partition))),
      partitionForOp: (op) => op.partition,
    });

    const result = await coordinator.submit(
      tx('tx-mixed', [
        { partition: 'A', type: 'put', key: 'a1', value: 'v1' },
        { partition: 'B', type: 'put', key: 'b1', value: 'v2' },
        { partition: 'A', type: 'put', key: 'a2', value: 'v3' },
      ]),
    );

    expect(result.status).toBe('committed');
    expect(result.steps).toHaveLength(3);

    expect(executor.partitions.get('A')!.size).toBe(2);
    expect(executor.partitions.get('A')!.get('a1')).toBe('v1');
    expect(executor.partitions.get('A')!.get('a2')).toBe('v3');
    expect(executor.partitions.get('B')!.size).toBe(1);
    expect(executor.partitions.get('B')!.get('b1')).toBe('v2');
  });
});
