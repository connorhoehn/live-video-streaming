/**
 * Barrel exports for the consistency module (Phase A4 + U8).
 */

export type { ConsistencyAware, ConsistencyLevel } from './types';
export { UnsupportedConsistencyError } from './UnsupportedConsistencyError';
export { computeZoneAwareThreshold } from './ZoneAwareConsistency';
export type {
  ZoneAwareThreshold,
  ZoneAwareThresholdInput,
} from './ZoneAwareConsistency';
