/**
 * Async public-facing ConsumerGroup contract + InMemoryConsumerGroup
 * reference implementation (T6c / library-expansion-3).
 *
 * The state machine in T6b is a sync, replicated, log-driven object —
 * suitable for the Raft apply path but unfriendly as a public API
 * (consumers don't drive log indices). T6c wraps it in an async
 * coordinator that:
 *
 *   - assigns log indices for the in-process / single-node case,
 *   - drives the rebalance after every member-set change (join /
 *     leave / heartbeat-eviction),
 *   - emits a `'rebalance'` event with the freshly installed
 *     assignment, so workers can re-bind their subscriptions.
 *
 * `InMemoryConsumerGroup` is the reference impl: a single-node, in-
 * process wrapper around the T6b state machine. Same shape as
 * `InMemoryBatchedQueue` etc. — useful in tests of higher-level
 * consumers without booting a real Raft cluster. Replicated consumers
 * implement this same contract over their own RaftNode by submitting
 * the four `ConsumerGroupCommand` shapes.
 *
 * T6d composition (this file):
 *   - Optional `OffsetStore` (T7) wires in to hand new joiners the last
 *     committed offset per assigned partition, so workers can resume
 *     where the prior generation left off.
 *   - Optional `ConsumerGroupMetrics` (T12) wires in to emit
 *     `dc_consumer_group_*` on join / leave / rebalance — `members`
 *     gauge tracks the active set, `rebalance_count_total` counter ticks
 *     once per rebalance, and `committed_offset` gauges update when a
 *     joining member's offsets are looked up.
 *
 * Both are opt-in. Pass neither and behavior is identical to the
 * pre-T6d shape. Out of scope: StickyAssignor.
 */

import { EventEmitter } from 'eventemitter3';
import { ConsumerGroupStateMachine } from './ConsumerGroupStateMachine';
import type {
  ConsumerGroupCommand,
  ConsumerGroupSnapshot,
} from './ConsumerGroupStateMachine';
import type {
  Assignor,
  MemberId,
  AssignmentPartitionId,
} from './Assignor';
import type {
  RaftLogEntry,
  RaftClusterConfig,
} from '../../cluster/raft/types';
import type { OffsetStore, CommittedOffset } from './OffsetStore';
import type { ConsumerGroupMetrics } from './QueueMetrics';

// =============================================================================
// Public types
// =============================================================================

/** Spec passed to `ConsumerGroup.join`. */
export interface MemberJoinSpec {
  readonly memberId: MemberId;
  /**
   * Topic / partition-set names this member is willing to consume.
   * Opaque to the group; the SM stores them verbatim.
   *
   * Forwarded to {@link Assignor.assign} as the optional `subscriptions`
   * argument. The shipped {@link RangeAssignor} and
   * {@link RoundRobinAssignor} ignore it; topic-aware assignors read it
   * to narrow the candidate partition set per member.
   *
   * Re-joining the same `memberId` with a CHANGED set triggers a
   * rebalance — the SM compares the new subscriptions against the
   * previous record (order-insensitive) and sets `pendingRebalance` on
   * difference, so future topic-aware assignors actually see the new
   * signal.
   */
  readonly subscriptions?: ReadonlyArray<string>;
}

/**
 * Result of a `join` call: the member's assignment after the post-join
 * rebalance.
 *
 * @public
 */
export interface JoinResult {
  /**
   * Fencing token for this generation — strictly monotonic per the T6b
   * derivation rule (Raft log index of the rebalance command). Use this
   * to fence stale workers via {@link FencedOffsetStore.commitFenced}.
   */
  readonly generation: number;
  readonly partitions: ReadonlyArray<AssignmentPartitionId>;
  /**
   * Last-committed offsets for the member's assigned partitions. Only
   * populated when an `OffsetStore` was wired into the group at
   * construction. Each entry is the value `OffsetStore.fetch` returned
   * for that partition (`null` when no commit exists yet — fresh group,
   * resume from earliest). Members use this to seek their consumer
   * cursor before reading.
   *
   * **Use this when** a member starts processing — seek to each
   * partition's committed offset (or to "earliest" when null) before
   * the first read. This is the "resume from where the prior owner
   * left off" hook.
   *
   * **Caveat (Raft-backed):** in a multi-node deployment, the assignment
   * here is a snapshot at apply-time. Another rebalance may land before
   * the consumer acts on it. Trust `'rebalance'` events as the
   * authoritative source — `JoinResult.committedOffsets` is a
   * convenience for the join-time fast path.
   */
  readonly committedOffsets?: ReadonlyMap<AssignmentPartitionId, CommittedOffset | null>;
}

