/**
 * Offset commit log (T7 / library-expansion-3).
 *
 * Per-(groupId, partitionId) committed-offset map. Mirrors Kafka's
 * `__consumer_offsets` internal topic — the durable progress tracker
 * consumers read on restart to resume where they left off.
 *
 * Logical dependency on T6 (consumer groups) is loose — `groupId` is
 * just an opaque string label here. T7 ships a self-contained store
 * the future T6 ConsumerGroup will compose on.
 *
 * Library does NOT pick the storage backend. Reference impl is
 * in-memory; durable consumers swap in their own OffsetStore backed
 * by KVStore (v0.8) keyed `${groupId}:${partitionId}` -> committed
 * record, or a Raft-replicated state-machine for cluster-wide
 * consensus on committed offsets.
 *
 * Documented contracts:
 *
 *   - **At-least-once vs exactly-once commit**: not the library's
 *     decision. The reference impl is a sync write (at-least-once is
 *     the consumer's pattern when they commit AFTER processing). For
 *     exactly-once, consumers wire a transactional KVStore + commit
 *     in the same transaction as the side-effect.
 *
 *   - **Retention**: reference impl retains forever (SQS-style).
 *     Kafka-style TTL retention is a consumer choice — wire a
 *     v0.9 U1 TTL primitive over the underlying store if needed.
 *
 *   - **Reset**: `reset(groupId, partitionId, 'earliest' | 'latest' |
 *     number)` is destructive. Library exposes it; consumers wrap with
 *     authz / locking / audit per their own conventions.
 *
 *   - **Listing**: `listGroups` and `listPartitionsForGroup` are O(n)
 *     scans in the reference impl. Durable backings should index for
 *     these queries.
 */

import type { ConsumerGroupMetrics } from './QueueMetrics';
import { CoreError } from '../../common/errors';

// =============================================================================
// Types
// =============================================================================

/**
 * Partition identifier. Local re-declaration so OffsetStore doesn't
 * pull a dependency on `cluster/partition` — `groupId` and
 * `partitionId` are opaque strings here.
 */
export type OffsetPartitionId = string;

/** A committed offset record. */
export interface CommittedOffset {
  readonly offset: number;
  readonly metadata?: string;
  readonly committedAtMs: number;
}

/** Reset target — explicit number, or 'earliest' (0) / 'latest' (caller resolves). */
export type OffsetResetTarget = number | 'earliest' | 'latest';

/**
 * Resolver supplied to `reset(...)` for the `'latest'` target. Library
 * does not know the end-of-log; consumer-supplied callback resolves it.
 */
export type LatestOffsetResolver = (
  groupId: string,
  partitionId: OffsetPartitionId,
) => Promise<number>;

/** Offset-store contract. */
export interface OffsetStore {
  /**
   * Commit (or update) the offset for a (groupId, partitionId) pair.
   * Idempotent on the key — repeat commits overwrite. Library does
   * NOT enforce monotonicity (commit(N) after commit(N+5) is allowed)
   * — consumers wanting that policy decorate.
   */
  commit(
    groupId: string,
    partitionId: OffsetPartitionId,
    offset: number,
    metadata?: string,
  ): Promise<void>;

  /** Read the committed offset, or null when never committed. */
  fetch(
    groupId: string,
    partitionId: OffsetPartitionId,
  ): Promise<CommittedOffset | null>;

  /** All known group ids. */
  listGroups(): Promise<ReadonlyArray<string>>;

  /** All partition ids that have a commit for `groupId`. */
  listPartitionsForGroup(
    groupId: string,
  ): Promise<ReadonlyArray<OffsetPartitionId>>;

  /**
   * Forcibly set the offset. With `'earliest'` resolves to 0; with
   * `'latest'`, requires a `LatestOffsetResolver` to be supplied at
   * construction (otherwise throws).
   */
  reset(
    groupId: string,
    partitionId: OffsetPartitionId,
    target: OffsetResetTarget,
  ): Promise<void>;

  /** Drop the (groupId, partitionId) commit; no-op when missing. */
  remove(
    groupId: string,
    partitionId: OffsetPartitionId,
  ): Promise<boolean>;
}

