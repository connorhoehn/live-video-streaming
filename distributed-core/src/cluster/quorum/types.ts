import { MembershipEntry } from '../types';
import { CoreError } from '../../common/errors';

/**
 * Base interface for all quorum strategies
 *
 * @template TOptions The options type for this strategy's evaluate method.
 * Defaults to `Record<string, unknown>` for polymorphic usage.
 */
export interface QuorumStrategy<TOptions = Record<string, unknown>> {
  name: string;
  evaluate(members: MembershipEntry[], options?: TOptions): QuorumResult;
}

/**
 * Result of a quorum evaluation
 */
export interface QuorumResult {
  hasQuorum: boolean;
  requiredCount: number;
  currentCount: number;
  strategy: string;
  metadata?: Record<string, unknown>;
}

/**
 * Multi-level quorum configuration
 */
export interface MultiLevelQuorumOptions {
  clusterLevel: {
    minNodes: number;
    strategy: 'simple' | 'majority';
  };
  regionLevel: {
    requiredRegions: number;
    minNodesPerRegion: number;
  };
  zoneLevel: {
    requiredZones: number;
    minNodesPerZone: number;
  };
}

/**
 * Adaptive quorum configuration
 */
export interface AdaptiveQuorumOptions {
  networkLatency: number;
  partitionProbability: number;
  consistencyLevel: 'eventual' | 'strong' | 'strict';
  adaptationStrategy: 'latency-based' | 'failure-based' | 'hybrid';
}

/**
 * Consensus-specific quorum options
 */
export interface ConsensusQuorumOptions {
  algorithm: 'raft' | 'pbft' | 'paxos';
  phase?: 'election' | 'replication' | 'commit';
  byzantineFaultTolerance?: number;
  term?: number;
  leaderId?: string;
}

/**
 * Role-based quorum configuration
 */
export interface RoleBasedQuorumOptions {
  roles: {
    [roleName: string]: {
      minCount: number;
      weight: number;
      required: boolean;
    };
  };
  totalWeightRequired: number;
}

/**
 * Zone-aware quorum configuration
 */
export interface ZoneQuorumOptions {
  requiredZones: number;
  minNodesPerZone: number;
  preferredZones?: string[];
  crossZoneReplication: boolean;
  faultTolerance: {
    maxZoneFailures: number;
    gracefulDegradation: boolean;
  };
}

// ---------------------------------------------------------------------------
// B2 — Quorum read/write protocol contract (Phase B2)
//
// These types live alongside the legacy quorum-strategy primitives but are
// independent of them. The legacy `QuorumStrategy` interface above answers
// "does this membership view satisfy a quorum?"; the B2 types below describe
// "how do I run a Dynamo-style read/write op against a Partition's replicas?"
// ---------------------------------------------------------------------------

import type { NodeId } from '../partition';

/**
 * Per-replica RPC. Runs the op on a single replica and returns its
 * response. The protocol invokes this once per target replica in
 * parallel; callers wire it onto whatever transport they like (HTTP,
 * gRPC, in-process, etc.).
 *
 * The `signal` is aborted when the protocol decides it no longer cares
 * about the response (timeout reached, threshold met for `'ONE'`, etc.).
 * Implementations SHOULD respect it to avoid leaking work.
 */
export type ReplicaOp<TReq, TResp> = (
  replica: NodeId,
  req: TReq,
  signal: AbortSignal,
) => Promise<TResp>;

/**
 * Consumer-supplied aggregator. Decides the winning response from N
 * replica responses. Read-repair (compare versions, write-back stale
 * replicas) lives here — the library does NOT impose a default, since
 * every consumer has different read/write semantics.
 */
export interface ResponseAggregator<TResp> {
  aggregate(responses: readonly TResp[]): TResp;
}

/**
 * Trivial reference implementation for tests and consumers that don't
 * care about read-repair. Returns the first response. Throws if the
 * input is empty (the protocol guarantees ≥1 response before invoking
 * the aggregator, so the throw is a defensive guard).
 */
export const firstWinsAggregator: ResponseAggregator<unknown> = {
  aggregate(responses: readonly unknown[]): unknown {
    if (responses.length === 0) {
      throw new Error('firstWinsAggregator: no responses to aggregate');
    }
    return responses[0];
  },
};

/**
 * Thrown by `QuorumProtocol.execute` when the configured threshold of
 * acks is not received within the per-call timeout.
 */
export class QuorumNotReachedError extends CoreError {
  constructor(
    public readonly required: number,
    public readonly received: number,
  ) {
    super('quorum-not-reached', `quorum not reached: required ${required}, received ${received}`);
  }
}