/** Result of a `heartbeat` call. */
export interface HeartbeatResult {
  readonly ok: boolean;
  readonly reason?: 'unknown-group' | 'unknown-member';
  readonly evicted: ReadonlyArray<MemberId>;
  readonly generation: number;
}

/** Snapshot returned by `current()`. */
export interface CurrentMembership {
  readonly groupId: string;
  readonly generation: number;
  readonly members: ReadonlyArray<MemberId>;
  readonly assignment: ReadonlyArray<readonly [MemberId, ReadonlyArray<AssignmentPartitionId>]>;
  readonly partitions: ReadonlyArray<AssignmentPartitionId>;
  readonly assignorName: string | null;
  readonly pendingRebalance: boolean;
}

/** Payload of the `'rebalance'` event. */
export interface ConsumerGroupRebalanceEvent {
  readonly groupId: string;
  readonly generation: number;
  readonly assignment: ReadonlyArray<readonly [MemberId, ReadonlyArray<AssignmentPartitionId>]>;
  readonly partitions: ReadonlyArray<AssignmentPartitionId>;
  readonly assignorName: string;
}

/** Async public ConsumerGroup contract — implemented by both the in-memory ref and Raft-backed consumers. */
export interface ConsumerGroup {
  join(spec: MemberJoinSpec): Promise<JoinResult>;
  leave(memberId: MemberId): Promise<void>;
  heartbeat(memberId: MemberId): Promise<HeartbeatResult>;
  /**
   * Reclaim the state-machine slot this group occupies. Idempotent: a
   * second call after the group is gone is a no-op. After `drop`, a
   * subsequent `join` re-creates the group at generation 0; the next
   * rebalance bumps it to the new log index. Use this when working with
   * ephemeral group ids (e.g. `groupId = run-${runId}`) to keep the
   * underlying state machine from accumulating empty group records.
   */
  drop(): Promise<void>;
  current(): CurrentMembership;
  /** Current partitions assigned to a member, or null if member absent. */
  getAssignment(memberId: MemberId): ReadonlyArray<AssignmentPartitionId> | null;
  /**
   * Subscribe to rebalance events. Returns an unsubscribe function.
   * Listeners are invoked synchronously after the rebalance is applied.
   */
  on(
    event: 'rebalance',
    listener: (e: ConsumerGroupRebalanceEvent) => void,
  ): () => void;
}

// =============================================================================
// InMemoryConsumerGroup reference impl
// =============================================================================

export interface InMemoryConsumerGroupOptions {
  readonly groupId: string;
  readonly assignor: Assignor;
  /**
   * Static partition set this group manages. Use `setPartitions` to
   * change at runtime — that triggers an immediate rebalance.
   */
  readonly partitions?: ReadonlyArray<AssignmentPartitionId>;
  /**
   * Session timeout for heartbeat-driven eviction. When set, every
   * `heartbeat()` sweeps members whose last heartbeat is older than
   * `now - sessionTimeoutMs`. Omit to disable eviction (members must
   * call `leave` explicitly).
   */
  readonly sessionTimeoutMs?: number;
  /** Clock injection. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Raft cluster config passed through to the underlying state machine. */
  readonly clusterConfig?: RaftClusterConfig;
  /**
   * Optional T7 `OffsetStore`. When supplied, `join` fetches the last
   * committed offset for each partition assigned to the new member and
   * returns it on `JoinResult.committedOffsets`. Omit to keep the
   * pre-T6d zero-dependency behavior.
   */
  readonly offsetStore?: OffsetStore;
  /**
   * Optional T12 `ConsumerGroupMetrics`. When supplied, the group emits
   * `dc_consumer_group_*` on join / leave / rebalance — `members` gauge
   * + `rebalance_count_total` counter on every rebalance, and
   * per-partition `committed_offset` gauges when a joining member's
   * offsets are looked up via the `offsetStore`.
   */
  readonly metrics?: ConsumerGroupMetrics;
  /**
   * Optional rebalance-coalescing window (ms). When set, `join()` and
   * `leave()` no longer fire a synchronous rebalance — instead, an
   * unref'd timer is armed and `proposeRebalance` runs once after the
   * cadence, batching all pending member-set changes into a single
   * rebalance event.
   *
   * **Caveat:** `JoinResult.partitions` will be empty (and
   * `committedOffsets` empty) for joiners whose rebalance hasn't fired
   * yet. Consumers MUST listen to the `'rebalance'` event for the
   * authoritative assignment. The `JoinResult.partitions` shortcut is
   * only reliable when coalescing is OFF (default).
   *
   * Heartbeat-driven eviction stays on the fast path — when a heartbeat
   * sweep evicts stale members, the rebalance fires immediately rather
   * than waiting for the cadence (operator decision: failures need
   * fast remediation; opt-in burst-coalescing is a steady-state
   * optimization, not an incident-response one).
   *
   * Operator-driven `setPartitions` also fires immediately. Default off
   * — omitting preserves the v0.12.0 synchronous-rebalance behavior.
   */
  readonly rebalanceCoalesceMs?: number;
  /**
   * Optional auto-prune cadence (ms). When set, an unref'd recurring
   * timer fires `cg-drop-group` for the bound group when it has been
   * idle (no members) for at least `idleTtlMs` since its last
   * rebalance. Useful for ephemeral group ids that may never call
   * `drop()` explicitly.
   *
   * The sweep is deterministic — every replica running the same SM
   * with the same `idleTtlMs` and the same observed `nowMs` would
   * compute the same drop. In a real Raft deployment, only the leader
   * should arm the sweep to avoid duplicate proposals; the
   * `InMemoryConsumerGroup` ref impl arms unconditionally because it
   * is single-node by definition.
   *
   * Default off — omitting preserves the v0.12.0 retain-forever
   * behavior. Call `stopIdleSweep()` to cancel the timer manually
   * (e.g. on graceful shutdown).
   */
  readonly idleTtlMs?: number;
}

