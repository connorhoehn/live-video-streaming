/**
 * Consumer-group state machine on Raft (T6b / library-expansion-3).
 *
 * Replicated state for a Kafka-style consumer group. Group state is just
 * another command stream over `RaftStateMachineBase` — no Kafka-style
 * "group coordinator node" election (option B from blocker #5: full
 * Raft-based topology, no coordinator-node).
 *
 * Commands (the user-side `TCommand` parameter):
 *   - `cg-join`       — register a member with subscriptions
 *   - `cg-leave`      — voluntary departure
 *   - `cg-heartbeat`  — liveness refresh; honors optional eviction sweep
 *                       when `sessionTimeoutMs` is supplied (deterministic:
 *                       eviction reads `nowMs` from the command, not
 *                       wall-clock).
 *   - `cg-rebalance`  — install a new assignment computed by the leader
 *                       (the assignor lives in T6a; the leader picks one,
 *                       computes `member→partitions`, and proposes the
 *                       result so apply stays trivially deterministic).
 *
 * Fencing-token derivation rule (precise, since T6c will rely on this):
 *   `generation = entry.index` of the `cg-rebalance` command that
 *   installed the current assignment.
 *
 *   Why log index, not Raft term: term doesn't bump per rebalance. Two
 *   rebalances inside one leader's tenure must yield distinct fencing
 *   tokens, and Raft's log index is the only field that's strictly
 *   monotonic across every applied command. Fencing therefore survives
 *   the standard pathological case of "member leaves and rejoins under
 *   the same id within one term" — the rejoin's rebalance gets a
 *   strictly higher index than the original.
 *
 *   Replay safety: log index is a stable property of the log; replaying
 *   from a snapshot yields the same generation values. Followers and
 *   recovered nodes converge on byte-identical state.
 *
 * Determinism contract: every field that mutates state is sourced from
 * the command (`nowMs`, `assignmentEntries`, etc.) or the entry
 * (`entry.index` for the fencing token). The state machine never reads
 * the wall clock or random values.
 *
 * Out of scope here (T6c picks up):
 *   - Async public-facing `ConsumerGroup` contract (join/leave/heartbeat
 *     awaitables; `'rebalance'` events).
 *   - Leader-side orchestration that watches `pendingRebalance` and
 *     proposes `cg-rebalance` commands.
 *   - Hooking T7 `OffsetStore` and T12 `ConsumerGroupMetrics` (T6d).
 */

import { RaftStateMachineBase } from '../../cluster/raft/state/RaftStateMachineBase';
import type {
  RaftLogEntry,
  RaftClusterConfig,
} from '../../cluster/raft/types';
import type { MemberId, AssignmentPartitionId } from './Assignor';

// =============================================================================
// Commands
// =============================================================================

export interface CgJoinCommand {
  readonly type: 'cg-join';
  readonly groupId: string;
  readonly memberId: MemberId;
  /** Topic / partition-set names this member is willing to consume. Opaque to the SM. */
  readonly subscriptions: ReadonlyArray<string>;
  /** Caller-supplied clock — required for replica-determinism. */
  readonly nowMs: number;
}

export interface CgLeaveCommand {
  readonly type: 'cg-leave';
  readonly groupId: string;
  readonly memberId: MemberId;
}

export interface CgHeartbeatCommand {
  readonly type: 'cg-heartbeat';
  readonly groupId: string;
  readonly memberId: MemberId;
  /** Caller-supplied clock — required for replica-determinism. */
  readonly nowMs: number;
  /**
   * If set, members whose lastHeartbeatMs is older than `nowMs - sessionTimeoutMs`
   * are evicted as part of applying this heartbeat. The eviction sweep
   * reads only `nowMs` — never wall-clock — so every replica computes the
   * same eviction set.
   */
  readonly sessionTimeoutMs?: number;
}

export interface CgRebalanceCommand {
  readonly type: 'cg-rebalance';
  readonly groupId: string;
  /** Pre-computed `member → partitions` assignment from the leader. */
  readonly assignmentEntries: ReadonlyArray<readonly [MemberId, ReadonlyArray<AssignmentPartitionId>]>;
  /** Partition set the leader saw at proposal time (for the snapshot record). */
  readonly partitionsKnown: ReadonlyArray<AssignmentPartitionId>;
  /** Name of the assignor used (for telemetry / debugging only). */
  readonly assignorName: string;
  /** Caller-supplied clock for `lastRebalanceAtMs`. */
  readonly nowMs: number;
}

