/**
 * TwoPhaseTransactionCoordinator unit tests — Handoff 5.
 *
 * Verifies:
 *   1. Happy path (multi-partition commit)
 *   2. Conflict abort
 *   3. Condition-failed abort
 *   4. Timeout during prepare
 *   5. Idempotency cache hit
 *   6. Idempotency expiry
 *   7. Deterministic lock ordering (sorted partition IDs)
 *   8. Concurrent transactions with conflict
 *   9. Best-effort rollback (rollback errors swallowed)
 *  10. Commit failure handling (still returns committed)
 */

import { TwoPhaseTransactionCoordinator } from '../../../../src/cluster/transaction/TwoPhaseTransactionCoordinator';
import type {
  TwoPhaseTransaction,
  TwoPhaseTransactionResult,
} from '../../../../src/cluster/transaction/TwoPhaseTransactionCoordinator';
import type { TwoPhaseTransactionExecutor, PrepareResult } from '../../../../src/cluster/transaction/TwoPhaseTransactionExecutor';
import { InMemoryIdempotencyStore } from '../../../../src/cluster/transaction/IdempotencyStore';
import type { PartitionId } from '../../../../src/cluster/transaction/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface TestOp {
  readonly partition: PartitionId;
  readonly key: string;
  readonly value: number;
}

function partitionForOp(op: TestOp): PartitionId {
  return op.partition;
}

function makeTx(id: string, ops: TestOp[], token?: string): TwoPhaseTransaction<TestOp> {
  return { id, ops, clientRequestToken: token };
}