/**
 * Single-node, in-process ConsumerGroup over the T6b state machine.
 * Synthesizes log indices locally — suitable for in-process reference
 * use, tests, and CLI scaffolding. NOT a substitute for a real Raft
 * cluster when you need replicated group state.
 *
 * **Restart caveat (T6 audit F10):** the local log-index counter
 * (`nextIndex`) resets to 1 on every construction. Generation tokens
 * therefore decrease across `InMemoryConsumerGroup` reconstruction
 * — fine within a single process lifetime, but **not safe to share an
 * `OffsetStore` (or its `FencedOffsetStore` decorator) across multiple
 * `InMemoryConsumerGroup` instances** without an external generation
 * prefix. Production deployments should use a real Raft-backed
 * `ConsumerGroup` impl where the log index persists.
 */
export class InMemoryConsumerGroup implements ConsumerGroup {
  private readonly sm: ConsumerGroupStateMachine;
  private readonly emitter = new EventEmitter();
  private readonly groupId: string;
  private readonly assignor: Assignor;
  private readonly nowFn: () => number;
  private readonly sessionTimeoutMs: number | undefined;
  private readonly offsetStore: OffsetStore | undefined;
  private readonly metrics: ConsumerGroupMetrics | undefined;
  private readonly rebalanceCoalesceMs: number | undefined;
  private rebalanceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleTtlMs: number | undefined;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  private partitions: AssignmentPartitionId[];
  private nextIndex = 1;
  private nextTerm = 1;

  constructor(opts: InMemoryConsumerGroupOptions) {
    this.groupId = opts.groupId;
    this.assignor = opts.assignor;
    this.nowFn = opts.now ?? Date.now;
    this.sessionTimeoutMs = opts.sessionTimeoutMs;
    this.offsetStore = opts.offsetStore;
    this.metrics = opts.metrics;
    this.rebalanceCoalesceMs = opts.rebalanceCoalesceMs;
    this.idleTtlMs = opts.idleTtlMs;
    this.partitions = [...(opts.partitions ?? [])];
    this.sm = new ConsumerGroupStateMachine(
      opts.clusterConfig ?? { members: ['local'] },
    );
    if (this.idleTtlMs !== undefined && this.idleTtlMs > 0) {
      this.startIdleSweep();
    }
  }

  async join(spec: MemberJoinSpec): Promise<JoinResult> {
    this.applyCommand({
      type: 'cg-join',
      groupId: this.groupId,
      memberId: spec.memberId,
      subscriptions: spec.subscriptions ?? [],
      nowMs: this.nowFn(),
    });
    this.rebalanceIfPending();
    const partitions = this.sm.getAssignment(this.groupId, spec.memberId) ?? [];
    const committedOffsets = await this.fetchCommittedOffsets(partitions);
    return {
      generation: this.sm.getGeneration(this.groupId) ?? 0,
      partitions,
      ...(committedOffsets ? { committedOffsets } : {}),
    };
  }

