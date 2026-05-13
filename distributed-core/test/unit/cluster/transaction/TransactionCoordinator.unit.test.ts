/**
 * TransactionCoordinator unit tests — Phase C4.
 *
 * Mocks `executor` and `sequencer`. Verifies:
 *
 *   - One executor call per op, dispatched in submission order.
 *   - Order propagation: txOrder is monotonic across submitted txs.
 *   - Executor throws → step recorded as 'failed', subsequent ops
 *     still attempted, aggregate status is 'aborted' (no rollback).
 *   - Empty op list: degenerate-but-valid → no executor calls,
 *     status committed.
 *   - `partitionForOp` is the per-op routing seam (the contract
 *     refinement the brief calls out).
 */

import { TransactionCoordinator } from '../../../../src/cluster/transaction/TransactionCoordinator';
import { LocalSequencer } from '../../../../src/cluster/transaction/TransactionSequencer';
import type { TransactionExecutor } from '../../../../src/cluster/transaction/TransactionExecutor';
import type {
  PartitionId,
  Transaction,
  TransactionStepResult,
} from '../../../../src/cluster/transaction/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface KvOp {
  readonly partition: PartitionId;
  readonly key: string;
  readonly value: number;
}

interface ExecutorCall {
  readonly partitionId: PartitionId;
  readonly op: KvOp;
  readonly txOrder: number;
}

class RecordingExecutor implements TransactionExecutor<KvOp> {
  readonly calls: ExecutorCall[] = [];
  /** Map of (partitionId, opIndex) -> error to throw. */
  private failures = new Map<string, Error>();

  failOn(partitionId: PartitionId, opIndex: number, err: Error): void {
    this.failures.set(`${partitionId}:${opIndex}`, err);
  }

  async apply(
    partitionId: PartitionId,
    op: KvOp,
    txOrder: number,
  ): Promise<TransactionStepResult> {
    const opIndex = this.calls.filter((c) => c.partitionId === partitionId).length;
    this.calls.push({ partitionId, op, txOrder });
    const failure = this.failures.get(`${partitionId}:${opIndex}`);
    if (failure) throw failure;
    return { partitionId, status: 'ok' };
  }
}

function makeCoordinator(executor: TransactionExecutor<KvOp>) {
  const sequencer = new LocalSequencer();
  const coordinator = new TransactionCoordinator<KvOp>({
    sequencer,
    executor,
    partitionsFor: (tx) => Array.from(new Set(tx.ops.map((op) => op.partition))),
    partitionForOp: (op) => op.partition,
  });
  return { coordinator, sequencer };
}