// =============================================================================
// FencedOffsetStore (T6 hardening F1 — hub#72)
// =============================================================================

/**
 * Thrown by `FencedOffsetStore.commitFenced` when the supplied generation is
 * lower than the highest generation previously seen for that (groupId,
 * partitionId). The commit is NOT applied — the consumer should treat this as
 * a fenced-out signal (the worker has lost ownership; stop processing).
 */
export class StaleGenerationError extends CoreError {
  readonly groupId: string;
  readonly partitionId: OffsetPartitionId;
  readonly attemptedGeneration: number;
  readonly currentGeneration: number;

  constructor(
    groupId: string,
    partitionId: OffsetPartitionId,
    attemptedGeneration: number,
    currentGeneration: number,
  ) {
    super(
      'stale-generation',
      `stale generation ${attemptedGeneration} < ${currentGeneration} for ` +
        `(${groupId}, ${partitionId}); commit rejected`,
    );
    this.groupId = groupId;
    this.partitionId = partitionId;
    this.attemptedGeneration = attemptedGeneration;
    this.currentGeneration = currentGeneration;
  }
}

/**
 * Decorator over an `OffsetStore` that adds generation-fencing on commits.
 *
 * Wraps an inner store + tracks the highest-seen generation per
 * `(groupId, partitionId)`. `commitFenced(groupId, partitionId, offset,
 * generation, metadata?)` rejects writes whose `generation` is strictly
 * less than the last accepted generation — stops a stale (evicted)
 * member from overwriting a newer member's commit.
 *
 * `generation` should be sourced from `ConsumerGroup.current().generation`
 * (or `JoinResult.generation`). The token is monotonic per the T6b
 * fencing-token derivation rule (Raft log index of the last rebalance).
 *
 * The undecorated `commit(...)` method remains available and unchanged —
 * use it for offset writes that don't participate in consumer-group
 * fencing (e.g. operator resets), and `commitFenced` for worker-driven
 * commits.
 *
 * Per the T6 audit (hub#67 finding F1): without this decorator, the
 * documented "use generation to fence stale workers" pattern is the
 * consumer's responsibility. This is the additive enforcement helper.
 */
export class FencedOffsetStore implements OffsetStore {
  private readonly inner: OffsetStore;
  // Nested Map<groupId, Map<partitionId, generation>> — avoids delimiter
  // ambiguity with arbitrary group / partition strings.
  private readonly generations = new Map<string, Map<OffsetPartitionId, number>>();

  constructor(inner: OffsetStore) {
    this.inner = inner;
  }

  /**
   * Fenced commit. Rejects with `StaleGenerationError` when `generation`
   * is below the highest generation previously accepted for the same
   * `(groupId, partitionId)`. Equal-generation writes are accepted
   * (idempotent retry case).
   */
  async commitFenced(
    groupId: string,
    partitionId: OffsetPartitionId,
    offset: number,
    generation: number,
    metadata?: string,
  ): Promise<void> {
    if (!Number.isFinite(generation) || generation < 0) {
      throw new Error('generation must be a finite non-negative number');
    }
    const current = this.generations.get(groupId)?.get(partitionId);
    if (current !== undefined && generation < current) {
      throw new StaleGenerationError(groupId, partitionId, generation, current);
    }
    await this.inner.commit(groupId, partitionId, offset, metadata);
    if (current === undefined || generation > current) {
      let perGroup = this.generations.get(groupId);
      if (!perGroup) {
        perGroup = new Map();
        this.generations.set(groupId, perGroup);
      }
      perGroup.set(partitionId, generation);
    }
  }

  /** Highest generation accepted for `(groupId, partitionId)`, or null when never committed. */
  generationFor(groupId: string, partitionId: OffsetPartitionId): number | null {
    return this.generations.get(groupId)?.get(partitionId) ?? null;
  }

  // OffsetStore passthroughs ------------------------------------------------

  commit(
    groupId: string,
    partitionId: OffsetPartitionId,
    offset: number,
    metadata?: string,
  ): Promise<void> {
    return this.inner.commit(groupId, partitionId, offset, metadata);
  }