  async leave(memberId: MemberId): Promise<void> {
    this.applyCommand({
      type: 'cg-leave',
      groupId: this.groupId,
      memberId,
    });
    this.rebalanceIfPending();
  }

  async heartbeat(memberId: MemberId): Promise<HeartbeatResult> {
    const result = this.applyCommand({
      type: 'cg-heartbeat',
      groupId: this.groupId,
      memberId,
      nowMs: this.nowFn(),
      sessionTimeoutMs: this.sessionTimeoutMs,
    });
    if (result?.kind === 'heartbeat-stale') {
      return {
        ok: false,
        reason: result.reason,
        evicted: [],
        generation: this.sm.getGeneration(this.groupId) ?? 0,
      };
    }
    const evicted = result?.kind === 'heartbeat-ok' ? result.evicted : [];
    // Eviction stays on the fast path even when coalescing is on —
    // failures need fast remediation; bursts of voluntary joins/leaves
    // are the only thing the coalesce window targets.
    this.rebalanceIfPending(evicted.length > 0);
    return {
      ok: true,
      evicted,
      generation: this.sm.getGeneration(this.groupId) ?? 0,
    };
  }

  current(): CurrentMembership {
    const snap = this.sm.getGroup(this.groupId);
    if (!snap) {
      return {
        groupId: this.groupId,
        generation: 0,
        members: [],
        assignment: [],
        partitions: [...this.partitions],
        assignorName: null,
        pendingRebalance: false,
      };
    }
    return this.toMembership(snap);
  }

  getAssignment(memberId: MemberId): ReadonlyArray<AssignmentPartitionId> | null {
    return this.sm.getAssignment(this.groupId, memberId);
  }

  on(
    event: 'rebalance',
    listener: (e: ConsumerGroupRebalanceEvent) => void,
  ): () => void {
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }

  /**
   * Force any pending coalesced rebalance to fire now. No-op when
   * coalescing is off or no rebalance is pending. Useful for tests and
   * graceful shutdown — call before tearing down a group to drain
   * any in-flight coalesce window.
   */
  flushPendingRebalance(): void {
    if (this.rebalanceTimer !== null) {
      clearTimeout(this.rebalanceTimer);
      this.rebalanceTimer = null;
    }
    const snap = this.sm.getGroup(this.groupId);
    if (snap?.pendingRebalance) this.proposeRebalance();
  }

  async drop(): Promise<void> {
    if (this.rebalanceTimer !== null) {
      clearTimeout(this.rebalanceTimer);
      this.rebalanceTimer = null;
    }
    this.applyCommand({ type: 'cg-drop-group', groupId: this.groupId });
    if (this.metrics) this.metrics.setMembers(0);
  }

  /**
   * Cancel the auto-prune sweep timer. Idempotent — calling on a group
   * with no sweep armed (or after a previous stop) is a no-op. Pair with
   * graceful shutdown when `idleTtlMs` was set at construction.
   */
  stopIdleSweep(): void {
    if (this.idleSweepTimer !== null) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
  }

  private startIdleSweep(): void {
    if (this.idleSweepTimer !== null || this.idleTtlMs === undefined) return;
    const handle = setInterval(() => this.idleSweepTick(), this.idleTtlMs);
    handle.unref?.();
    this.idleSweepTimer = handle;
  }

  private idleSweepTick(): void {
    if (this.idleTtlMs === undefined) return;
    const snap = this.sm.getGroup(this.groupId);
    if (!snap) return;
    // Only prune groups that have actually rebalanced at least once —
    // a brand-new group with `lastRebalanceAtMs === null` hasn't had
    // the chance to be considered idle yet.
    if (
      snap.members.length === 0 &&
      snap.lastRebalanceAtMs !== null &&
      snap.lastRebalanceAtMs < this.nowFn() - this.idleTtlMs
    ) {
      this.applyCommand({ type: 'cg-drop-group', groupId: this.groupId });
    }
  }

  /**
   * Replace the partition set this group manages. Triggers an immediate
   * rebalance if the set differs from the current one.
   */
  setPartitions(partitions: ReadonlyArray<AssignmentPartitionId>): void {
    const next = [...partitions].sort();
    const cur = [...this.partitions].sort();
    if (sameStringArray(next, cur)) return;
    this.partitions = [...partitions];
    this.proposeRebalance();
  }

