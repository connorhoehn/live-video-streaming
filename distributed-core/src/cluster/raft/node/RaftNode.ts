/**
 * RaftNode — the core consensus engine.
 *
 * Ties together election, replication, persistent state, log, and state
 * machine into a single coherent Raft node. All role transitions,
 * timer management, and RPC dispatch happen here.
 *
 * External callers interact primarily through:
 *   - propose()         — submit a command (leader only)
 *   - proposeWithDedup() — submit with client-session deduplication
 *   - readIndex()        — linearisable read barrier (leader only)
 *
 * Events emitted:
 *   - 'role-change'         { role: RaftNodeRole, term: number }
 *   - 'leader-change'       { leaderId: string | null, term: number }
 *   - 'commit-advanced'     { commitIndex: number }
 *   - 'entry-applied'       { index: number, result: unknown }
 *   - 'snapshot-created'    { index: number, term: number }
 *   - 'snapshot-installed'  { index: number, term: number, fromLeader: string }
 *   - 'term-changed'        { prevTerm: number, newTerm: number }
 */

import { EventEmitter } from 'eventemitter3';
import type {
  RaftConfig,
  RaftLogEntry,
  RaftCommand,
  RaftNodeRole,
  PendingProposal,
} from '../types';
import type {
  AppendEntriesRequest,
  AppendEntriesResponse,
  RequestVoteRequest,
  RequestVoteResponse,
  PreVoteRequest,
  PreVoteResponse,
  InstallSnapshotRequest,
  InstallSnapshotResponse,
  ClientWriteRequest,
  ClientWriteResponse,
  ClientReadRequest,
  ClientReadResponse,
} from '../rpc-types';
import type { IRaftLog } from '../log/RaftLog';
import type { RaftPersistentStateStore } from '../state/RaftPersistentStateStore';
import type { IRaftStateMachine } from '../state/IRaftStateMachine';
import type { EntityRecord, EntitySnapshot } from '../../entity/types';
import type { RaftRpcRouter } from '../rpc/RaftRpcRouter';
import { ElectionManager } from './ElectionManager';
import type { ElectionContext } from './ElectionManager';
import { ReplicationManager } from './ReplicationManager';
import type { ReplicationContext } from './ReplicationManager';
import { ClientSessionTable } from './ClientSessionTable';
import { ReadIndexProtocol } from '../read/ReadIndexProtocol';
import type { ReadIndexContext } from '../read/ReadIndexProtocol';
import type { RaftSnapshotManager } from '../snapshot/RaftSnapshotManager';
import { NotLeaderError, LeadershipLostError, RaftTimeoutError } from '../errors';
import type { MetricsRegistry } from '../../../monitoring/metrics/MetricsRegistry';

// ---------------------------------------------------------------------------
// RaftNode events
// ---------------------------------------------------------------------------
export interface RaftNodeEvents {
  'role-change': [{ role: RaftNodeRole; term: number }];
  'leader-change': [{ leaderId: string | null; term: number }];
  'commit-advanced': [{ commitIndex: number }];
  'entry-applied': [{ index: number; result: unknown }];
  'snapshot-created': [{ index: number; term: number }];
  'snapshot-installed': [{ index: number; term: number; fromLeader: string }];
  'term-changed': [{ prevTerm: number; newTerm: number }];
}

export class RaftNode extends EventEmitter<RaftNodeEvents> {
  // --- Role state ---
  private role: RaftNodeRole = 'follower';
  private leaderId: string | null = null;

  // --- Volatile state ---
  private commitIndex = 0;
  private lastApplied = 0;

  // --- Cached persistent state (mirror of stateStore.get()) ---
  private currentTerm = 0;
  private votedFor: string | null = null;

  // --- Cached log bounds ---
  private lastLogIndex = 0;
  private lastLogTerm = 0;
  private firstLogIndex = 0;

  // --- Sub-managers ---
  private electionMgr: ElectionManager;
  private replicationMgr: ReplicationManager;
  private sessionTable: ClientSessionTable;
  private readIndexProtocol: ReadIndexProtocol;

  // --- Pending proposals (leader only) ---
  private pendingProposals: Map<number, PendingProposal> = new Map();

  // --- Append serialization (prevents concurrent propose() index races) ---
  private appendQueue: Promise<void> = Promise.resolve();

  // --- Snapshot guard (prevents overlapping snapshot I/O) ---
  private snapshotInProgress = false;
  private snapshotPromise: Promise<void> = Promise.resolve();

  // --- Metrics (optional, null-safe) ---
  private readonly metrics: MetricsRegistry | null;

  // --- Bounded-staleness read tracking (P5) ---
  /**
   * Wall-clock millis when the most recent AppendEntries arrived from the
   * leader. Read by {@link BoundedStalenessReadProtocol} to decide
   * whether a follower can serve a bounded-staleness read locally.
   * Zero means "no heartbeat received yet" (e.g., just-started node).
   */
  private lastLeaderHeartbeatAtMs = 0;
  /**
   * The most recent leaderCommit observed in an AppendEntries from the
   * leader. Tracked for diagnostics on bounded reads (lag estimate).
   */
  private lastKnownLeaderCommitIndex = 0;

  // --- Lifecycle ---
  private _isRunning = false;

  /**
   * Raft group identifier (F2). Defaults to `'default'` for
   * single-Raft deployments. The {@link MultiRaftCoordinator} sets a
   * unique `groupId` for each hosted group; the router multiplexes
   * inbound RPCs by this identifier (F2b).
   */
  private readonly groupId: string;