  fetch(
    groupId: string,
    partitionId: OffsetPartitionId,
  ): Promise<CommittedOffset | null> {
    return this.inner.fetch(groupId, partitionId);
  }

  listGroups(): Promise<ReadonlyArray<string>> {
    return this.inner.listGroups();
  }

  listPartitionsForGroup(
    groupId: string,
  ): Promise<ReadonlyArray<OffsetPartitionId>> {
    return this.inner.listPartitionsForGroup(groupId);
  }

  reset(
    groupId: string,
    partitionId: OffsetPartitionId,
    target: OffsetResetTarget,
  ): Promise<void> {
    return this.inner.reset(groupId, partitionId, target);
  }

  remove(
    groupId: string,
    partitionId: OffsetPartitionId,
  ): Promise<boolean> {
    return this.inner.remove(groupId, partitionId);
  }
}

// =============================================================================
// MeteredOffsetStore (T6 hardening F2 — hub#73)
// =============================================================================

/**
 * Decorator over an `OffsetStore` that emits the
 * `dc_consumer_group_committed_offset` gauge live on every commit.
 *
 * Without this decorator, the gauge populates only at member-join time
 * (per `InMemoryConsumerGroup.fetchCommittedOffsets`) and stays stale
 * between joins — operators see "we're at offset 100" while the
 * consumer is actually at 5000. Wrapping the store fixes the metric to
 * track every commit.
 *
 * Composition: this decorator is independent of `FencedOffsetStore`.
 * Compose them in either order if you want both behaviors:
 *
 *   const store = new MeteredOffsetStore(
 *     new FencedOffsetStore(new InMemoryOffsetStore()),
 *     metrics,
 *   );
 *
 * The metric scope is implicit in the supplied `ConsumerGroupMetrics`
 * instance — its `groupId` label is fixed at construction. Wire one
 * `MeteredOffsetStore + ConsumerGroupMetrics` pair per consumer group;
 * cross-group commits through the same store with a different
 * `groupId` argument will NOT update the wrong gauge (the metric still
 * carries the construction-time `groupId` label) — but they will
 * succeed at the inner-store layer. For multi-group services, use one
 * decorator per group.
 *
 * Per the T6 audit (hub#67 finding F2): without this decorator, the
 * `committed_offset` metric's contract ("Last-committed offset for the
 * partition in the group") is unmet; the gauge is a join-time snapshot
 * instead of a live tracker.
 */
export class MeteredOffsetStore implements OffsetStore {
  private readonly inner: OffsetStore;
  private readonly metrics: ConsumerGroupMetrics;

  constructor(inner: OffsetStore, metrics: ConsumerGroupMetrics) {
    this.inner = inner;
    this.metrics = metrics;
  }

  async commit(
    groupId: string,
    partitionId: OffsetPartitionId,
    offset: number,
    metadata?: string,
  ): Promise<void> {
    await this.inner.commit(groupId, partitionId, offset, metadata);
    this.metrics.setCommittedOffset(partitionId, offset);
  }

  fetch(
    groupId: string,
    partitionId: OffsetPartitionId,
  ): Promise<CommittedOffset | null> {
    return this.inner.fetch(groupId, partitionId);
  }

  listGroups(): Promise<ReadonlyArray<string>> {
    return this.inner.listGroups();
  }

  listPartitionsForGroup(
    groupId: string,
  ): Promise<ReadonlyArray<OffsetPartitionId>> {
    return this.inner.listPartitionsForGroup(groupId);
  }

  async reset(
    groupId: string,
    partitionId: OffsetPartitionId,
    target: OffsetResetTarget,
  ): Promise<void> {
    await this.inner.reset(groupId, partitionId, target);
    // After reset, the inner store has a fresh value — emit it so the
    // gauge reflects the operator-driven reset rather than staying on
    // the pre-reset offset.
    const after = await this.inner.fetch(groupId, partitionId);
    if (after) this.metrics.setCommittedOffset(partitionId, after.offset);
  }

  remove(
    groupId: string,
    partitionId: OffsetPartitionId,
  ): Promise<boolean> {
    return this.inner.remove(groupId, partitionId);
  }
}

// =============================================================================
// Reference impl
// =============================================================================

