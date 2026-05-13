/**
 * Coverage-gap tests for TransactionCoordinator (src/cluster/transaction/TransactionCoordinator.ts).
 * The existing test covers the main submit path, error wrapping, and routing.
 * This file covers lines 153-169 (metrics block):
 *   - metrics.counter('tx.submitted.total').inc()
 *   - metrics.counter('tx.committed.total').inc()  (status=committed)
 *   - metrics.counter('tx.aborted.total').inc()    (status=aborted)
 *   - metrics.histogram('tx.duration').observe()
 *   - metrics.gauge('tx.steps').set()
 */

import { TransactionCoordinator } from '../../../../src/cluster/transaction/TransactionCoordinator';
import { LocalSequencer } from '../../../../src/cluster/transaction/TransactionSequencer';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';
import type { TransactionExecutor } from '../../../../src/cluster/transaction/TransactionExecutor';
import type { TransactionStepResult } from '../../../../src/cluster/transaction/types';

type Op = { partition: string; key: string };

function makeCoordinator(executor: TransactionExecutor<Op>, metrics: MetricsRegistry) {
  return new TransactionCoordinator<Op>({
    sequencer: new LocalSequencer(),
    executor,
    partitionsFor: (tx) => Array.from(new Set(tx.ops.map((o) => o.partition))),
    partitionForOp: (op) => op.partition,
    metrics,
  });
}

const ok: TransactionExecutor<Op> = {
  async apply(partitionId): Promise<TransactionStepResult> {
    return { partitionId, status: 'ok' };
  },
};

const fail: TransactionExecutor<Op> = {
  async apply(partitionId): Promise<TransactionStepResult> {
    throw new Error('fail');
  },
};

describe('TransactionCoordinator — metrics (lines 153-169)', () => {
  it('increments tx.submitted.total and tx.committed.total on a successful tx', async () => {
    const metrics = new MetricsRegistry('test-node');
    const coord = makeCoordinator(ok, metrics);
    await coord.submit({ id: 't1', ops: [{ partition: 'A', key: 'k1' }] });

    const snap = metrics.getSnapshot();
    const names = snap.metrics.map((m) => m.name);
    expect(names).toContain('tx.submitted.total');
    expect(names).toContain('tx.committed.total');
    expect(names).toContain('tx.duration');
    expect(names).toContain('tx.steps');

    const submitted = snap.metrics.find((m) => m.name === 'tx.submitted.total');
    const committed = snap.metrics.find((m) => m.name === 'tx.committed.total');
    expect(submitted?.value).toBe(1);
    expect(committed?.value).toBe(1);
  });

  it('increments tx.aborted.total when a step fails', async () => {
    const metrics = new MetricsRegistry('test-node');
    const coord = makeCoordinator(fail, metrics);
    const result = await coord.submit({ id: 't2', ops: [{ partition: 'A', key: 'k1' }] });

    expect(result.status).toBe('aborted');

    const snap = metrics.getSnapshot();
    const aborted = snap.metrics.find((m) => m.name === 'tx.aborted.total');
    expect(aborted?.value).toBe(1);
    const committed = snap.metrics.find((m) => m.name === 'tx.committed.total');
    expect(committed).toBeUndefined();
  });

  it('sets tx.steps gauge to the number of ops in the transaction', async () => {
    const metrics = new MetricsRegistry('test-node');
    const coord = makeCoordinator(ok, metrics);
    await coord.submit({
      id: 't3',
      ops: [{ partition: 'A', key: 'k1' }, { partition: 'B', key: 'k2' }, { partition: 'A', key: 'k3' }],
    });

    const snap = metrics.getSnapshot();
    const steps = snap.metrics.find((m) => m.name === 'tx.steps');
    expect(steps?.value).toBe(3);
  });
});