/**
 * Reclaim the slot a group occupies in the state machine. Idempotent —
 * applying to an unknown groupId is a no-op. The group's record is
 * removed entirely; a subsequent `cg-join` on the same groupId starts
 * a fresh group at generation 0 (the next rebalance bumps it to the
 * `cg-rebalance` log index).
 *
 * Use case: ephemeral group ids (e.g. `groupId = run-${runId}`) leave
 * empty `MutableGroupRecord`s sitting in the SM after their consumers
 * leave. Drop reclaims those records so the SM doesn't grow unbounded
 * over a long-running process.
 */
export interface CgDropGroupCommand {
  readonly type: 'cg-drop-group';
  readonly groupId: string;
}

export type ConsumerGroupCommand =
  | CgJoinCommand
  | CgLeaveCommand
  | CgHeartbeatCommand
  | CgRebalanceCommand
  | CgDropGroupCommand;

// =============================================================================
// Apply results
// =============================================================================

/**
 * Result of applying a `ConsumerGroupCommand` to the state machine.
 *
 * Intended only for consumers building their own Raft-backed
 * `ConsumerGroup` impl over a real `RaftNode`. Everyday consumers using
 * `InMemoryConsumerGroup` do NOT need this type — they use the public
 * `ConsumerGroup` interface (`join` / `leave` / `heartbeat` / `current`
 * / `getAssignment` / `on('rebalance')`).
 *
 * @internal
 */
export type ConsumerGroupApplyResult =
  | { kind: 'joined'; groupId: string; memberId: MemberId; alreadyMember: boolean; pendingRebalance: boolean }
  | { kind: 'left'; groupId: string; memberId: MemberId; wasMember: boolean; pendingRebalance: boolean }
  | { kind: 'heartbeat-ok'; groupId: string; memberId: MemberId; evicted: ReadonlyArray<MemberId>; pendingRebalance: boolean }
  | { kind: 'heartbeat-stale'; groupId: string; memberId: MemberId; reason: 'unknown-group' | 'unknown-member' }
  | { kind: 'rebalanced'; groupId: string; generation: number; assignedMembers: number }
  | { kind: 'group-dropped'; groupId: string; wasPresent: boolean };

// =============================================================================
// State
// =============================================================================

export interface ConsumerGroupMemberSnapshot {
  readonly memberId: MemberId;
  readonly subscriptions: ReadonlyArray<string>;
  readonly lastHeartbeatMs: number;
  readonly joinedAtIndex: number;
}

export interface ConsumerGroupSnapshot {
  readonly groupId: string;
  readonly generation: number;
  readonly members: ReadonlyArray<ConsumerGroupMemberSnapshot>;
  readonly partitions: ReadonlyArray<AssignmentPartitionId>;
  readonly assignment: ReadonlyArray<readonly [MemberId, ReadonlyArray<AssignmentPartitionId>]>;
  readonly assignorName: string | null;
  readonly lastRebalanceAtMs: number | null;
  readonly pendingRebalance: boolean;
}

interface MutableMemberRecord {
  memberId: MemberId;
  subscriptions: ReadonlyArray<string>;
  lastHeartbeatMs: number;
  joinedAtIndex: number;
}

interface MutableGroupRecord {
  groupId: string;
  generation: number;
  members: Map<MemberId, MutableMemberRecord>;
  partitions: ReadonlyArray<AssignmentPartitionId>;
  assignment: Map<MemberId, AssignmentPartitionId[]>;
  assignorName: string | null;
  lastRebalanceAtMs: number | null;
  pendingRebalance: boolean;
}

interface ExportedState {
  groups: ReadonlyArray<ConsumerGroupSnapshot>;
}

// =============================================================================
// State machine
// =============================================================================

/**
 * Consumer-group state machine on Raft.
 *
 * Intended only for consumers building their own Raft-backed
 * `ConsumerGroup` impl over a real `RaftNode` — pass an instance to
 * your replicas as the apply target for `ConsumerGroupCommand` log
 * entries. Everyday consumers using `InMemoryConsumerGroup` do NOT
 * need this class — `InMemoryConsumerGroup` constructs and drives one
 * internally.
 *
 * @internal
 */
export class ConsumerGroupStateMachine extends RaftStateMachineBase<
  ConsumerGroupCommand,
  ConsumerGroupApplyResult
