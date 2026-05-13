/**
 * Foundational partition types (Phase A1).
 *
 * These are the primitive type aliases and structural records that make up
 * the {@link Partition} descriptor and its {@link PartitionMap}. They are
 * deliberately minimal: no behaviour, no protocol coupling.
 *
 * The contracts in this file are LAW per
 * `docs/specs/library-expansion/00-system-context.md` section A1. Do not
 * change signatures, file paths, or type-parameter shapes without surfacing
 * the disagreement back to the rollout owner.
 */

import type { Partition } from './Partition';

/** Stable id, unique within a cluster. */
export type PartitionId = string;

/**
 * Cluster-wide stable identifier for a node. Mirrors the `nodeId` produced
 * by {@link import('../../identity/NodeIdentity')}. Re-declared here as an
 * alias rather than imported so the partition module stays free of any
 * implementation dependency on the identity layer.
 */
export type NodeId = string;

/**
 * Half-open key range owned by a partition.
 *
 * For hash partitioning the bounds live in hash space; for range
 * partitioning they live in the ordered key domain. `null` on either side
 * means "unbounded": `{ lo: null, hi: null }` is the universal range.
 */
export interface KeyRange<K> {
  readonly lo: K | null; // null => unbounded below
  readonly hi: K | null; // null => unbounded above
}

/**
 * Replication policy for a partition. The `kind` discriminator selects the
 * protocol that backs the partition:
 *
 *   - `'raft'`   — CP path; Raft group with the given quorum size
 *   - `'quorum'` — AP-leaning Dynamo-style quorum (replication factor `rf`,
 *                  read quorum `r`, write quorum `w`)
 *   - `'single'` — degenerate single-node partition (tests, local-only)
 */
export type ReplicationPolicy =
  | { kind: 'raft'; quorumSize: number }
  | { kind: 'quorum'; rf: number; r: number; w: number }
  | { kind: 'single' };

// ---------------------------------------------------------------------------
// Split-related types (Phase 2 — managed-nosql-store paper parity)
// ---------------------------------------------------------------------------

/** Per-partition metrics snapshot returned by the metrics callback. */
export interface PartitionMetrics {
  partitionId: PartitionId;
  sizeBytes: number;
  readThroughput: number;   // ops/sec over sliding window
  writeThroughput: number;  // ops/sec over sliding window
}

/** Callback that returns current metrics for a partition. */
export type MetricsProvider = (partitionId: PartitionId) => PartitionMetrics;

/** Strategy for selecting a split key within a partition's key range. */
export interface SplitKeyStrategy<K> {
  selectSplitKey(partitionId: PartitionId, keyRange: KeyRange<K>): K;
}

/** Options for {@link PartitionSplitManager}. */
export interface PartitionSplitManagerOptions<K> {
  /** Callback to get current partition metrics. */
  metricsProvider: MetricsProvider;
  /** Triggers split when partition exceeds this size. Default 10GB. */
  maxPartitionSizeBytes?: number;
  /** Triggers split when throughput exceeds this. Default: Infinity (disabled). */
  maxPartitionThroughput?: number;
  /** Minimum time between splits of the same partition. Default 5 min. */
  cooldownMs?: number;
  /** Strategy for choosing the split key. Default: midpoint of key range. */
  splitKeyStrategy?: SplitKeyStrategy<K>;
  /** Interval for checking split conditions. Default 10s. */
  checkIntervalMs?: number;
}

/** Result of a successful partition split. */
export interface SplitResult<K> {
  parentId: PartitionId;
  left: Partition<K>;
  right: Partition<K>;
  durationMs: number;
}