/** Options for `InMemoryOffsetStore`. */
export interface InMemoryOffsetStoreOptions {
  /** Clock injection for `committedAtMs`. Defaults to `Date.now`. */
  now?: () => number;
  /** Resolver for `reset(..., 'latest')`. Required only if reset-to-latest is used. */
  latestResolver?: LatestOffsetResolver;
}

/**
 * In-memory offset store. Nested `Map<groupId, Map<partitionId,
 * CommittedOffset>>` so groupId and partitionId can contain arbitrary
 * characters without delimiter ambiguity.
 */
export class InMemoryOffsetStore implements OffsetStore {
  private readonly groups = new Map<
    string,
    Map<OffsetPartitionId, CommittedOffset>
  >();
  private readonly nowFn: () => number;
  private readonly latestResolver?: LatestOffsetResolver;

  constructor(opts: InMemoryOffsetStoreOptions = {}) {
    this.nowFn = opts.now ?? Date.now;
    this.latestResolver = opts.latestResolver;
  }

  async commit(
    groupId: string,
    partitionId: OffsetPartitionId,
    offset: number,
    metadata?: string,
  ): Promise<void> {
    if (!Number.isFinite(offset) || offset < 0) {
      throw new Error('offset must be a finite non-negative number');
    }
    const record: CommittedOffset = {
      offset,
      metadata,
      committedAtMs: this.nowFn(),
    };
    this.partitionsFor(groupId, true).set(partitionId, record);
  }

  async fetch(
    groupId: string,
    partitionId: OffsetPartitionId,
  ): Promise<CommittedOffset | null> {
    return this.partitionsFor(groupId, false)?.get(partitionId) ?? null;
  }

  async listGroups(): Promise<ReadonlyArray<string>> {
    return [...this.groups.keys()].sort();
  }

  async listPartitionsForGroup(
    groupId: string,
  ): Promise<ReadonlyArray<OffsetPartitionId>> {
    const partitions = this.partitionsFor(groupId, false);
    if (!partitions) return [];
    return [...partitions.keys()].sort();
  }

  async reset(
    groupId: string,
    partitionId: OffsetPartitionId,
    target: OffsetResetTarget,
  ): Promise<void> {
    let resolvedOffset: number;
    if (target === 'earliest') {
      resolvedOffset = 0;
    } else if (target === 'latest') {
      if (!this.latestResolver) {
        throw new Error("reset(target='latest') requires a latestResolver");
      }
      resolvedOffset = await this.latestResolver(groupId, partitionId);
    } else {
      if (!Number.isFinite(target) || target < 0) {
        throw new Error('reset target must be a finite non-negative number');
      }
      resolvedOffset = target;
    }
    const record: CommittedOffset = {
      offset: resolvedOffset,
      committedAtMs: this.nowFn(),
    };
    this.partitionsFor(groupId, true).set(partitionId, record);
  }

  async remove(
    groupId: string,
    partitionId: OffsetPartitionId,
  ): Promise<boolean> {
    const partitions = this.partitionsFor(groupId, false);
    if (!partitions) return false;
    const removed = partitions.delete(partitionId);
    if (partitions.size === 0) {
      this.groups.delete(groupId);
    }
    return removed;
  }

  // ---- internals ----------------------------------------------------------



  // eslint-disable-next-line no-dupe-class-members -- TypeScript method overloads
  private partitionsFor(
    groupId: string,
    createIfMissing: true,
  ): Map<OffsetPartitionId, CommittedOffset>;
  // eslint-disable-next-line no-dupe-class-members -- TypeScript method overloads
  private partitionsFor(
    groupId: string,
    createIfMissing: false,
  ): Map<OffsetPartitionId, CommittedOffset> | undefined;
  // eslint-disable-next-line no-dupe-class-members -- TypeScript method overloads (implementation)
  private partitionsFor(
    groupId: string,
    createIfMissing: boolean,
  ): Map<OffsetPartitionId, CommittedOffset> | undefined {
    let partitions = this.groups.get(groupId);
    if (!partitions && createIfMissing) {
      partitions = new Map();
      this.groups.set(groupId, partitions);
    }
    return partitions;
  }
}