> {
  private groups: Map<string, MutableGroupRecord> = new Map();

  constructor(initialConfig: RaftClusterConfig) {
    super(initialConfig);
  }

  // ───────────────────────── apply ─────────────────────────

  protected applyCommand(
    command: ConsumerGroupCommand,
    entry: RaftLogEntry<ConsumerGroupCommand>,
  ): ConsumerGroupApplyResult {
    switch (command.type) {
      case 'cg-join':
        return this.applyJoin(command, entry.index);
      case 'cg-leave':
        return this.applyLeave(command);
      case 'cg-heartbeat':
        return this.applyHeartbeat(command);
      case 'cg-rebalance':
        return this.applyRebalance(command, entry.index);
      case 'cg-drop-group':
        return this.applyDropGroup(command);
      default: {
        const _exhaustive: never = command;
        throw new Error(`unreachable consumer group command: ${(_exhaustive as { type: string }).type}`);
      }
    }
  }

  private applyDropGroup(cmd: CgDropGroupCommand): ConsumerGroupApplyResult {
    const wasPresent = this.groups.delete(cmd.groupId);
    return { kind: 'group-dropped', groupId: cmd.groupId, wasPresent };
  }

  private applyJoin(cmd: CgJoinCommand, index: number): ConsumerGroupApplyResult {
    const group = this.getOrCreateGroup(cmd.groupId);
    const existing = group.members.get(cmd.memberId);
    if (existing) {
      // F11: a re-join with a CHANGED subscription set must trigger a
      // rebalance — otherwise topic-aware assignors never see the new
      // signal even though the SM is storing it. Sort both sides so
      // determinism is preserved across replicas (the comparison must
      // be order-independent on the public interface side; the SM
      // already stores subscriptions verbatim from the command).
      if (!sameStringArrayUnordered(existing.subscriptions, cmd.subscriptions)) {
        group.pendingRebalance = true;
      }
      // Refresh subscriptions + heartbeat, do not bump joinedAtIndex.
      existing.subscriptions = cmd.subscriptions;
      existing.lastHeartbeatMs = cmd.nowMs;
      return {
        kind: 'joined',
        groupId: cmd.groupId,
        memberId: cmd.memberId,
        alreadyMember: true,
        pendingRebalance: group.pendingRebalance,
      };
    }
    group.members.set(cmd.memberId, {
      memberId: cmd.memberId,
      subscriptions: cmd.subscriptions,
      lastHeartbeatMs: cmd.nowMs,
      joinedAtIndex: index,
    });
    group.pendingRebalance = true;
    return {
      kind: 'joined',
      groupId: cmd.groupId,
      memberId: cmd.memberId,
      alreadyMember: false,
      pendingRebalance: true,
    };
  }

  private applyLeave(cmd: CgLeaveCommand): ConsumerGroupApplyResult {
    const group = this.groups.get(cmd.groupId);
    if (!group || !group.members.has(cmd.memberId)) {
      return {
        kind: 'left',
        groupId: cmd.groupId,
        memberId: cmd.memberId,
        wasMember: false,
        pendingRebalance: group ? group.pendingRebalance : false,
      };
    }
    group.members.delete(cmd.memberId);
    group.assignment.delete(cmd.memberId);
    group.pendingRebalance = true;
    return {
      kind: 'left',
      groupId: cmd.groupId,
      memberId: cmd.memberId,
      wasMember: true,
      pendingRebalance: true,
    };
  }

  private applyHeartbeat(cmd: CgHeartbeatCommand): ConsumerGroupApplyResult {
    const group = this.groups.get(cmd.groupId);
    if (!group) {
      return { kind: 'heartbeat-stale', groupId: cmd.groupId, memberId: cmd.memberId, reason: 'unknown-group' };
    }
    const member = group.members.get(cmd.memberId);
    if (!member) {
      return { kind: 'heartbeat-stale', groupId: cmd.groupId, memberId: cmd.memberId, reason: 'unknown-member' };
    }
    member.lastHeartbeatMs = cmd.nowMs;

    const evicted: MemberId[] = [];
    if (cmd.sessionTimeoutMs !== undefined && cmd.sessionTimeoutMs >= 0) {
      const cutoff = cmd.nowMs - cmd.sessionTimeoutMs;
      // Eviction order is sorted by memberId for byte-identical results
      // across replicas regardless of Map insertion order.
      const candidates = [...group.members.values()].sort((a, b) =>
        a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0,
      );
      for (const m of candidates) {
        if (m.memberId === cmd.memberId) continue; // never evict the heartbeating member
        if (m.lastHeartbeatMs < cutoff) {
          group.members.delete(m.memberId);
          group.assignment.delete(m.memberId);
          evicted.push(m.memberId);
        }
      }
      if (evicted.length > 0) group.pendingRebalance = true;
    }

    return {
      kind: 'heartbeat-ok',
      groupId: cmd.groupId,
      memberId: cmd.memberId,
      evicted,
      pendingRebalance: group.pendingRebalance,
    };
  }

  private applyRebalance(cmd: CgRebalanceCommand, index: number): ConsumerGroupApplyResult {
    const group = this.getOrCreateGroup(cmd.groupId);
    group.assignment = new Map();
    for (const [memberId, partitions] of cmd.assignmentEntries) {
      group.assignment.set(memberId, [...partitions]);
    }
    group.partitions = [...cmd.partitionsKnown];
    group.assignorName = cmd.assignorName;
    group.generation = index; // ← fencing-token derivation rule
    group.lastRebalanceAtMs = cmd.nowMs;
    group.pendingRebalance = false;
    return {
      kind: 'rebalanced',
      groupId: cmd.groupId,
      generation: index,
      assignedMembers: group.assignment.size,
    };
  }

  // ───────────────────────── snapshots ─────────────────────────

  protected exportUserState(): ExportedState {
    const groups: ConsumerGroupSnapshot[] = [];
    // Sort group ids for byte-stable snapshot output.
    const ids = [...this.groups.keys()].sort();
    for (const id of ids) {
      groups.push(this.snapshotOf(this.groups.get(id)!));
    }
    return { groups };
  }

  protected importUserState(state: unknown): void {
    this.groups.clear();
    const exported = state as ExportedState | undefined;
    if (!exported || !exported.groups) return;
    for (const snap of exported.groups) {
      const members = new Map<MemberId, MutableMemberRecord>();
      for (const m of snap.members) {
        members.set(m.memberId, {
          memberId: m.memberId,
          subscriptions: [...m.subscriptions],
          lastHeartbeatMs: m.lastHeartbeatMs,
          joinedAtIndex: m.joinedAtIndex,
        });
      }
      const assignment = new Map<MemberId, AssignmentPartitionId[]>();
      for (const [memberId, partitions] of snap.assignment) {
        assignment.set(memberId, [...partitions]);
      }
      this.groups.set(snap.groupId, {
        groupId: snap.groupId,
        generation: snap.generation,
        members,
        partitions: [...snap.partitions],
        assignment,
        assignorName: snap.assignorName,
        lastRebalanceAtMs: snap.lastRebalanceAtMs,
        pendingRebalance: snap.pendingRebalance,
      });
    }
  }

  // ───────────────────────── read accessors ─────────────────────────

  /** Snapshot of a single group, or null if absent. */
  getGroup(groupId: string): ConsumerGroupSnapshot | null {
    const g = this.groups.get(groupId);
    return g ? this.snapshotOf(g) : null;
  }

  /** Sorted list of known group ids. */
  listGroups(): ReadonlyArray<string> {
    return [...this.groups.keys()].sort();
  }

  /** Current generation (fencing token) for a group, or null if absent. */
  getGeneration(groupId: string): number | null {
    return this.groups.get(groupId)?.generation ?? null;
  }

  /** Current partitions assigned to a member, or null if member absent. */
  getAssignment(groupId: string, memberId: MemberId): ReadonlyArray<AssignmentPartitionId> | null {
    const g = this.groups.get(groupId);
    if (!g) return null;
    const ps = g.assignment.get(memberId);
    return ps ? [...ps] : null;
  }

  // ───────────────────────── helpers ─────────────────────────

  private getOrCreateGroup(groupId: string): MutableGroupRecord {
    let g = this.groups.get(groupId);
    if (!g) {
      g = {
        groupId,
        generation: 0,
        members: new Map(),
        partitions: [],
        assignment: new Map(),
        assignorName: null,
        lastRebalanceAtMs: null,
        pendingRebalance: false,
      };
      this.groups.set(groupId, g);
    }
    return g;
  }

  private snapshotOf(g: MutableGroupRecord): ConsumerGroupSnapshot {
    const members: ConsumerGroupMemberSnapshot[] = [...g.members.values()]
      .map((m) => ({
        memberId: m.memberId,
        subscriptions: [...m.subscriptions],
        lastHeartbeatMs: m.lastHeartbeatMs,
        joinedAtIndex: m.joinedAtIndex,
      }))
      .sort((a, b) => (a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0));
    const assignment: Array<readonly [MemberId, ReadonlyArray<AssignmentPartitionId>]> = [...g.assignment.entries()]
      .map(([memberId, partitions]) => [memberId, [...partitions]] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return {
      groupId: g.groupId,
      generation: g.generation,
      members,
      partitions: [...g.partitions],
      assignment,
      assignorName: g.assignorName,
      lastRebalanceAtMs: g.lastRebalanceAtMs,
      pendingRebalance: g.pendingRebalance,
    };
  }
}

function sameStringArrayUnordered(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  for (let i = 0; i < sortedA.length; i++) {
    if (sortedA[i] !== sortedB[i]) return false;
  }
  return true;
}
