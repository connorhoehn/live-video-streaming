/**
 * Barrel exports for the partition module (Phase A1).
 *
 * Routing layers, protocols, and consumer code depend on these exports —
 * the directory itself is the stable surface. Do not re-route imports
 * through internal files.
 */

export type {
  KeyRange,
  NodeId,
  PartitionId,
  ReplicationPolicy,
  PartitionMetrics,
  MetricsProvider,
  PartitionSplitManagerOptions,
  SplitKeyStrategy,
  SplitResult,
} from './types';

export { makePartition } from './Partition';
export type { Partition } from './Partition';

export { InMemoryPartitionMap } from './PartitionMap';
export type { PartitionMap } from './PartitionMap';

export { MidpointSplitKeyStrategy } from './SplitKeyStrategy';
export { PartitionSplitManager } from './PartitionSplitManager';
export type { PartitionSplitEvents } from './PartitionSplitManager';

export { PartitionMergeManager } from './PartitionMergeManager';
export type {
  PartitionMergeManagerOptions,
  MergeResult,
  PartitionMergeEvents,
} from './PartitionMergeManager';