  constructor(
    private readonly nodeId: string,
    private readonly config: RaftConfig,
    private readonly log: IRaftLog,
    private readonly stateStore: RaftPersistentStateStore,
    private readonly stateMachine: IRaftStateMachine,
    private readonly rpcRouter: RaftRpcRouter,
    private readonly getAliveMembers: () => string[],
    private readonly snapshotManager?: RaftSnapshotManager,
    /**
     * Optional ZoneTopology for multi-AZ replication policies. When
     * combined with `config.replication`, ReplicationManager applies
     * per-peer batching and cadence (cross-zone peers get larger
     * batches and slower heartbeats).
     */
    private readonly zoneTopology?: import('../../topology/ZoneTopology').ZoneTopology | null,
    /**
     * Optional Raft group identifier (F2). Falls back to `config.groupId`
     * if provided, or `'default'` otherwise. Stamped onto outbound RPCs
     * once F2b ships the wire-format extension; for F2a it is only
     * stored and exposed via {@link getGroupId} so the
     * {@link MultiRaftCoordinator} can scope per-group state.
     */
    groupId?: string,
  ) {
    super();

    this.groupId = groupId ?? config.groupId ?? 'default';
    this.metrics = config.metrics
      ? config.metrics.child('raft', { group: this.groupId })
      : null;

    this.electionMgr = new ElectionManager(
      config.timerConfig,
      config.preVoteEnabled,
    );
    this.replicationMgr = new ReplicationManager(
      config.timerConfig.heartbeatIntervalMs,
      config.maxBatchSize,
      // CheckQuorum staleness threshold: if a majority of configured peers
      // hasn't responded within max-election-timeout, step down. This bounds
      // how long an isolated leader can keep claiming leadership.
      config.timerConfig.electionTimeoutMaxMs,
      // P4a: optional zone-aware replication policy. When both topology and
      // policy are present, cross-zone peers get the slower-cadence/
      // larger-batch treatment. Otherwise replication is uniform.
      this.zoneTopology ?? null,
      config.replication ?? null,
    );
    this.sessionTable = new ClientSessionTable();
    this.readIndexProtocol = new ReadIndexProtocol({
      leaseReadEnabled: config.leaseReadEnabled,
      maxClockDriftMs: config.maxClockDriftMs,
      electionTimeoutMinMs: config.timerConfig.electionTimeoutMinMs,
    });
  }

  // =========================================================================
  // Public API — proposals
  // =========================================================================

