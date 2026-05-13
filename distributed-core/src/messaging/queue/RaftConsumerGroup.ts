/**
 * Raft-backed reference implementation of the {@link ConsumerGroup}
 * contract (T6 polish F7 / library-expansion-3).
 *
 * Single-node {@link InMemoryConsumerGroup} synthesizes log indices
 * locally and applies commands directly to its private state machine.
 * Multi-node deployments instead route every member-set change through
 * Raft consensus: the leader proposes; every replica applies the same
 * commands in the same order; followers never propose.
 *
 * `RaftConsumerGroup` is the canonical wire-up. Construct one per
 * replica; pass the *same* {@link ConsumerGroupStateMachine} instance
 * you installed on the underlying {@link RaftNode} as the apply target.
 * The wrapper:
 *
 *   - submits `cg-join` / `cg-leave` / `cg-heartbeat` / `cg-rebalance` /
 *     `cg-drop-group` commands via `node.propose`, awaiting commit + apply,
 *   - watches the node's `entry-applied` events for replicated rebalances
 *     so that *every* replica (leader + followers) emits a public
 *     `'rebalance'` event to local listeners on the same generation,
 *   - on the leader, automatically follows up a member-set change with
 *     a `cg-rebalance` proposal when the apply result reports
 *     `pendingRebalance: true`,
 *   - reads from the shared state machine for synchronous accessors
 *     (`current`, `getAssignment`).
 *
 * Errors from the underlying node ({@link NotLeaderError},
 * {@link LeadershipLostError}, etc.) propagate unchanged. Followers
 * receive `NotLeaderError` from `join` / `leave` / `heartbeat` / `drop`
 * — redirect those calls to the current leader (typically via your
 * RPC router). The `current` / `getAssignment` accessors and
 * `'rebalance'` events stay valid on followers because they read from
 * the locally-applied state machine.
 *
 * Out of scope for the reference impl:
 *   - Optional `rebalanceCoalesceMs` / `idleTtlMs` (the in-memory ref
 *     impl handles those locally; in a Raft deployment, only the
 *     leader should arm such timers, which means an additional
 *     leadership-aware lifecycle layer that this minimal reference
 *     skips). Add them per-deployment as needed.
 *   - Snapshot install / replay coordination — the underlying state
 *     machine handles that via {@link ConsumerGroupStateMachine}'s
 *     export/import.
 */

import { EventEmitter } from 'eventemitter3';
import type {
  Assignor,
  MemberId,
  AssignmentPartitionId,
} from './Assignor';
import type {
  ConsumerGroupCommand,
  ConsumerGroupApplyResult,
  ConsumerGroupSnapshot,
} from './ConsumerGroupStateMachine';
import { ConsumerGroupStateMachine } from './ConsumerGroupStateMachine';
import type {
  ConsumerGroup,
  MemberJoinSpec,
  JoinResult,
  HeartbeatResult,
  CurrentMembership,
  ConsumerGroupRebalanceEvent,
} from './ConsumerGroup';
import type { OffsetStore, CommittedOffset } from './OffsetStore';
import type { ConsumerGroupMetrics } from './QueueMetrics';

/**
 * Minimal Raft node surface that {@link RaftConsumerGroup} needs.
 * Decouples from the concrete `RaftNode` class so tests can pass a
 * mock and so consumers can compose alternate Raft implementations.
 *
 * The underlying node MUST be configured with a
 * {@link ConsumerGroupStateMachine} as its apply target. The same SM
 * instance is also passed to {@link RaftConsumerGroupOptions} so this
 * wrapper can read snapshots locally without going through the node.
 */
export interface RaftConsumerGroupNode {
  propose(
    command: ConsumerGroupCommand,
    deadlineMs?: number,
  ): Promise<{ index: number; result: unknown }>;
  on(
    event: 'entry-applied',
    listener: (info: { index: number; result: unknown }) => void,
  ): void;
  off(
    event: 'entry-applied',
    listener: (info: { index: number; result: unknown }) => void,
  ): void;
}

