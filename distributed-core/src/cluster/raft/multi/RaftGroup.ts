/**
 * RaftGroup — typed wrapper around a {@link RaftNode} scoped to a
 * single multi-Raft group (F2a).
 *
 * Provides the same proposal / read / introspection surface as
 * {@link RaftNode}, but parameterised by user command and apply-result
 * types so callers don't have to widen everything to `unknown` when
 * using a custom {@link IRaftStateMachine}.
 *
 * Ownership: the {@link MultiRaftCoordinator} constructs and owns the
 * underlying {@link RaftNode}, log, state store, and snapshot manager.
 * `RaftGroup` is a thin facade — destruction is performed via
 * {@link MultiRaftCoordinator.destroyGroup}, NOT by calling stop on
 * this object directly.
 */

import { EventEmitter } from 'eventemitter3';
import type { RaftNode } from '../node/RaftNode';
import type { IRaftStateMachine } from '../state/IRaftStateMachine';
import type { RaftNodeRole } from '../types';

export interface RaftGroupEvents {
  'role-change': [{ role: RaftNodeRole; term: number }];
  'leader-change': [{ leaderId: string | null; term: number }];
  'commit-advanced': [{ commitIndex: number }];
  'entry-applied': [{ index: number; result: unknown }];
  'snapshot-created': [{ index: number; term: number }];
  'snapshot-installed': [{ index: number; term: number; fromLeader: string }];
  'term-changed': [{ prevTerm: number; newTerm: number }];
}

/**
 * Typed wrapper around a single Raft group hosted by the
 * {@link MultiRaftCoordinator}.
 *
 * @typeParam TCommand — user command type understood by the state machine
 * @typeParam TResult  — apply result returned by the state machine
 */
export class RaftGroup<TCommand = unknown, TResult = unknown>
  extends EventEmitter<RaftGroupEvents>
{
  /** Stable identifier for this group. */
  public readonly groupId: string;

  constructor(
    groupId: string,
    private readonly raftNode: RaftNode,
    private readonly stateMachine: IRaftStateMachine<TCommand, TResult>,
  ) {
    super();
    this.groupId = groupId;
    this.wireRaftNodeEvents();
  }

  // ---------------------------------------------------------------------------
  // Proposals / reads
  // ---------------------------------------------------------------------------

  /**
   * Propose a typed command through this group's Raft log. Resolves
   * once the entry is committed and applied to the state machine. The
   * `result` is typed by the group's state machine.
   *
   * Throws {@link NotLeaderError} when this node is not the leader for
   * this group. Throws {@link RaftTimeoutError} when the proposal does
   * not commit within the configured deadline.
   */
  async propose(
    command: TCommand,
    deadlineMs?: number,
  ): Promise<{ index: number; result: TResult }> {
    // Cast through unknown — the underlying RaftNode is generic across
    // command types but its surface is declared with the historical
    // `RaftCommand` shape. The MultiRaftCoordinator gives each group
    // its own RaftNode + state machine, so the routing is sound.
    const r = await this.raftNode.propose(
      command as unknown as never,
      deadlineMs,
    );
    return { index: r.index, result: r.result as TResult };
  }

  /**
   * Linearisable read barrier. Returns a commit index the caller must
   * wait for `lastApplied` to reach before reading from the state
   * machine.
   */
  readIndex(): Promise<number> {
    return this.raftNode.readIndex();
  }

  // ---------------------------------------------------------------------------
  // Introspection
  // ---------------------------------------------------------------------------

  isLeader(): boolean {
    return this.raftNode.isLeader();
  }

  getLeaderId(): string | null {
    return this.raftNode.getLeaderId();
  }

  getCurrentTerm(): number {
    return this.raftNode.getCurrentTerm();
  }

  getCommitIndex(): number {
    return this.raftNode.getCommitIndex();
  }

  getLastApplied(): number {
    return this.raftNode.getLastApplied();
  }

  getRole(): RaftNodeRole {
    return this.raftNode.getRole();
  }

  /**
   * Return the user-supplied state machine. Callers invoke their own
   * domain methods on this object (e.g. `getCounter()`).
   */
  getStateMachine(): IRaftStateMachine<TCommand, TResult> {
    return this.stateMachine;
  }

  /**
   * Underlying {@link RaftNode}. Exposed for advanced harness /
   * integration use; production callers should prefer the typed
   * surface above.
   */
  getRaftNode(): RaftNode {
    return this.raftNode;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Re-emit a fixed set of {@link RaftNode} events scoped to this
   * group. The underlying node is constructed by the coordinator and
   * destroyed when the group is destroyed; we listen for its lifetime.
   */
  private wireRaftNodeEvents(): void {
    this.raftNode.on('role-change', (e) => this.emit('role-change', e));
    this.raftNode.on('leader-change', (e) => this.emit('leader-change', e));
    this.raftNode.on('commit-advanced', (e) => this.emit('commit-advanced', e));
    this.raftNode.on('entry-applied', (e) => this.emit('entry-applied', e));
    this.raftNode.on('snapshot-created', (e) => this.emit('snapshot-created', e));
    this.raftNode.on('snapshot-installed', (e) => this.emit('snapshot-installed', e));
    this.raftNode.on('term-changed', (e) => this.emit('term-changed', e));
  }
}
