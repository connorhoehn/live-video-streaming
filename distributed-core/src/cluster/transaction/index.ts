/**
 * Phase C4 — Multi-key (Calvin-style) transactions barrel.
 *
 * Public surface for the `src/cluster/transaction` module. Pulled
 * into the package root by `src/index.ts`.
 */

export { TransactionCoordinator } from './TransactionCoordinator';
export type { TransactionCoordinatorOptions } from './TransactionCoordinator';

export { LocalSequencer } from './TransactionSequencer';
export type { TransactionSequencer } from './TransactionSequencer';

export type { TransactionExecutor } from './TransactionExecutor';

export type {
  PartitionId,
  Transaction,
  TransactionId,
  TransactionResult,
  TransactionStepResult,
} from './types';

export { TwoPhaseTransactionCoordinator } from './TwoPhaseTransactionCoordinator';
export type {
  TwoPhaseTransactionCoordinatorOptions,
  TwoPhaseTransaction,
  TwoPhaseTransactionResult,
} from './TwoPhaseTransactionCoordinator';
export { TwoPhaseTransactionError } from './TwoPhaseTransactionCoordinator';

export type { TwoPhaseTransactionExecutor, PrepareResult } from './TwoPhaseTransactionExecutor';

export { InMemoryIdempotencyStore } from './IdempotencyStore';
export type { IdempotencyStore } from './IdempotencyStore';
