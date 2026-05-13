/**
 * Barrel exports for the admission control module.
 *
 * Provides generic rate-limiting, capacity management, and auto-scaling
 * primitives decoupled from any specific data model.
 */

export { TokenBucket } from './TokenBucket';
export type { TokenBucketConfig } from './TokenBucket';

export { CapacityManager } from './CapacityManager';
export type { CapacityManagerConfig } from './CapacityManager';

export { AutoScaler } from './AutoScaler';
export type { AutoScalerConfig, ScalingMetrics, ScaleAction } from './AutoScaler';

export { OnDemandScaler } from './OnDemandScaler';
export type { OnDemandScalerConfig, OnDemandScalingEvent } from './OnDemandScaler';
