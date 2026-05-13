/**
 * B1 — RequestCoordinator barrel.
 */

export { RequestCoordinator } from './RequestCoordinator';
export type { RequestCoordinatorOptions } from './RequestCoordinator';

export {
  CoordinatorTimeoutError,
  PartitionNotFoundError,
} from './types';
export type {
  CoordinateOptions,
  FanOut,
  CoordinatorOutcome,
} from './types';

// Re-export the A4 unsupported-consistency error so callers do not need
// to know the consistency module path; B1 surfaces it as part of its
// public error vocabulary.
export { UnsupportedConsistencyError } from '../consistency';
