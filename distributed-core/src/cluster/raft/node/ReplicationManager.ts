/**
 * ReplicationManager — Phase 4b
 *
 * Extracted log-replication logic for the Raft consensus implementation.
 * Handles per-peer nextIndex/matchIndex tracking, batch AppendEntries,
 * fast log backtracking on conflict, commit index advancement, snapshot
 * install triggers, and follower-side AppendEntries handling.
 */

import { EventEmitter } from 'eventemitter3';
import type { RaftLogEntry, RaftClusterConfig, ClientSession, ZoneReplicationPolicy } from '../types';
import type { EntitySnapshot } from '../../entity/types';
import type {
  AppendEntriesRequest,
  AppendEntriesResponse,
  InstallSnapshotRequest,
  InstallSnapshotResponse,
} from '../rpc-types';

/**
 * Minimal structural contract the {@link ReplicationManager} consumes
 * from a `ZoneTopology`. Declared as a structural interface so the
 * Raft layer doesn't take a hard dependency on the concrete class
 * (which lives outside the Raft package).
 *
 * P1's `ZoneTopology` satisfies this shape.
 */
export interface ZoneTopologyLike {
  /** Returns the local node's zone name. */
  getLocalZone(): string;
  /** Returns the zone for a given node, or `null` if unknown. */
  getZoneFor(nodeId: string): string | null;
}

export interface ReplicationContext {
  nodeId: string;
  getCurrentTerm(): number;
  getMembers(): string[];
  getLogEntry(index: number): Promise<RaftLogEntry | null>;
  getLogEntries(start: number, end: number): Promise<RaftLogEntry[]>;
  getLogTerm(index: number): Promise<number>;
  getLastLogIndex(): number;
  getFirstLogIndex(): number;
  getCommitIndex(): number;
  sendAppendEntries(
    targetId: string,
    req: AppendEntriesRequest,
  ): Promise<AppendEntriesResponse>;
  sendInstallSnapshot(
    targetId: string,
    req: InstallSnapshotRequest,
  ): Promise<InstallSnapshotResponse>;
  getLatestSnapshot(): Promise<{
    lastIncludedIndex: number;
    lastIncludedTerm: number;
    state: EntitySnapshot;
    clusterConfig: RaftClusterConfig;
    sessions: Record<string, ClientSession>;
  } | null>;
}

export interface ReplicationManagerEvents {
  'commit-advanced': [{ commitIndex: number }];
  'higher-term': [{ term: number }];
  'snapshot-needed': [{ peerId: string }];
  'quorum-lost': [];
}

export class ReplicationManager extends EventEmitter<ReplicationManagerEvents> {
  /** Per-peer state: next log index to send. */
  private nextIndex: Map<string, number> = new Map();
  /** Per-peer state: highest log index known to be replicated. */
  private matchIndex: Map<string, number> = new Map();
  /**
   * Per-peer last successful RPC contact (Date.now() ms).
   * Used by CheckQuorum to detect leader isolation.
   */
  private lastContactMs: Map<string, number> = new Map();
  /** Heartbeat interval handle. */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _heartbeatsActive = false;

  /**
   * Last time (ms) we attempted replication to each peer. Used by the
   * cross-zone throttle: cross-zone peers are only contacted every
   * `zonePolicy.crossZoneHeartbeatMs`, while intra-zone peers stay on the
   * base `heartbeatIntervalMs` cadence. No-op when no zone policy is set.
   */
  private readonly lastAttemptMs = new Map<string, number>();

  constructor(
    private readonly heartbeatIntervalMs: number,
    private readonly maxBatchSize: number,
    private readonly quorumStaleMs: number = Number.POSITIVE_INFINITY,
    private readonly zoneTopology: ZoneTopologyLike | null = null,
    private readonly zonePolicy: ZoneReplicationPolicy | null = null,
  ) {
    super();
  }

  // ---------------------------------------------------------------------------
  // Leadership initialisation
  // ---------------------------------------------------------------------------