  /**
   * Propose a command to the replicated log. Resolves when the entry is
   * committed and applied to the state machine.
   *
   * Throws {@link NotLeaderError} if this node is not the leader.
   * Throws {@link RaftTimeoutError} if the proposal does not commit within
   * the configured deadline.
   */
  async propose(
    command: RaftCommand,
    deadlineMs?: number,
  ): Promise<{ index: number; result: unknown }> {
    if (this.role !== 'leader') {
      this.metrics?.counter('proposals.rejected', { reason: 'not_leader' }).inc();
      throw new NotLeaderError(this.leaderId);
    }

    this.metrics?.counter('proposals.submitted').inc();
    const term = this.currentTerm;

    // Serialize appends through a queue so concurrent propose() calls
    // don't race on lastLogIndex and log writes.
    const appendDone = this.appendQueue.then(async () => {
      const index = this.lastLogIndex + 1;
      const entry: RaftLogEntry = { index, term, command };
      await this.log.append([entry]);
      this.lastLogIndex = index;
      this.lastLogTerm = term;
      return index;
    });
    this.appendQueue = appendDone.then(() => undefined, () => undefined);
    const index = await appendDone;

    // 2. Create a pending proposal promise.
    const timeoutMs = deadlineMs ?? this.config.proposalTimeoutMs;

    const promise = new Promise<{ index: number; result: unknown }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingProposals.delete(index);
          this.metrics?.counter('proposals.rejected', { reason: 'timeout' }).inc();
          reject(new RaftTimeoutError('propose', timeoutMs));
        }, timeoutMs);

        // Prevent timer from keeping the process alive.
        if (timer && typeof timer === 'object' && 'unref' in timer) {
          (timer as NodeJS.Timeout).unref();
        }

        const proposal: PendingProposal = {
          index,
          term,
          resolve,
          reject,
          deadline: Date.now() + timeoutMs,
          timer,
        };
        this.pendingProposals.set(index, proposal);
      },
    );

    // 3. Trigger immediate replication to all peers (fire-and-forget).
    void this.replicateAndAdvanceCommit();

    // 4. Wait for the entry to be committed and applied.
    return promise;
  }

  /**
   * Propose with client-session deduplication. If the request has already been
   * processed, returns the cached response immediately.
   */
  async proposeWithDedup(
    sessionId: string,
    sequenceNumber: number,
    command: RaftCommand,
  ): Promise<{ index: number; result: unknown }> {
    const check = this.sessionTable.isDuplicate(sessionId, sequenceNumber);
    if (check.duplicate) {
      return { index: -1, result: check.cachedResponse };
    }

    const proposalResult = await this.propose(command);
    this.sessionTable.record(sessionId, sequenceNumber, proposalResult.result);
    return proposalResult;
  }

  /**
   * Linearisable read barrier. Confirms leadership with a heartbeat round
   * (or via lease if enabled) and returns the current commitIndex. The caller
   * should wait until lastApplied >= the returned index before reading from
   * the state machine.
   *
   * Delegates to {@link ReadIndexProtocol} which supports both heartbeat
   * confirmation and lease-based fast reads.
   *
   * Throws {@link NotLeaderError} if leadership cannot be confirmed.
   */
  async readIndex(): Promise<number> {
    try {
      const ctx: ReadIndexContext = {
        isLeader: () => this.role === 'leader',
        getCommitIndex: () => this.commitIndex,
        getLastApplied: () => this.lastApplied,
        getMembers: () => this.getVotingPeers(),
        sendHeartbeat: (peerId) => this.sendHeartbeat(peerId),
      };
      return await this.readIndexProtocol.readIndex(ctx);
    } catch {
      throw new NotLeaderError(this.leaderId);
    }
  }

  // =========================================================================
  // Public API — accessors
  // =========================================================================

  getLeaderId(): string | null {
    return this.leaderId;
  }

  getRole(): RaftNodeRole {
    return this.role;
  }

  getCurrentTerm(): number {
    return this.currentTerm;
  }

  isLeader(): boolean {
    return this.role === 'leader';
  }

  getCommitIndex(): number {
    return this.commitIndex;
  }

  getLastApplied(): number {
    return this.lastApplied;
  }

  getNodeId(): string {
    return this.nodeId;
  }

  /**
   * Return this node's Raft group identifier. Defaults to `'default'`
   * for single-Raft setups. F2b will use this value to stamp outbound
   * RPCs and to register the node with the multiplexed
   * {@link RaftRpcRouter}.
   */
  getGroupId(): string {
    return this.groupId;
  }

  /**
   * Returns the state machine. The declared return type matches the
   * historical `RaftStateMachineFacade` contract used by
   * {@link RaftEntityRegistry}; runtime callers passing in a custom
   * {@link IRaftStateMachine} that doesn't expose entity accessors must
   * not invoke entity-coupled paths (`handleClientRead`,
   * `handleClientWrite`). F2 removes this coupling.
   */
  getStateMachine(): IRaftStateMachine & {
    getEntity(id: string): EntityRecord | null;
    getEntityHost(id: string): string | null;
    getAllKnownEntities(): EntityRecord[];
    getLocalEntities(): EntityRecord[];
    getEntitiesByNode(nodeId: string): EntityRecord[];
    getEntitiesByPrefix(prefix: string): EntityRecord[];
    exportSnapshot(): EntitySnapshot;
    on(event: string, listener: (...args: unknown[]) => void): void;
    off(event: string, listener: (...args: unknown[]) => void): void;
  } {
    return this.stateMachine as IRaftStateMachine & {
      getEntity(id: string): EntityRecord | null;
      getEntityHost(id: string): string | null;
      getAllKnownEntities(): EntityRecord[];
      getLocalEntities(): EntityRecord[];
      getEntitiesByNode(nodeId: string): EntityRecord[];
      getEntitiesByPrefix(prefix: string): EntityRecord[];
      exportSnapshot(): EntitySnapshot;
      on(event: string, listener: (...args: unknown[]) => void): void;
      off(event: string, listener: (...args: unknown[]) => void): void;
    };
  }

  getSessionTable(): ClientSessionTable {
    return this.sessionTable;
  }

  isRunning(): boolean {
    return this._isRunning;
  }

  getLastLogIndex(): number {
    return this.lastLogIndex;
  }

  getLastLogTerm(): number {
    return this.lastLogTerm;
  }

  // --- Bounded-staleness read accessors (P5) ---
  getLastLeaderHeartbeatAtMs(): number {
    return this.lastLeaderHeartbeatAtMs;
  }

  getLastKnownLeaderCommit(): number {
    return this.lastKnownLeaderCommitIndex;
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  async start(): Promise<void> {
    if (this._isRunning) return;

    // 1. Start the log (creates data dir, replays WAL, etc.)
    await this.log.start();

    // 2. Initialise persistent state store and recover term/votedFor.
    await this.stateStore.initialize();
    const persisted = this.stateStore.get();
    this.currentTerm = persisted.currentTerm;
    this.votedFor = persisted.votedFor;

    // 2b. Restore from snapshot if available.
    if (this.snapshotManager) {
      await this.snapshotManager.initialize();
      const snap = await this.snapshotManager.loadLatest();
      if (snap) {
        this.stateMachine.importSnapshot(snap);
        this.sessionTable.importSessions(snap.sessions);
        this.commitIndex = snap.lastIncludedIndex;
        this.lastApplied = snap.lastIncludedIndex;
        this.snapshotManager.resetCounter();
        // Set snapshot boundary so getTerm() can answer prevLogTerm queries
        // for the snapshot point after log compaction.
        this.log.setSnapshotBoundary(snap.lastIncludedIndex, snap.lastIncludedTerm);
      }
    }

    // 3. Recover log bounds. If a snapshot was loaded, the log may be
    //    empty (all entries compacted). Use the snapshot as the floor.
    const lastEntry = await this.log.getLastEntry();
    if (lastEntry.index > 0) {
      this.lastLogIndex = lastEntry.index;
      this.lastLogTerm = lastEntry.term;
    } else if (this.lastApplied > 0) {
      // Log is empty but snapshot was loaded — use snapshot bounds.
      this.lastLogIndex = this.lastApplied;
      this.lastLogTerm = await this.log.getTerm(this.lastApplied);
    }
    this.firstLogIndex = await this.log.getFirstIndex();

    // 4. Replay committed entries into state machine (from snapshot or log).
    // If a snapshot was loaded, lastAppliedIndex is already set — we only
    // replay entries after the snapshot point.
    if (this.stateMachine.lastAppliedIndex < this.lastLogIndex) {
      const start = this.stateMachine.lastAppliedIndex + 1;
      const entries = await this.log.getEntries(start, this.lastLogIndex);
      this.stateMachine.applyBatch(entries);
      this.lastApplied = this.stateMachine.lastAppliedIndex;
      this.commitIndex = this.lastApplied;
    }

    // 5. Register RPC handlers.
    this.registerRpcHandlers();

    // 6. Wire up sub-manager events.
    this.wireElectionEvents();
    this.wireReplicationEvents();

    // 7. Start as follower with election timer.
    this._isRunning = true;
    this.electionMgr.startTimer();

    this.emitRoleChange();
  }

  async stop(): Promise<void> {
    if (!this._isRunning) return;
    this._isRunning = false;
    this.role = 'follower';

    // 1. Stop timers.
    this.electionMgr.stop();
    this.replicationMgr.stop();

    // 2. Reject all pending proposals.
    this.rejectAllPending(new LeadershipLostError());

    // 3. Multi-raft: unregister only our group's handlers. Single-raft
    //    (default group): stop the entire router.
    if (this.groupId !== 'default') {
      this.rpcRouter.unregisterGroup(this.groupId);
    } else {
      this.rpcRouter.stop();
    }

    // 3b. Wait for any in-progress snapshot to finish before closing
    //     the log/state stores it depends on.
    await this.snapshotPromise.catch((_err: unknown) => {
      // Best-effort: await in-flight snapshot during shutdown — snapshot
      // failure is non-fatal; log and state store will be cleaned up next.
    });

    // 4. Stop the log.
    await this.log.stop();

    // 5. Close state store.
    await this.stateStore.close();

    // 6. Close snapshot manager.
    if (this.snapshotManager) {
      await this.snapshotManager.close();
    }
  }

  // =========================================================================
  // Internal: Role transitions
  // =========================================================================

  /** Transition to follower, update term if changed, reset election timer. */
  private async becomeFollower(term: number, leaderId?: string): Promise<void> {
    const oldRole = this.role;
    this.role = 'follower';

    if (leaderId !== undefined) {
      this.leaderId = leaderId;
    }

    // Persist new term if it increased (skip if shutting down — WAL may be closed).
    if (term > this.currentTerm) {
      const prevTerm = this.currentTerm;
      this.currentTerm = term;
      this.votedFor = null;
      if (this._isRunning) {
        await this.stateStore.save({ currentTerm: term, votedFor: null });
        this.metrics?.counter('term.changes').inc();
        this.emit('term-changed', { prevTerm, newTerm: term });
      }
    }

    // Stop leader-only machinery.
    this.replicationMgr.stopHeartbeats();
    this.readIndexProtocol.resetLease();

    // Reject all pending proposals — we are no longer leader.
    this.rejectAllPending(new LeadershipLostError());

    // Reset election timer so we don't immediately start an election.
    this.electionMgr.resetTimer();

    if (oldRole !== 'follower') {
      this.emitRoleChange();
    }
    this.emit('leader-change', { leaderId: this.leaderId, term: this.currentTerm });
  }

  /**
   * Transition to candidate and run an election.
   * If the election is won, transitions to leader.
   * If lost, stays candidate — the next election timeout will retry.
   */
  private async becomeCandidate(): Promise<void> {
    if (!this._isRunning) return;

    this.role = 'candidate';
    this.leaderId = null;
    this.metrics?.counter('leader_elections_total', {}, 'Total Raft leader election attempts').inc();
    this.emitRoleChange();

    const ctx = this.buildElectionContext();
    const won = await this.electionMgr.runElection(ctx);

    if (!this._isRunning) return;

    if (won) {
      await this.becomeLeader();
    } else {
      // Stay candidate, reset timer. Next timeout will trigger another election.
      this.electionMgr.resetTimer();
    }
  }

  /**
   * Transition to leader.
   * - Initialise replication tracking.
   * - Append a no-op entry to commit entries from prior terms.
   * - Start heartbeats.
   */
  private async becomeLeader(): Promise<void> {
    if (!this._isRunning) return;

    this.role = 'leader';
    this.leaderId = this.nodeId;
    this.metrics?.counter('elections.won').inc();
    this.emitRoleChange();
    this.emit('leader-change', { leaderId: this.nodeId, term: this.currentTerm });

    // Stop the election timer — leaders don't need one.
    this.electionMgr.stopTimer();

    // Initialise per-peer replication state.
    const members = this.getVotingPeers();
    this.replicationMgr.initializeForLeadership(members, this.lastLogIndex);

    // Append a no-op entry to commit entries from prior terms (Raft paper S8).
    // Route through the appendQueue to prevent races with concurrent propose().
    const appendNoop = this.appendQueue.then(async () => {
      const noopEntry: RaftLogEntry = {
        index: this.lastLogIndex + 1,
        term: this.currentTerm,
        command: { type: 'noop' },
      };
      await this.log.append([noopEntry]);
      this.lastLogIndex = noopEntry.index;
      this.lastLogTerm = noopEntry.term;
    });
    this.appendQueue = appendNoop.then(() => undefined, () => undefined);
    await appendNoop;

    // Start heartbeats.
    const replCtx = this.buildReplicationContext();
    this.replicationMgr.startHeartbeats(replCtx);

    // Immediate replication of the noop to all peers.
    void this.replicateAndAdvanceCommit();
  }

  // =========================================================================
  // Internal: Entry application
  // =========================================================================

  /**
   * Apply all committed but not-yet-applied entries to the state machine.
   */
  private async applyCommitted(): Promise<void> {
    while (this.lastApplied < this.commitIndex && this._isRunning) {
      const nextIndex = this.lastApplied + 1;
      const entry = await this.log.getEntry(nextIndex);
      if (!entry) break;

      const result = this.stateMachine.apply(entry);
      this.lastApplied = nextIndex;
      this.metrics?.counter('entries_committed_total', {}, 'Total Raft log entries applied to state machine').inc();

      this.emit('entry-applied', { index: nextIndex, result });

      // Resolve pending proposal if one exists for this index.
      const pending = this.pendingProposals.get(nextIndex);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingProposals.delete(nextIndex);
        this.metrics?.counter('proposals.committed').inc();
        pending.resolve({ index: nextIndex, result });
      }

      // Track applied entries for snapshot threshold.
      if (this.snapshotManager) {
        this.snapshotManager.recordAppliedEntry();
        if (this.snapshotManager.shouldTakeSnapshot() && !this.snapshotInProgress) {
          // Fire-and-forget: snapshot I/O runs concurrently so the apply
          // loop isn't blocked. The guard prevents overlapping snapshots.
          // Track the promise so stop() can wait for completion.
          this.snapshotPromise = this.takeSnapshot();
        }
      }
    }
  }

  // =========================================================================
  // Internal: RPC handlers
  // =========================================================================

  private registerRpcHandlers(): void {
    const handlers = {
      onRequestVote: (req: RequestVoteRequest, from: string) =>
        this.handleRequestVote(req, from),
      onPreVote: (req: PreVoteRequest, from: string) =>
        Promise.resolve(this.handlePreVote(req, from)),
      onAppendEntries: (req: AppendEntriesRequest, from: string) =>
        this.handleAppendEntries(req, from),
      onInstallSnapshot: (req: InstallSnapshotRequest, from: string) =>
        this.handleInstallSnapshot(req, from),
      onClientWrite: (req: ClientWriteRequest, from: string) =>
        this.handleClientWrite(req, from),
      onClientRead: (req: ClientReadRequest, from: string) =>
        this.handleClientRead(req, from),
    };

    // Multi-raft: register under the group's ID so the router can
    // demultiplex inbound RPCs to the correct group. The legacy
    // on<Rpc>() API registers under 'default', which is correct for
    // single-Raft mode.
    if (this.groupId !== 'default') {
      this.rpcRouter.registerGroup(this.groupId, handlers);
    } else {
      this.rpcRouter.onRequestVote(handlers.onRequestVote);
      this.rpcRouter.onPreVote(handlers.onPreVote);
      this.rpcRouter.onAppendEntries(handlers.onAppendEntries);
      this.rpcRouter.onInstallSnapshot(handlers.onInstallSnapshot);
      this.rpcRouter.onClientWrite(handlers.onClientWrite);
      this.rpcRouter.onClientRead(handlers.onClientRead);
    }
    this.rpcRouter.start();
  }

  // --- RequestVote ---
  private async handleRequestVote(
    req: RequestVoteRequest,
    _from: string,
  ): Promise<RequestVoteResponse> {
    // Bail out if the node has been stopped — WAL/state store may be closed.
    if (!this._isRunning) {
      return { term: this.currentTerm, voteGranted: false };
    }

    // Step down if we see a higher term.
    if (req.term > this.currentTerm) {
      await this.becomeFollower(req.term);
    }

    if (!this._isRunning) {
      return { term: this.currentTerm, voteGranted: false };
    }

    const ctx = this.buildElectionContext();
    const response = await this.electionMgr.handleRequestVote(req, ctx);

    // Sync local votedFor cache after potential grant.
    this.votedFor = this.stateStore.get().votedFor;

    // If we granted a vote, reset the election timer (prevents us from
    // immediately starting a competing election).
    if (response.voteGranted) {
      this.electionMgr.resetTimer();
    }

    return response;
  }

  // --- PreVote ---
  private handlePreVote(
    req: PreVoteRequest,
    _from: string,
  ): PreVoteResponse {
    const ctx = this.buildElectionContext();
    return this.electionMgr.handlePreVote(req, ctx);
  }

  // --- AppendEntries ---
  private async handleAppendEntries(
    req: AppendEntriesRequest,
    _from: string,
  ): Promise<AppendEntriesResponse> {
    // Bail out if the node has been stopped — WAL/state store may be closed.
    if (!this._isRunning) {
      return { term: this.currentTerm, success: false, matchIndex: 0 };
    }

    // 1. Step down if we see a higher or equal term from a leader.
    if (req.term > this.currentTerm) {
      await this.becomeFollower(req.term, req.leaderId);
    } else if (req.term === this.currentTerm) {
      // A leader exists for this term.
      if (this.role === 'candidate') {
        // Another node won the election for this term.
        await this.becomeFollower(req.term, req.leaderId);
      } else {
        this.leaderId = req.leaderId;
      }
    }

    // 2. Reset election timer — leader is alive.
    this.electionMgr.resetTimer();

    // 3. Reject stale terms.
    if (req.term < this.currentTerm) {
      return {
        term: this.currentTerm,
        success: false,
        matchIndex: 0,
      };
    }

    // P5: track leader heartbeat metadata for bounded-staleness reads.
    // Update unconditionally on receipt of a non-stale AppendEntries —
    // even if log consistency check below rejects, the heartbeat itself
    // is fresh and reflects leader liveness.
    this.metrics?.counter('heartbeats.received').inc();
    this.lastLeaderHeartbeatAtMs = Date.now();
    this.lastKnownLeaderCommitIndex = Math.max(
      this.lastKnownLeaderCommitIndex,
      req.leaderCommit,
    );

    // 4. Delegate log consistency handling to the ReplicationManager.
    if (!this._isRunning) {
      return { term: this.currentTerm, success: false, matchIndex: 0 };
    }
    const logAdapter = {
      getTerm: (index: number) => this.log.getTerm(index),
      getLastIndex: () => this.lastLogIndex,
      truncateFrom: async (index: number) => {
        if (!this._isRunning) return;
        await this.log.truncateFrom(index);
        const last = await this.log.getLastEntry();
        this.lastLogIndex = last.index;
        this.lastLogTerm = last.term;
      },
      append: async (entries: RaftLogEntry[]) => {
        if (!this._isRunning) return;
        await this.log.append(entries);
        if (entries.length > 0) {
          const lastEntry = entries[entries.length - 1]!;
          this.lastLogIndex = Math.max(this.lastLogIndex, lastEntry.index);
          this.lastLogTerm = lastEntry.term;
        }
      },
    };

    const appendStart = Date.now();
    const { response, newCommitIndex } =
      await this.replicationMgr.handleAppendEntries(
        req,
        this.currentTerm,
        logAdapter,
        this.commitIndex,
      );
    this.metrics
      ?.histogram('append_duration_seconds', {}, 1000, 'AppendEntries handler duration in seconds')
      .observe((Date.now() - appendStart) / 1000);

    // 5. Advance commitIndex and apply.
    if (newCommitIndex > this.commitIndex) {
      this.commitIndex = newCommitIndex;
      this.emit('commit-advanced', { commitIndex: this.commitIndex });
      await this.applyCommitted();
    }

    return response;
  }

  // --- InstallSnapshot ---
  private async handleInstallSnapshot(
    req: InstallSnapshotRequest,
    _from: string,
  ): Promise<InstallSnapshotResponse> {
    if (!this._isRunning) {
      return { term: this.currentTerm };
    }

    // Reject stale terms.
    if (req.term < this.currentTerm) {
      return { term: this.currentTerm };
    }

    // Step down on higher term.
    if (req.term > this.currentTerm) {
      await this.becomeFollower(req.term, req.leaderId);
    }

    this.electionMgr.resetTimer();

    // Import snapshot into state machine.
    this.stateMachine.importSnapshot({
      lastIncludedIndex: req.lastIncludedIndex,
      lastIncludedTerm: req.lastIncludedTerm,
      state: req.state,
      clusterConfig: req.clusterConfig,
      sessions: req.sessions,
    });

    // Import client sessions.
    if (req.sessions) {
      this.sessionTable.importSessions(req.sessions);
    }

    // Persist the received snapshot so it survives restarts.
    if (this.snapshotManager) {
      await this.snapshotManager.takeSnapshot(
        req.lastIncludedIndex,
        req.lastIncludedTerm,
        req.state,
        req.clusterConfig,
        req.sessions,
      );
    }

    // Set snapshot boundary before truncation so getTerm() can answer
    // prevLogTerm queries for the snapshot's lastIncludedIndex after
    // compaction removes it from the log.
    this.log.setSnapshotBoundary(req.lastIncludedIndex, req.lastIncludedTerm);

    // Truncate log before the snapshot's last included index.
    await this.log.truncateBefore(req.lastIncludedIndex + 1);
    const last = await this.log.getLastEntry();
    this.lastLogIndex = Math.max(last.index, req.lastIncludedIndex);
    this.lastLogTerm = Math.max(last.term, req.lastIncludedTerm);
    this.firstLogIndex = await this.log.getFirstIndex();

    // Update volatile state.
    this.commitIndex = Math.max(this.commitIndex, req.lastIncludedIndex);
    this.lastApplied = Math.max(this.lastApplied, req.lastIncludedIndex);

    this.metrics?.counter('snapshots.installed').inc();
    this.emit('snapshot-installed', {
      index: req.lastIncludedIndex,
      term: req.lastIncludedTerm,
      fromLeader: req.leaderId,
    });

    return { term: this.currentTerm };
  }

  // --- Client Write (follower forwarding) ---
  private async handleClientWrite(
    req: ClientWriteRequest,
    _from: string,
  ): Promise<ClientWriteResponse> {
    if (this.role !== 'leader') {
      return {
        success: false,
        leaderId: this.leaderId ?? undefined,
        errorCode: 'raft-not-leader',
        error: 'Not the leader',
      };
    }

    try {
      const command: RaftCommand = { type: 'entity-update', update: req.update };
      await this.proposeWithDedup(req.sessionId, req.sequenceNumber, command);

      // After commit+apply, read the entity from the state machine.
      const record = this.getStateMachine().getEntity(req.update.entityId);
      return { success: true, entityRecord: record ?? undefined };
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      const errorCode = err instanceof NotLeaderError ? 'raft-not-leader' : undefined;
      return {
        success: false,
        leaderId: this.leaderId ?? undefined,
        error,
        errorCode,
      };
    }
  }

  // --- Client Read (follower forwarding) ---
  private async handleClientRead(
    req: ClientReadRequest,
    _from: string,
  ): Promise<ClientReadResponse> {
    if (this.role !== 'leader') {
      return { success: false, leaderId: this.leaderId ?? undefined };
    }

    try {
      const safeIndex = await this.readIndex();

      // Wait for lastApplied to catch up with the safe read index.
      // Bound iterations to prevent infinite loops if applyCommitted
      // makes no progress (e.g. missing log entries).
      const maxIter = safeIndex - this.lastApplied + 1;
      for (let i = 0; i < maxIter && this.lastApplied < safeIndex; i++) {
        await this.applyCommitted();
      }

      const record = this.getStateMachine().getEntity(req.entityId);
      return { success: true, record };
    } catch {
      return { success: false, leaderId: this.leaderId ?? undefined };
    }
  }

  // =========================================================================
  // Internal: Replication + commit advancement
  // =========================================================================

  /**
   * Trigger a round of replication and, if the commit index advances,
   * apply committed entries. Called after appending a new entry.
   */
  private async replicateAndAdvanceCommit(): Promise<void> {
    if (this.role !== 'leader' || !this._isRunning) return;

    const ctx = this.buildReplicationContext();
    await this.replicationMgr.replicateToAll(ctx);

    if (this.role !== 'leader') return; // may have stepped down

    const newCommitIndex = this.replicationMgr.calculateCommitIndex(ctx);
    if (newCommitIndex > this.commitIndex) {
      this.commitIndex = newCommitIndex;
      this.emit('commit-advanced', { commitIndex: this.commitIndex });
      await this.applyCommitted();
    }
  }

  /**
   * Send an empty AppendEntries (heartbeat) to a single peer.
   * Returns true if the peer acknowledged successfully.
   */
  private async sendHeartbeat(peerId: string): Promise<boolean> {
    try {
      const req: AppendEntriesRequest = {
        groupId: this.groupId,
        term: this.currentTerm,
        leaderId: this.nodeId,
        prevLogIndex: this.lastLogIndex,
        prevLogTerm: this.lastLogTerm,
        entries: [],
        leaderCommit: this.commitIndex,
      };
      this.metrics?.counter('heartbeats.sent').inc();
      const response = await this.rpcRouter.appendEntries(peerId, req);
      if (response.term > this.currentTerm) {
        await this.becomeFollower(response.term);
        return false;
      }
      return response.success;
    } catch {
      return false;
    }
  }

  // =========================================================================
  // Internal: Sub-manager event wiring
  // =========================================================================

  private wireElectionEvents(): void {
    this.electionMgr.on('election-timeout', () => {
      if (!this._isRunning) return;
      this.becomeCandidate().catch((_err: unknown) => {
        // Best-effort: election attempt — timer will retry on next timeout.
      });
    });

    this.electionMgr.on('higher-term', ({ term }: { term: number }) => {
      if (term > this.currentTerm) {
        this.becomeFollower(term).catch((_err: unknown) => {
          // Best-effort: step-down on higher term; next RPC will also trigger it.
        });
      }
    });
  }

  private wireReplicationEvents(): void {
    this.replicationMgr.on('higher-term', ({ term }) => {
      if (term > this.currentTerm) {
        this.becomeFollower(term).catch((_err: unknown) => {
          // Best-effort: step-down on higher term; next RPC will also trigger it.
        });
      }
    });

    // CheckQuorum: leader has lost contact with a majority of configured
    // peers. Step down to follower at the same term — new term advances
    // require quorum, which we no longer have. Clear leaderId so callers
    // see "no known leader" rather than the now-stale self-reference.
    this.replicationMgr.on('quorum-lost', () => {
      if (this.role === 'leader' && this._isRunning) {
        this.leaderId = null;
        this.becomeFollower(this.currentTerm).catch((_err: unknown) => {
          // Best-effort: quorum-lost step-down — next inbound RPC will
          // also trigger step-down if this attempt fails.
        });
      }
    });
  }

  // =========================================================================
  // Internal: Context builders
  // =========================================================================

  /**
   * Build the context object the ElectionManager needs to run elections
   * and handle vote requests.
   */
  private buildElectionContext(): ElectionContext {
    return {
      nodeId: this.nodeId,
      getCurrentTerm: () => this.currentTerm,
      getVotedFor: () => this.votedFor,
      getLastLogIndex: () => this.lastLogIndex,
      getLastLogTerm: () => this.lastLogTerm,
      getMembers: () => this.getVotingPeers(),
      persistVote: async (candidateId: string) => {
        this.votedFor = candidateId;
        if (this._isRunning) {
          await this.stateStore.save({
            currentTerm: this.currentTerm,
            votedFor: candidateId,
          });
        }
      },
      persistTerm: async (term: number) => {
        const prevTerm = this.currentTerm;
        this.currentTerm = term;
        this.votedFor = null;
        if (this._isRunning) {
          await this.stateStore.save({ currentTerm: term, votedFor: null });
          if (term !== prevTerm) {
            this.metrics?.counter('term.changes').inc();
            this.emit('term-changed', { prevTerm, newTerm: term });
          }
        }
      },
      sendRequestVote: (targetId, req) =>
        this.rpcRouter.requestVote(targetId, { ...req, groupId: this.groupId }),
      sendPreVote: (targetId, req) =>
        this.rpcRouter.preVote(targetId, { ...req, groupId: this.groupId }),
    };
  }

  /**
   * Build the context object the ReplicationManager needs for leader-side
   * replication operations.
   */
  private buildReplicationContext(): ReplicationContext {
    return {
      nodeId: this.nodeId,
      getCurrentTerm: () => this.currentTerm,
      getMembers: () => this._isRunning ? this.getVotingPeers() : [],
      getLogEntry: (index) => {
        if (!this._isRunning) return Promise.resolve(null);
        return this.log.getEntry(index);
      },
      getLogEntries: (start, end) => {
        if (!this._isRunning) return Promise.resolve([]);
        return this.log.getEntries(start, end);
      },
      getLogTerm: (index) => {
        if (!this._isRunning) return Promise.resolve(0);
        return this.log.getTerm(index);
      },
      getLastLogIndex: () => this.lastLogIndex,
      getFirstLogIndex: () => this.firstLogIndex,
      getCommitIndex: () => this.commitIndex,
      sendAppendEntries: (targetId, req) =>
        this.rpcRouter.appendEntries(targetId, { ...req, groupId: this.groupId }),
      sendInstallSnapshot: (targetId, req) =>
        this.rpcRouter.installSnapshot(targetId, { ...req, groupId: this.groupId }),
      getLatestSnapshot: async () => {
        if (!this.snapshotManager) return null;
        return this.snapshotManager.loadLatest();
      },
    };
  }

  // =========================================================================
  // Internal: Helpers
  // =========================================================================

  /**
   * Take a snapshot of the current state machine, session table, and cluster
   * config at the current lastApplied index. Compacts the log afterwards.
   */
  private async takeSnapshot(): Promise<void> {
    if (!this.snapshotManager) return;
    if (!this._isRunning) return;
    if (this.snapshotInProgress) return;
    this.snapshotInProgress = true;
    try {
      // Capture state at the current lastApplied — must be done
      // synchronously before yielding so the snapshot is consistent.
      const snapshotIndex = this.lastApplied;
      const state = this.stateMachine.exportSnapshot() as EntitySnapshot;
      const clusterConfig = this.stateMachine.clusterConfig;
      const sessions = this.sessionTable.exportSessions();
      const term = await this.log.getTerm(snapshotIndex);
      if (!this._isRunning) return;

      // Write the snapshot file (I/O-heavy but doesn't touch the log).
      await this.snapshotManager.takeSnapshot(
        snapshotIndex,
        term,
        state,
        clusterConfig,
        sessions,
      );
      if (!this._isRunning) return;

      // Set snapshot boundary before compaction so getTerm() can answer
      // prevLogTerm queries for the compacted-away boundary index.
      this.log.setSnapshotBoundary(snapshotIndex, term);

      this.metrics?.counter('snapshots.created').inc();
      this.emit('snapshot-created', { index: snapshotIndex, term });

      // Compact the log up to the snapshot point. RaftLog serializes
      // this with any concurrent append() calls internally.
      await this.log.truncateBefore(snapshotIndex);
      this.firstLogIndex = await this.log.getFirstIndex();
    } catch (err: unknown) {
      // If the node was stopped mid-snapshot (ENOENT from temp dir
      // cleanup, closed file handles, etc.), swallow the error
      // gracefully rather than crashing the apply loop.
      if (!this._isRunning) return;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ERR_USE_AFTER_CLOSE') return;
      throw err;
    } finally {
      this.snapshotInProgress = false;
    }
  }

  /**
   * Return voting peers — the *configured* cluster, excluding self.
   *
   * Quorum (election + commit) MUST be computed against the stable
   * configured membership, never against a transient liveness view.
   * Using `getAliveMembers()` here would let an isolated leader shrink
   * its perceived cluster size and commit without majority — a serious
   * Raft safety violation.
   */
  private getVotingPeers(): string[] {
    return this.stateMachine.clusterConfig.members.filter(
      (id) => id !== this.nodeId,
    );
  }

  /**
   * Reject all pending proposals with the given error.
   */
  private rejectAllPending(error: Error): void {
    this.pendingProposals.forEach((proposal, _index) => {
      clearTimeout(proposal.timer);
      proposal.reject(error);
    });
    this.pendingProposals.clear();
  }

  /**
   * Emit a 'role-change' event with the current role and term.
   */
  private emitRoleChange(): void {
    // Update role gauges: set 1 for current role, 0 for others.
    if (this.metrics) {
      this.metrics.gauge('is_leader', {}, 'Whether this node is the Raft leader (1=leader)').set(this.role === 'leader' ? 1 : 0);
      this.metrics.gauge('is_follower', {}, 'Whether this node is a Raft follower (1=follower)').set(this.role === 'follower' ? 1 : 0);
      this.metrics.gauge('is_candidate', {}, 'Whether this node is a Raft candidate (1=candidate)').set(this.role === 'candidate' ? 1 : 0);
    }
    this.emit('role-change', { role: this.role, term: this.currentTerm });
  }
}