  // ───────────────────────── internals ─────────────────────────

  private applyCommand(command: ConsumerGroupCommand) {
    const entry: RaftLogEntry<ConsumerGroupCommand> = {
      index: this.nextIndex++,
      term: this.nextTerm,
      command,
    };
    return this.sm.apply(entry);
  }

  private rebalanceIfPending(immediate = false): void {
    const snap = this.sm.getGroup(this.groupId);
    if (!snap || !snap.pendingRebalance) return;
    if (this.rebalanceCoalesceMs !== undefined && !immediate) {
      // Already-armed timer batches further pending changes — re-arming
      // would only push the firing later, so we skip if the timer is set.
      if (this.rebalanceTimer !== null) return;
      const handle = setTimeout(() => {
        this.rebalanceTimer = null;
        // Re-check pendingRebalance — it could have been cleared by an
        // eviction-driven immediate flush during the cadence window.
        const after = this.sm.getGroup(this.groupId);
        if (after && after.pendingRebalance) this.proposeRebalance();
      }, this.rebalanceCoalesceMs);
      // Don't keep the process alive on a coalesce-pending tick.
      handle.unref?.();
      this.rebalanceTimer = handle;
      return;
    }
    // Clear any pending timer — we're about to propose anyway.
    if (this.rebalanceTimer !== null) {
      clearTimeout(this.rebalanceTimer);
      this.rebalanceTimer = null;
    }
    this.proposeRebalance();
  }

  private proposeRebalance(): void {
    const snap = this.sm.getGroup(this.groupId);
    const memberIds = snap ? snap.members.map((m) => m.memberId) : [];
    const subscriptions = buildSubscriptionsMap(snap);
    const assignment = this.assignor.assign(memberIds, this.partitions, subscriptions);
    const entries: ReadonlyArray<readonly [MemberId, ReadonlyArray<AssignmentPartitionId>]> =
      [...assignment.entries()].map(([m, ps]) => [m, [...ps]] as const);
    this.applyCommand({
      type: 'cg-rebalance',
      groupId: this.groupId,
      assignmentEntries: entries,
      partitionsKnown: this.partitions,
      assignorName: this.assignor.name,
      nowMs: this.nowFn(),
    });
    const after = this.sm.getGroup(this.groupId);
    if (!after) return;
    if (this.metrics) {
      this.metrics.recordRebalance();
      this.metrics.setMembers(after.members.length);
    }
    const event: ConsumerGroupRebalanceEvent = {
      groupId: this.groupId,
      generation: after.generation,
      assignment: after.assignment,
      partitions: after.partitions,
      assignorName: after.assignorName ?? this.assignor.name,
    };
    this.emitter.emit('rebalance', event);
  }

  private async fetchCommittedOffsets(
    partitions: ReadonlyArray<AssignmentPartitionId>,
  ): Promise<ReadonlyMap<AssignmentPartitionId, CommittedOffset | null> | null> {
    if (!this.offsetStore) return null;
    const result = new Map<AssignmentPartitionId, CommittedOffset | null>();
    await Promise.all(
      partitions.map(async (p) => {
        const committed = await this.offsetStore!.fetch(this.groupId, p);
        result.set(p, committed);
        if (committed && this.metrics) {
          this.metrics.setCommittedOffset(p, committed.offset);
        }
      }),
    );
    return result;
  }

  private toMembership(snap: ConsumerGroupSnapshot): CurrentMembership {
    return {
      groupId: snap.groupId,
      generation: snap.generation,
      members: snap.members.map((m) => m.memberId),
      assignment: snap.assignment,
      partitions: snap.partitions,
      assignorName: snap.assignorName,
      pendingRebalance: snap.pendingRebalance,
    };
  }
}

function sameStringArray(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Build the per-member subscriptions map passed to {@link Assignor.assign}.
 * Iteration order over the returned Map is sorted by member id (the SM
 * snapshot already sorts members by memberId), and each per-member
 * subscription array is sorted independently — together these meet the
 * determinism contract documented on the Assignor interface.
 */
function buildSubscriptionsMap(
  snap: ConsumerGroupSnapshot | null,
): ReadonlyMap<MemberId, ReadonlyArray<string>> {
  const result = new Map<MemberId, ReadonlyArray<string>>();
  if (!snap) return result;
  for (const m of snap.members) {
    result.set(m.memberId, [...m.subscriptions].sort());
  }
  return result;
}