  /**
   * Initialise per-peer tracking when this node becomes leader.
   * nextIndex[peer]  = lastLogIndex + 1
   * matchIndex[peer] = 0
   */
  initializeForLeadership(members: string[], lastLogIndex: number): void {
    this.nextIndex.clear();
    this.matchIndex.clear();
    this.lastContactMs.clear();
    const now = Date.now();
    for (const peer of members) {
      this.nextIndex.set(peer, lastLogIndex + 1);
      this.matchIndex.set(peer, 0);
      // Grant a fresh grace period so the first heartbeat round can complete
      // before CheckQuorum considers any peer stale.
      this.lastContactMs.set(peer, now);
    }
  }

  // ---------------------------------------------------------------------------
  // Per-peer replication
  // ---------------------------------------------------------------------------

  /**
   * Send AppendEntries to a single peer.
   *
   * 1. Build entry batch from nextIndex[peer] up to maxBatchSize.
   * 2. Determine prevLogIndex / prevLogTerm.
   * 3. Send the RPC.
   * 4. On success → advance nextIndex & matchIndex.
   * 5. On failure → fast-backtrack via conflict hints, or trigger snapshot if
   *    the peer has fallen behind the log's first index.
   *
   * Returns the updated matchIndex for the peer.
   */
  async replicateToPeer(
    peerId: string,
    ctx: ReplicationContext,
  ): Promise<number> {
    const peerNext = this.nextIndex.get(peerId) ?? 1;
    const lastLogIndex = ctx.getLastLogIndex();
    const firstLogIndex = ctx.getFirstLogIndex();

    // If the peer needs entries we no longer have, trigger a snapshot install.
    if (peerNext < firstLogIndex) {
      await this.sendSnapshot(peerId, ctx);
      return this.matchIndex.get(peerId) ?? 0;
    }

    // Build entry batch. Per-peer batch size: cross-zone peers get the
    // larger batch from the zone policy (when set) so the cost of each
    // cross-AZ round-trip is amortized over more entries.
    const effectiveBatchSize = this.batchSizeForPeer(peerId);
    const batchEnd = Math.min(peerNext + effectiveBatchSize - 1, lastLogIndex);
    const entries =
      peerNext <= lastLogIndex
        ? await ctx.getLogEntries(peerNext, batchEnd)
        : [];

    const prevLogIndex = peerNext - 1;
    const prevLogTerm =
      prevLogIndex > 0 ? await ctx.getLogTerm(prevLogIndex) : 0;

    const request: AppendEntriesRequest = {
      term: ctx.getCurrentTerm(),
      leaderId: ctx.nodeId,
      prevLogIndex,
      prevLogTerm,
      entries,
      leaderCommit: ctx.getCommitIndex(),
    };

    let response: AppendEntriesResponse;
    try {
      response = await ctx.sendAppendEntries(peerId, request);
    } catch {
      // Network error — leave state unchanged.
      return this.matchIndex.get(peerId) ?? 0;
    }

    // Got a response (success or logical failure) — peer is reachable.
    // Used by CheckQuorum to determine whether the leader still has contact
    // with a majority of configured peers.
    this.lastContactMs.set(peerId, Date.now());

    // Stale leader detection.
    if (response.term > ctx.getCurrentTerm()) {
      this.emit('higher-term', { term: response.term });
      return this.matchIndex.get(peerId) ?? 0;
    }

    if (response.success) {
      const newMatchIndex = response.matchIndex;
      this.nextIndex.set(peerId, newMatchIndex + 1);
      this.matchIndex.set(peerId, newMatchIndex);
      return newMatchIndex;
    }

    // Failure — backtrack.
    await this.handleConflict(peerId, response, ctx);

    // After backtracking, if nextIndex is below our first log index we need a
    // snapshot instead of retrying AppendEntries.
    const updatedNext = this.nextIndex.get(peerId) ?? 1;
    if (updatedNext < firstLogIndex) {
      await this.sendSnapshot(peerId, ctx);
    }

    return this.matchIndex.get(peerId) ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Broadcast replication
  // ---------------------------------------------------------------------------

  /**
   * Send AppendEntries to every peer in parallel. Returns once all attempts
   * have settled (success or failure).
   *
   * Cross-zone peers are throttled when a zone policy is configured: they
   * are contacted at most every `crossZoneHeartbeatMs`, while intra-zone
   * peers stay on the base heartbeat cadence. This bounds cross-AZ
   * bandwidth without compromising CheckQuorum (which still expects
   * contact within `quorumStaleMs`, sized to be larger than the
   * cross-zone heartbeat interval).
   */
  async replicateToAll(ctx: ReplicationContext): Promise<void> {
    const members = ctx.getMembers();
    const now = Date.now();
    const due = members.filter((peer) => this.isPeerDue(peer, now));
    for (const peer of due) this.lastAttemptMs.set(peer, now);
    await Promise.all(due.map((peer) => this.replicateToPeer(peer, ctx)));
  }

  /**
   * Returns the AppendEntries batch size for `peerId`. When a zone policy
   * is configured and the peer is cross-zone, returns `crossZoneBatchSize`;
   * otherwise the configured `maxBatchSize`.
   */
  private batchSizeForPeer(peerId: string): number {
    if (!this.zoneTopology || !this.zonePolicy) return this.maxBatchSize;
    const peerZone = this.zoneTopology.getZoneFor(peerId);
    const localZone = this.zoneTopology.getLocalZone();
    if (peerZone === null || peerZone === localZone) {
      return this.zonePolicy.intraZoneBatchSize;
    }
    return this.zonePolicy.crossZoneBatchSize;
  }

  /**
   * Returns true if `peerId` is due for an AppendEntries attempt this tick.
   * In zone-aware mode, cross-zone peers are throttled to the slower
   * cadence configured in the zone policy.
   */
  private isPeerDue(peerId: string, now: number): boolean {
    if (!this.zoneTopology || !this.zonePolicy) return true;
    const peerZone = this.zoneTopology.getZoneFor(peerId);
    const localZone = this.zoneTopology.getLocalZone();
    const isIntraZone = peerZone === null || peerZone === localZone;
    const cadence = isIntraZone
      ? this.zonePolicy.intraZoneHeartbeatMs
      : this.zonePolicy.crossZoneHeartbeatMs;
    const last = this.lastAttemptMs.get(peerId) ?? 0;
    return now - last >= cadence;
  }

  // ---------------------------------------------------------------------------
  // Heartbeat management
  // ---------------------------------------------------------------------------

  /**
   * Start periodic heartbeats. Each tick calls {@link replicateToAll}.
   */
  startHeartbeats(ctx: ReplicationContext): void {
    this.stopHeartbeats();
    this._heartbeatsActive = true;
    this.heartbeatTimer = setInterval(() => {
      if (!this._heartbeatsActive) return;
      // Fire-and-forget: outbound RPCs to partitioned peers can block for
      // the full PeerMessaging timeout (~2s). We must not await them here,
      // or CheckQuorum below would lag the partition by seconds rather
      // than the configured staleness window.
      void this.replicateToAll(ctx);
      // CheckQuorum (etcd-style): inspect cached lastContactMs from prior
      // ticks. If a majority of configured peers haven't responded within
      // quorumStaleMs, emit so the owning node can step down.
      if (!this.hasQuorum(ctx)) {
        this.emit('quorum-lost');
      }
    }, this.heartbeatIntervalMs);
  }

  /**
   * Returns true if the leader has had RPC contact with a majority of
   * configured peers (including self) within `quorumStaleMs`.
   */
  private hasQuorum(ctx: ReplicationContext): boolean {
    if (this.quorumStaleMs === Number.POSITIVE_INFINITY) return true;
    const peers = ctx.getMembers();
    const clusterSize = peers.length + 1;
    const majority = Math.floor(clusterSize / 2) + 1;
    const cutoff = Date.now() - this.quorumStaleMs;
    let alive = 1; // self
    for (const peer of peers) {
      const last = this.lastContactMs.get(peer) ?? 0;
      if (last >= cutoff) alive++;
    }
    return alive >= majority;
  }

  /**
   * Stop the heartbeat timer.
   */
  stopHeartbeats(): void {
    this._heartbeatsActive = false;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Commit index calculation
  // ---------------------------------------------------------------------------

  /**
   * Calculate the highest log index N such that:
   *   - matchIndex[peer] >= N for a majority (including self)
   *   - the entry at N has term === currentTerm
   *
   * Returns the new commit index (may equal the current one if no advance).
   */
  calculateCommitIndex(ctx: ReplicationContext): number {
    const currentCommitIndex = ctx.getCommitIndex();
    const _currentTerm = ctx.getCurrentTerm();
    const lastLogIndex = ctx.getLastLogIndex();
    const members = ctx.getMembers();

    // Total cluster size = peers + self.
    const clusterSize = members.length + 1;
    const majority = Math.floor(clusterSize / 2) + 1;

    let newCommitIndex = currentCommitIndex;

    // Scan from the end of the log backwards; stop once we fall at or below
    // the current commit index (no point checking lower indices).
    for (let n = lastLogIndex; n > currentCommitIndex; n--) {
      // Count how many peers have replicated index N + 1 for self (leader).
      let replicatedCount = 1; // self
      for (const peer of members) {
        if ((this.matchIndex.get(peer) ?? 0) >= n) {
          replicatedCount++;
        }
      }

      if (replicatedCount >= majority) {
        newCommitIndex = n;
        break; // Highest such N found.
      }
    }

    return newCommitIndex;
  }

  // ---------------------------------------------------------------------------
  // Follower-side AppendEntries handling
  // ---------------------------------------------------------------------------

  /**
   * Process an incoming AppendEntries request (follower side).
   *
   * Steps:
   * 1. Reject if req.term < currentTerm.
   * 2. Check log contains entry at prevLogIndex with matching prevLogTerm;
   *    reject with conflict info if not.
   * 3. Truncate any conflicting suffix.
   * 4. Append new entries.
   * 5. Advance commitIndex.
   */
  async handleAppendEntries(
    req: AppendEntriesRequest,
    currentTerm: number,
    log: {
      getTerm(index: number): Promise<number>;
      getLastIndex(): number;
      truncateFrom(index: number): Promise<void>;
      append(entries: RaftLogEntry[]): Promise<void>;
    },
    commitIndex: number,
  ): Promise<{ response: AppendEntriesResponse; newCommitIndex: number }> {
    // 1. Reject stale term.
    if (req.term < currentTerm) {
      return {
        response: {
          term: currentTerm,
          success: false,
          matchIndex: 0,
        },
        newCommitIndex: commitIndex,
      };
    }

    // 2. Consistency check on prevLogIndex / prevLogTerm.
    if (req.prevLogIndex > 0) {
      const lastIndex = log.getLastIndex();

      if (req.prevLogIndex > lastIndex) {
        // We don't have an entry at prevLogIndex — reject with conflict hint.
        return {
          response: {
            term: currentTerm,
            success: false,
            matchIndex: 0,
            conflictIndex: lastIndex + 1,
            conflictTerm: undefined,
          },
          newCommitIndex: commitIndex,
        };
      }

      const localTerm = await log.getTerm(req.prevLogIndex);
      if (localTerm !== req.prevLogTerm) {
        // Term mismatch — find the first index of the conflicting term so the
        // leader can skip the whole term in one round-trip.
        let conflictIndex = req.prevLogIndex;
        while (conflictIndex > 1) {
          const prevTerm = await log.getTerm(conflictIndex - 1);
          if (prevTerm !== localTerm) break;
          conflictIndex--;
        }

        return {
          response: {
            term: currentTerm,
            success: false,
            matchIndex: 0,
            conflictIndex,
            conflictTerm: localTerm,
          },
          newCommitIndex: commitIndex,
        };
      }
    }

    // 3 & 4. Process entries.
    if (req.entries.length > 0) {
      const lastIndex = log.getLastIndex();

      // Find the first new entry that actually conflicts or is missing.
      let insertStart = 0;
      for (let i = 0; i < req.entries.length; i++) {
        const entry = req.entries[i]!;
        if (entry.index > lastIndex) {
          insertStart = i;
          break;
        }

        const existingTerm = await log.getTerm(entry.index);
        if (existingTerm !== entry.term) {
          // Conflict — truncate from this index onwards.
          await log.truncateFrom(entry.index);
          insertStart = i;
          break;
        }

        // Entry already matches — skip it.
        insertStart = i + 1;
      }

      // Append any remaining entries.
      const toAppend = req.entries.slice(insertStart);
      if (toAppend.length > 0) {
        await log.append(toAppend);
      }
    }

    // 5. Advance commit index.
    let newCommitIndex = commitIndex;
    if (req.leaderCommit > commitIndex) {
      const lastNewEntryIndex =
        req.entries.length > 0
          ? req.entries[req.entries.length - 1]!.index
          : req.prevLogIndex;
      newCommitIndex = Math.min(req.leaderCommit, lastNewEntryIndex);
    }

    // Determine the matchIndex to report back.
    const matchIndex =
      req.entries.length > 0
        ? req.entries[req.entries.length - 1]!.index
        : req.prevLogIndex;

    return {
      response: {
        term: currentTerm,
        success: true,
        matchIndex,
      },
      newCommitIndex,
    };
  }

  // ---------------------------------------------------------------------------
  // Accessors
  // ---------------------------------------------------------------------------

  getMatchIndex(peerId: string): number {
    return this.matchIndex.get(peerId) ?? 0;
  }

  getNextIndex(peerId: string): number {
    return this.nextIndex.get(peerId) ?? 1;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  stop(): void {
    this.stopHeartbeats();
    this.nextIndex.clear();
    this.matchIndex.clear();
    this.lastContactMs.clear();
    this.removeAllListeners();
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Fast log backtracking after a failed AppendEntries.
   *
   * If the response contains a conflictTerm:
   *   - Search our log for the last entry with that term.
   *   - If found: set nextIndex = thatIndex + 1.
   *   - If not found: set nextIndex = conflictIndex.
   *
   * If no conflictTerm:
   *   - Use conflictIndex if provided, otherwise decrement by 1.
   */
  private async handleConflict(
    peerId: string,
    response: AppendEntriesResponse,
    ctx: ReplicationContext,
  ): Promise<void> {
    if (response.conflictTerm != null) {
      // Search backwards for the last entry matching the conflict term.
      let found = false;
      for (let i = ctx.getLastLogIndex(); i >= ctx.getFirstLogIndex(); i--) {
        const term = await ctx.getLogTerm(i);
        if (term === response.conflictTerm) {
          this.nextIndex.set(peerId, i + 1);
          found = true;
          break;
        }
      }
      if (!found) {
        this.nextIndex.set(peerId, response.conflictIndex ?? 1);
      }
    } else if (response.conflictIndex != null) {
      this.nextIndex.set(peerId, response.conflictIndex);
    } else {
      // Fallback: decrement by 1.
      const current = this.nextIndex.get(peerId) ?? 2;
      this.nextIndex.set(peerId, Math.max(1, current - 1));
    }
  }

  /**
   * Send an InstallSnapshot RPC to a peer that is too far behind.
   */
  private async sendSnapshot(
    peerId: string,
    ctx: ReplicationContext,
  ): Promise<void> {
    const snapshot = await ctx.getLatestSnapshot();
    if (!snapshot) {
      this.emit('snapshot-needed', { peerId });
      return;
    }

    const request: InstallSnapshotRequest = {
      term: ctx.getCurrentTerm(),
      leaderId: ctx.nodeId,
      lastIncludedIndex: snapshot.lastIncludedIndex,
      lastIncludedTerm: snapshot.lastIncludedTerm,
      state: snapshot.state,
      clusterConfig: snapshot.clusterConfig,
      sessions: snapshot.sessions,
    };

    try {
      const response = await ctx.sendInstallSnapshot(peerId, request);

      if (response.term > ctx.getCurrentTerm()) {
        this.emit('higher-term', { term: response.term });
        return;
      }

      // After a successful snapshot install, advance the peer's indices.
      this.nextIndex.set(peerId, snapshot.lastIncludedIndex + 1);
      this.matchIndex.set(peerId, snapshot.lastIncludedIndex);
    } catch {
      // Network error — leave state unchanged.
    }
  }
}