function tx(id: string, ops: KvOp[]): Transaction<KvOp> {
  return { id, ops };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TransactionCoordinator', () => {
  it('1-op tx hitting partition A: 1 executor call, status committed', async () => {
    const executor = new RecordingExecutor();
    const { coordinator } = makeCoordinator(executor);

    const result = await coordinator.submit(
      tx('tx-1', [{ partition: 'A', key: 'k1', value: 1 }]),
    );

    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0].partitionId).toBe('A');
    expect(executor.calls[0].txOrder).toBe(0);
    expect(result.status).toBe('committed');
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toEqual({ partitionId: 'A', status: 'ok' });
  });

  it('3-op tx (2 on A, 1 on B): 3 executor calls in submission order, all committed', async () => {
    const executor = new RecordingExecutor();
    const { coordinator } = makeCoordinator(executor);

    const ops: KvOp[] = [
      { partition: 'A', key: 'k1', value: 1 },
      { partition: 'B', key: 'k2', value: 2 },
      { partition: 'A', key: 'k3', value: 3 },
    ];
    const result = await coordinator.submit(tx('tx-1', ops));

    expect(executor.calls).toHaveLength(3);
    expect(executor.calls.map((c) => c.partitionId)).toEqual(['A', 'B', 'A']);
    expect(executor.calls.map((c) => c.op.key)).toEqual(['k1', 'k2', 'k3']);
    expect(executor.calls.every((c) => c.txOrder === 0)).toBe(true);
    expect(result.status).toBe('committed');
    expect(result.steps).toHaveLength(3);
    expect(result.steps.every((s) => s.status === 'ok')).toBe(true);
  });

  it('executor throws on op 2: subsequent ops still attempted, status aborted, abort step recorded', async () => {
    const executor = new RecordingExecutor();
    const boom = new Error('boom');
    // Fail the first op routed to partition B (op index 0 within B).
    executor.failOn('B', 0, boom);
    const { coordinator } = makeCoordinator(executor);

    const ops: KvOp[] = [
      { partition: 'A', key: 'k1', value: 1 },
      { partition: 'B', key: 'k2', value: 2 }, // throws
      { partition: 'A', key: 'k3', value: 3 }, // still attempted
    ];
    const result = await coordinator.submit(tx('tx-1', ops));

    // All three executor calls happened, in submission order. The
    // failure does NOT short-circuit — Calvin requires a deterministic
    // apply sequence on every replica.
    expect(executor.calls).toHaveLength(3);
    expect(executor.calls.map((c) => c.partitionId)).toEqual(['A', 'B', 'A']);

    expect(result.status).toBe('aborted');
    expect(result.steps).toHaveLength(3);
    expect(result.steps[0].status).toBe('ok');
    expect(result.steps[1]).toMatchObject({
      partitionId: 'B',
      status: 'failed',
      error: boom,
    });
    expect(result.steps[2].status).toBe('ok');
  });

  it('order propagation: txOrder increases monotonically across submitted txs', async () => {
    const executor = new RecordingExecutor();
    const { coordinator } = makeCoordinator(executor);

    await coordinator.submit(tx('tx-1', [{ partition: 'A', key: 'a', value: 1 }]));
    await coordinator.submit(tx('tx-2', [{ partition: 'B', key: 'b', value: 2 }]));
    await coordinator.submit(tx('tx-3', [{ partition: 'A', key: 'c', value: 3 }]));

    expect(executor.calls.map((c) => c.txOrder)).toEqual([0, 1, 2]);
  });

  it('partitionsFor returning empty array: no executor calls, status committed (degenerate)', async () => {
    const executor = new RecordingExecutor();
    const sequencer = new LocalSequencer();
    const coordinator = new TransactionCoordinator<KvOp>({
      sequencer,
      executor,
      partitionsFor: () => [],
      partitionForOp: (op) => op.partition,
    });

    const result = await coordinator.submit(tx('tx-empty', []));

    expect(executor.calls).toHaveLength(0);
    expect(result.status).toBe('committed');
    expect(result.steps).toHaveLength(0);
    // Sequencer still advanced — every submitted tx gets an order.
    expect(sequencer.current()).toBe(1);
  });

  it('partitionForOp routes per-op (contract refinement)', async () => {
    const executor = new RecordingExecutor();
    const sequencer = new LocalSequencer();
    // Custom partitionForOp: route by key prefix, not by op.partition,
    // proving the seam is consulted per-op.
    const coordinator = new TransactionCoordinator<KvOp>({
      sequencer,
      executor,
      partitionsFor: () => ['X', 'Y'],
      partitionForOp: (op) => (op.key.startsWith('x') ? 'X' : 'Y'),
    });

    const ops: KvOp[] = [
      { partition: 'A', key: 'x1', value: 1 },
      { partition: 'A', key: 'y1', value: 2 },
      { partition: 'A', key: 'x2', value: 3 },
    ];
    await coordinator.submit(tx('tx-routed', ops));

    expect(executor.calls.map((c) => c.partitionId)).toEqual(['X', 'Y', 'X']);
  });

  it('non-Error throw is wrapped into an Error in the step result', async () => {
    const executor: TransactionExecutor<KvOp> = {
      async apply() {
        // eslint-disable-next-line no-throw-literal
        throw 'bare-string-failure';
      },
    };
    const sequencer = new LocalSequencer();
    const coordinator = new TransactionCoordinator<KvOp>({
      sequencer,
      executor,
      partitionsFor: (tx) => Array.from(new Set(tx.ops.map((o) => o.partition))),
      partitionForOp: (op) => op.partition,
    });

    const result = await coordinator.submit(
      tx('tx-bad', [{ partition: 'A', key: 'k', value: 1 }]),
    );

    expect(result.status).toBe('aborted');
    expect(result.steps[0].status).toBe('failed');
    expect(result.steps[0].error).toBeInstanceOf(Error);
    expect(result.steps[0].error?.message).toBe('bare-string-failure');
  });
});