export interface RaftConsumerGroupOptions {
  readonly groupId: string;
  readonly assignor: Assignor;
  /**
   * The {@link ConsumerGroupStateMachine} installed on the underlying
   * Raft node. The wrapper reads from it for sync accessors and to
   * compute rebalance assignments before proposing.
   */
  readonly stateMachine: ConsumerGroupStateMachine;
  /**
   * Static partition set this group manages. Use {@link setPartitions}
   * to change at runtime — that triggers an immediate rebalance proposal
   * (leader-only).
   */
  readonly partitions?: ReadonlyArray<AssignmentPartitionId>;
  /**
   * Session timeout for heartbeat-driven eviction. When set, every
   * `heartbeat()` proposal carries `sessionTimeoutMs` so the SM can
   * sweep stale members deterministically.
   */
  readonly sessionTimeoutMs?: number;
  /** Clock injection. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Optional T7 OffsetStore — same shape as {@link InMemoryConsumerGroup}. */
  readonly offsetStore?: OffsetStore;
  /** Optional T12 metrics — same shape as {@link InMemoryConsumerGroup}. */
  readonly metrics?: ConsumerGroupMetrics;
  /**
   * Per-proposal deadline in ms. Forwarded to `node.propose`. Omitting
   * uses the underlying node's default proposal timeout.
   */
  readonly proposalTimeoutMs?: number;
}

export class RaftConsumerGroup implements ConsumerGroup {
  private readonly node: RaftConsumerGroupNode;
  private readonly groupId: string;
  private readonly assignor: Assignor;
  private readonly sm: ConsumerGroupStateMachine;
  private partitions: AssignmentPartitionId[];
  private readonly nowFn: () => number;
  private readonly sessionTimeoutMs: number | undefined;
  private readonly offsetStore: OffsetStore | undefined;
  private readonly metrics: ConsumerGroupMetrics | undefined;
  private readonly proposalTimeoutMs: number | undefined;
  private readonly emitter = new EventEmitter();
  private readonly entryAppliedHandler: (info: {
    index: number;
    result: unknown;
  }) => void;
  private lastEmittedGeneration = 0;
  private closed = false;

  constructor(node: RaftConsumerGroupNode, opts: RaftConsumerGroupOptions) {
    this.node = node;
    this.groupId = opts.groupId;
    this.assignor = opts.assignor;
    this.sm = opts.stateMachine;
    this.partitions = [...(opts.partitions ?? [])];
    this.nowFn = opts.now ?? Date.now;
    this.sessionTimeoutMs = opts.sessionTimeoutMs;
    this.offsetStore = opts.offsetStore;
    this.metrics = opts.metrics;
    this.proposalTimeoutMs = opts.proposalTimeoutMs;
    this.entryAppliedHandler = (info) => this.onEntryApplied(info);
    this.node.on('entry-applied', this.entryAppliedHandler);
  }

  async join(spec: MemberJoinSpec): Promise<JoinResult> {
    const reply = await this.proposeCommand({
      type: 'cg-join',
      groupId: this.groupId,
      memberId: spec.memberId,
      subscriptions: spec.subscriptions ?? [],
      nowMs: this.nowFn(),
    });
    if (joinedAndPendingRebalance(reply.result as ConsumerGroupApplyResult)) {
      await this.proposeRebalance();
    }
    const partitions = this.sm.getAssignment(this.groupId, spec.memberId) ?? [];
    const committedOffsets = await this.fetchCommittedOffsets(partitions);
    return {
      generation: this.sm.getGeneration(this.groupId) ?? 0,
      partitions,
      ...(committedOffsets ? { committedOffsets } : {}),
    };
  }

  async leave(memberId: MemberId): Promise<void> {
    const reply = await this.proposeCommand({
      type: 'cg-leave',
      groupId: this.groupId,
      memberId,
    });
    if (leftAndPendingRebalance(reply.result as ConsumerGroupApplyResult)) {
      await this.proposeRebalance();
    }
  }