function makeExecutor(overrides?: Partial<TwoPhaseTransactionExecutor<TestOp>>): TwoPhaseTransactionExecutor<TestOp> & {
  prepareCalls: Array<{ partitionId: PartitionId; ops: readonly TestOp[] }>;
  commitCalls: Array<{ partitionId: PartitionId; lockToken: string }>;
  rollbackCalls: Array<{ partitionId: PartitionId; lockToken: string }>;
} {
  const prepareCalls: Array<{ partitionId: PartitionId; ops: readonly TestOp[] }> = [];
  const commitCalls: Array<{ partitionId: PartitionId; lockToken: string }> = [];
  const rollbackCalls: Array<{ partitionId: PartitionId; lockToken: string }> = [];

  return {
    prepareCalls,
    commitCalls,
    rollbackCalls,
    prepare: overrides?.prepare ?? jest.fn(async (partitionId: PartitionId, ops: readonly TestOp[]): Promise<PrepareResult> => {
      prepareCalls.push({ partitionId, ops });
      return { partitionId, status: 'prepared', lockToken: `lock-${partitionId}` };
    }),
    commit: overrides?.commit ?? jest.fn(async (partitionId: PartitionId, lockToken: string): Promise<void> => {
      commitCalls.push({ partitionId, lockToken });
    }),
    rollback: overrides?.rollback ?? jest.fn(async (partitionId: PartitionId, lockToken: string): Promise<void> => {
      rollbackCalls.push({ partitionId, lockToken });
    }),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TwoPhaseTransactionCoordinator', () => {
  let stores: InMemoryIdempotencyStore[] = [];

  function createStore(): InMemoryIdempotencyStore {
    const store = new InMemoryIdempotencyStore();
    stores.push(store);
    return store;
  }

  afterEach(() => {
    for (const store of stores) store.dispose();
    stores = [];
  });

  // 1. Happy path
  it('commits when all partitions prepare successfully', async () => {
    const executor = makeExecutor();
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    const tx = makeTx('tx-1', [
      { partition: 'p-a', key: 'k1', value: 1 },
      { partition: 'p-b', key: 'k2', value: 2 },
    ]);

    const result = await coordinator.submit(tx);

    expect(result.id).toBe('tx-1');
    expect(result.status).toBe('committed');
    expect(result.prepareResults).toHaveLength(2);
    expect(result.prepareResults.every((r) => r.status === 'prepared')).toBe(true);
    expect(result.abortReason).toBeUndefined();

    // Verify commit was called for each partition
    expect(executor.commitCalls).toHaveLength(2);
    expect(executor.rollbackCalls).toHaveLength(0);
  });

  // 2. Conflict abort
  it('aborts and rolls back when a partition returns conflict', async () => {
    const prepareFn = jest.fn(async (partitionId: PartitionId, _ops: readonly TestOp[]): Promise<PrepareResult> => {
      if (partitionId === 'p-b') {
        return { partitionId, status: 'conflict' };
      }
      return { partitionId, status: 'prepared', lockToken: `lock-${partitionId}` };
    });

    const executor = makeExecutor({ prepare: prepareFn });
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    const tx = makeTx('tx-conflict', [
      { partition: 'p-a', key: 'k1', value: 1 },
      { partition: 'p-b', key: 'k2', value: 2 },
      { partition: 'p-c', key: 'k3', value: 3 },
    ]);

    const result = await coordinator.submit(tx);

    expect(result.status).toBe('aborted');
    expect(result.abortReason).toBe('conflict');
    // p-a should have been rolled back (it was prepared before p-b conflicted)
    expect(executor.rollbackCalls).toHaveLength(1);
    expect(executor.rollbackCalls[0]!.partitionId).toBe('p-a');
    // No commits
    expect(executor.commitCalls).toHaveLength(0);
  });

  // 3. Condition-failed abort
  it('aborts with condition-failed reason when a partition condition check fails', async () => {
    const prepareFn = jest.fn(async (partitionId: PartitionId, _ops: readonly TestOp[]): Promise<PrepareResult> => {
      if (partitionId === 'p-b') {
        return { partitionId, status: 'condition-failed' };
      }
      return { partitionId, status: 'prepared', lockToken: `lock-${partitionId}` };
    });

    const executor = makeExecutor({ prepare: prepareFn });
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    const tx = makeTx('tx-cond', [
      { partition: 'p-a', key: 'k1', value: 1 },
      { partition: 'p-b', key: 'k2', value: 2 },
    ]);

    const result = await coordinator.submit(tx);

    expect(result.status).toBe('aborted');
    expect(result.abortReason).toBe('condition-failed');
    expect(executor.rollbackCalls).toHaveLength(1);
    expect(executor.rollbackCalls[0]!.partitionId).toBe('p-a');
  });

  // 4. Timeout during prepare
  it('times out and rolls back prepared partitions when prepare hangs', async () => {
    const prepareFn = jest.fn(async (partitionId: PartitionId, _ops: readonly TestOp[]): Promise<PrepareResult> => {
      if (partitionId === 'p-b') {
        // Hang forever — will be interrupted by timeout
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return { partitionId, status: 'prepared', lockToken: 'never' };
      }
      return { partitionId, status: 'prepared', lockToken: `lock-${partitionId}` };
    });

    const executor = makeExecutor({ prepare: prepareFn });
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      timeoutMs: 50, // Very short timeout
      idempotencyStore: createStore(),
    });

    const tx = makeTx('tx-timeout', [
      { partition: 'p-a', key: 'k1', value: 1 },
      { partition: 'p-b', key: 'k2', value: 2 },
    ]);

    const result = await coordinator.submit(tx);

    expect(result.status).toBe('timeout');
    expect(result.abortReason).toBe('timeout');
    // p-a was prepared before the hang — it should be rolled back
    expect(executor.rollbackCalls).toHaveLength(1);
    expect(executor.rollbackCalls[0]!.partitionId).toBe('p-a');
  }, 10_000);

  // 5. Idempotency cache hit
  it('returns cached result for duplicate clientRequestToken', async () => {
    const executor = makeExecutor();
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    const tx = makeTx('tx-idem', [
      { partition: 'p-a', key: 'k1', value: 1 },
    ], 'req-token-123');

    const result1 = await coordinator.submit(tx);
    expect(result1.status).toBe('committed');

    // Reset call tracking
    executor.prepareCalls.length = 0;
    executor.commitCalls.length = 0;

    // Submit again with same token
    const result2 = await coordinator.submit(tx);
    expect(result2).toEqual(result1);
    // Executor should NOT have been called again
    expect(executor.prepareCalls).toHaveLength(0);
    expect(executor.commitCalls).toHaveLength(0);
  });

  // 6. Idempotency expiry
  it('re-executes after idempotency window expires', async () => {
    const store = createStore();
    const executor = makeExecutor();
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyWindowMs: 10, // 10ms window
      idempotencyStore: store,
    });

    const tx = makeTx('tx-expire', [
      { partition: 'p-a', key: 'k1', value: 1 },
    ], 'req-token-expire');

    await coordinator.submit(tx);

    // Wait for expiry
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Reset call tracking
    executor.prepareCalls.length = 0;
    executor.commitCalls.length = 0;

    // Submit again — should re-execute because token expired
    const result2 = await coordinator.submit(tx);
    expect(result2.status).toBe('committed');
    expect(executor.prepareCalls).toHaveLength(1);
  });

  // 7. Deterministic lock ordering
  it('prepares partitions in sorted order for deadlock prevention', async () => {
    const prepareOrder: PartitionId[] = [];
    const prepareFn = jest.fn(async (partitionId: PartitionId, _ops: readonly TestOp[]): Promise<PrepareResult> => {
      prepareOrder.push(partitionId);
      return { partitionId, status: 'prepared', lockToken: `lock-${partitionId}` };
    });

    const executor = makeExecutor({ prepare: prepareFn });
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    // Ops target partitions in reverse order
    const tx = makeTx('tx-order', [
      { partition: 'p-z', key: 'k1', value: 1 },
      { partition: 'p-a', key: 'k2', value: 2 },
      { partition: 'p-m', key: 'k3', value: 3 },
    ]);

    await coordinator.submit(tx);

    // Prepare should be called in sorted partition order
    expect(prepareOrder).toEqual(['p-a', 'p-m', 'p-z']);
  });

  // 8. Concurrent transactions with conflict
  it('handles concurrent transactions where one conflicts', async () => {
    let txCount = 0;
    const prepareFn = jest.fn(async (partitionId: PartitionId, _ops: readonly TestOp[]): Promise<PrepareResult> => {
      txCount++;
      // Second transaction hitting p-shared gets a conflict
      if (partitionId === 'p-shared' && txCount > 1) {
        return { partitionId, status: 'conflict' };
      }
      return { partitionId, status: 'prepared', lockToken: `lock-${partitionId}-${txCount}` };
    });

    const executor = makeExecutor({ prepare: prepareFn });
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    const tx1 = makeTx('tx-concurrent-1', [
      { partition: 'p-shared', key: 'k1', value: 1 },
    ]);
    const tx2 = makeTx('tx-concurrent-2', [
      { partition: 'p-shared', key: 'k1', value: 2 },
    ]);

    const [result1, result2] = await Promise.all([
      coordinator.submit(tx1),
      coordinator.submit(tx2),
    ]);

    // One should commit, one should abort
    const statuses = [result1.status, result2.status].sort();
    expect(statuses).toEqual(['aborted', 'committed']);
  });

  // 9. Rollback best-effort (errors swallowed)
  it('swallows rollback errors and still returns aborted', async () => {
    const prepareFn = jest.fn(async (partitionId: PartitionId, _ops: readonly TestOp[]): Promise<PrepareResult> => {
      if (partitionId === 'p-b') {
        return { partitionId, status: 'conflict' };
      }
      return { partitionId, status: 'prepared', lockToken: `lock-${partitionId}` };
    });

    const rollbackFn = jest.fn(async (_partitionId: PartitionId, _lockToken: string): Promise<void> => {
      throw new Error('rollback network error');
    });

    const executor = makeExecutor({ prepare: prepareFn, rollback: rollbackFn });
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    const tx = makeTx('tx-rb-err', [
      { partition: 'p-a', key: 'k1', value: 1 },
      { partition: 'p-b', key: 'k2', value: 2 },
    ]);

    // Should NOT throw despite rollback failure
    const result = await coordinator.submit(tx);
    expect(result.status).toBe('aborted');
    expect(result.abortReason).toBe('conflict');
  });

  // 10. Commit failure handling
  it('returns committed even when commit throws on a partition', async () => {
    const commitFn = jest.fn(async (partitionId: PartitionId, _lockToken: string): Promise<void> => {
      if (partitionId === 'p-b') {
        throw new Error('commit storage error');
      }
    });

    const executor = makeExecutor({ commit: commitFn });
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    const tx = makeTx('tx-commit-err', [
      { partition: 'p-a', key: 'k1', value: 1 },
      { partition: 'p-b', key: 'k2', value: 2 },
    ]);

    // Should NOT throw; transaction decision was "commit"
    const result = await coordinator.submit(tx);
    expect(result.status).toBe('committed');
    expect(result.prepareResults).toHaveLength(2);
  });

  // Additional: prepare throws -> aborted with prepare-error reason
  it('aborts with prepare-error when executor.prepare throws', async () => {
    const prepareFn = jest.fn(async (partitionId: PartitionId, _ops: readonly TestOp[]): Promise<PrepareResult> => {
      if (partitionId === 'p-b') {
        throw new Error('network partition');
      }
      return { partitionId, status: 'prepared', lockToken: `lock-${partitionId}` };
    });

    const executor = makeExecutor({ prepare: prepareFn });
    const coordinator = new TwoPhaseTransactionCoordinator<TestOp>({
      executor,
      partitionForOp,
      idempotencyStore: createStore(),
    });

    const tx = makeTx('tx-prep-throw', [
      { partition: 'p-a', key: 'k1', value: 1 },
      { partition: 'p-b', key: 'k2', value: 2 },
    ]);

    const result = await coordinator.submit(tx);
    expect(result.status).toBe('aborted');
    expect(result.abortReason).toBe('prepare-error');
    expect(executor.rollbackCalls).toHaveLength(1);
    expect(executor.rollbackCalls[0]!.partitionId).toBe('p-a');
  });
});