  async heartbeat(memberId: MemberId): Promise<HeartbeatResult> {
    const reply = await this.proposeCommand({
      type: 'cg-heartbeat',
      groupId: this.groupId,
      memberId,
      nowMs: this.nowFn(),
      sessionTimeoutMs: this.sessionTimeoutMs,
    });
    const result = reply.result as ConsumerGroupApplyResult;
    if (result.kind === 'heartbeat-stale') {
      return {
        ok: false,
        reason: result.reason,
        evicted: [],
        generation: this.sm.getGeneration(this.groupId) ?? 0,
      };
    }
    const evicted = result.kind === 'heartbeat-ok' ? result.evicted : [];
    if (
      result.kind === 'heartbeat-ok' &&
      evicted.length > 0 &&
      result.pendingRebalance
    ) {
      await this.proposeRebalance();
    }
    return {
      ok: true,
      evicted,
      generation: this.sm.getGeneration(this.groupId) ?? 0,
    };
  }

  async drop(): Promise<void> {
    await this.proposeCommand({
      type: 'cg-drop-group',
      groupId: this.groupId,
    });
    if (this.metrics) this.metrics.setMembers(0);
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
   * Replace the partition set this group manages and propose an
   * immediate rebalance (leader-only). Throws {@link NotLeaderError}
   * on a follower.
   */
  async setPartitions(
    partitions: ReadonlyArray<AssignmentPartitionId>,
  ): Promise<void> {
    const next = [...partitions].sort();
    const cur = [...this.partitions].sort();
    if (sameStringArray(next, cur)) return;
    this.partitions = [...partitions];
    await this.proposeRebalance();
  }

  /**
   * Detach the entry-applied listener from the underlying node. Idempotent.
   * Call on graceful shutdown so the wrapper stops mirroring rebalances.
   * The state machine and node are left untouched.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.node.off('entry-applied', this.entryAppliedHandler);
  }

  // ───────────────────────── internals ─────────────────────────

  private proposeCommand(
    command: ConsumerGroupCommand,
  ): Promise<{ index: number; result: unknown }> {
    return this.node.propose(command, this.proposalTimeoutMs);
  }

  private async proposeRebalance(): Promise<void> {
    const snap = this.sm.getGroup(this.groupId);
    const memberIds = snap ? snap.members.map((m) => m.memberId) : [];
    const subscriptions = buildSubscriptionsMap(snap);
    const assignment = this.assignor.assign(memberIds, this.partitions, subscriptions);
    const entries: ReadonlyArray<
      readonly [MemberId, ReadonlyArray<AssignmentPartitionId>]
    > = [...assignment.entries()].map(([m, ps]) => [m, [...ps]] as const);
    await this.proposeCommand({
      type: 'cg-rebalance',
      groupId: this.groupId,
      assignmentEntries: entries,
      partitionsKnown: this.partitions,
      assignorName: this.assignor.name,
      nowMs: this.nowFn(),
    });
  }

  private onEntryApplied(info: { index: number; result: unknown }): void {
    const result = info.result as ConsumerGroupApplyResult | undefined;
    if (!result || result.kind !== 'rebalanced') return;
    if (result.groupId !== this.groupId) return;
    if (result.generation === this.lastEmittedGeneration) return;
    const snap = this.sm.getGroup(this.groupId);
    if (!snap) return;
    this.lastEmittedGeneration = result.generation;
    if (this.metrics) {
      this.metrics.recordRebalance();
      this.metrics.setMembers(snap.members.length);
    }
    const event: ConsumerGroupRebalanceEvent = {
      groupId: snap.groupId,
      generation: snap.generation,
      assignment: snap.assignment,
      partitions: snap.partitions,
      assignorName: snap.assignorName ?? this.assignor.name,
    };
    this.emitter.emit('rebalance', event);
  }

  private async fetchCommittedOffsets(
    partitions: ReadonlyArray<AssignmentPartitionId>,
  ): Promise<ReadonlyMap<
    AssignmentPartitionId,
    CommittedOffset | null
  > | null> {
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

function joinedAndPendingRebalance(r: ConsumerGroupApplyResult): boolean {
  return r.kind === 'joined' && r.pendingRebalance;
}

function leftAndPendingRebalance(r: ConsumerGroupApplyResult): boolean {
  return r.kind === 'left' && r.pendingRebalance;
}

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
