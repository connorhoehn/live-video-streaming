import { EventEmitter } from 'eventemitter3';
import type { RaftTimerConfig } from '../types';
import type {
  RequestVoteRequest,
  RequestVoteResponse,
  PreVoteRequest,
  PreVoteResponse,
} from '../rpc-types';

/**
 * Context interface that the owning RaftNode provides to the ElectionManager.
 * This decouples the election logic from the node's persistent state and
 * networking, making it independently testable.
 */
export interface ElectionContext {
  nodeId: string;
  getCurrentTerm(): number;
  getVotedFor(): string | null;
  getLastLogIndex(): number;
  getLastLogTerm(): number;
  /** Current voting members, excluding self. */
  getMembers(): string[];
  persistVote(candidateId: string): Promise<void>;
  persistTerm(term: number): Promise<void>;
  sendRequestVote(targetId: string, req: RequestVoteRequest): Promise<RequestVoteResponse>;
  sendPreVote(targetId: string, req: PreVoteRequest): Promise<PreVoteResponse>;
}

/**
 * ElectionManager handles Raft leader election logic:
 * - Randomised election timeout (prevents split votes)
 * - Optional pre-vote campaign (prevents disruptive elections from partitioned nodes)
 * - Full RequestVote campaign with majority quorum
 * - Election restriction enforcement (Section 5.4.1 of Raft paper)
 * - Vote granting logic for incoming RequestVote / PreVote RPCs
 *
 * Events emitted:
 * - 'election-timeout' : the election timer fired; RaftNode should start an election
 * - 'higher-term'      : { term: number } discovered during a campaign
 */
export class ElectionManager extends EventEmitter {
  private electionTimer: ReturnType<typeof setTimeout> | null = null;
  private isRunning = false;

  constructor(
    private readonly config: RaftTimerConfig,
    private readonly preVoteEnabled: boolean,
  ) {
    super();
  }

  // ---------------------------------------------------------------------------
  // Timer management
  // ---------------------------------------------------------------------------

  /** Start the election timer. On timeout, emits 'election-timeout'. */
  startTimer(): void {
    this.stopTimer();
    this.isRunning = true;
    this.scheduleTimeout();
  }

  /** Reset the election timer (called on AppendEntries receipt, vote grant). */
  resetTimer(): void {
    if (!this.isRunning) return;
    this.clearTimer();
    this.scheduleTimeout();
  }

  /** Stop the timer. */
  stopTimer(): void {
    this.isRunning = false;
    this.clearTimer();
  }

  // ---------------------------------------------------------------------------
  // Election campaign
  // ---------------------------------------------------------------------------

  /**
   * Run a full election campaign. Returns `true` if this node was elected
   * (received votes from a majority of the cluster).
   *
   * Steps:
   * 1. If preVoteEnabled: run pre-vote campaign. If it fails, return false.
   * 2. Increment term, vote for self, persist both.
   * 3. Send RequestVote to all members in parallel.
   * 4. Count votes (including self). If majority -> return true.
   * 5. If any response carries a higher term -> emit 'higher-term', return false.
   */
  async runElection(ctx: ElectionContext): Promise<boolean> {
    // Step 1: optional pre-vote
    if (this.preVoteEnabled) {
      const preVoteOk = await this.runPreVote(ctx);
      if (!preVoteOk) return false;
    }

    // Step 2: increment term, vote for self
    const newTerm = ctx.getCurrentTerm() + 1;
    await ctx.persistTerm(newTerm);
    await ctx.persistVote(ctx.nodeId);

    const members = ctx.getMembers();
    const clusterSize = members.length + 1; // +1 for self
    const majority = Math.floor(clusterSize / 2) + 1;
    let votesGranted = 1; // self-vote

    // Step 3: send RequestVote RPCs in parallel
    const request: RequestVoteRequest = {
      term: newTerm,
      candidateId: ctx.nodeId,
      lastLogIndex: ctx.getLastLogIndex(),
      lastLogTerm: ctx.getLastLogTerm(),
    };

    const responses = await Promise.allSettled(
      members.map((targetId) => ctx.sendRequestVote(targetId, request)),
    );

    // Step 4 & 5: tally votes
    for (const result of responses) {
      if (result.status !== 'fulfilled') continue;
      const response = result.value;

      if (response.term > newTerm) {
        this.emit('higher-term', { term: response.term });
        return false;
      }

      if (response.voteGranted) {
        votesGranted++;
      }
    }

    return votesGranted >= majority;
  }

  // ---------------------------------------------------------------------------
  // Pre-vote campaign
  // ---------------------------------------------------------------------------

  /**
   * Run a pre-vote campaign. Does NOT increment the term or change votedFor.
   * Sends PreVoteRequest with `term + 1` (the term that would be used if the
   * real election proceeds). Returns true if a majority would grant the vote.
   */
  async runPreVote(ctx: ElectionContext): Promise<boolean> {
    const members = ctx.getMembers();
    const clusterSize = members.length + 1;
    const majority = Math.floor(clusterSize / 2) + 1;
    let wouldGrant = 1; // self always grants

    const request: PreVoteRequest = {
      term: ctx.getCurrentTerm() + 1,
      candidateId: ctx.nodeId,
      lastLogIndex: ctx.getLastLogIndex(),
      lastLogTerm: ctx.getLastLogTerm(),
    };

    const responses = await Promise.allSettled(
      members.map((targetId) => ctx.sendPreVote(targetId, request)),
    );

    for (const result of responses) {
      if (result.status !== 'fulfilled') continue;
      const response = result.value;

      if (response.term > request.term) {
        this.emit('higher-term', { term: response.term });
        return false;
      }

      if (response.voteGranted) {
        wouldGrant++;
      }
    }

    return wouldGrant >= majority;
  }

  // ---------------------------------------------------------------------------
  // Incoming RPC handlers
  // ---------------------------------------------------------------------------

  /**
   * Handle an incoming RequestVote RPC. Implements the election restriction
   * (Section 5.4.1).
   *
   * Vote is granted if ALL of the following hold:
   * - req.term >= currentTerm
   * - votedFor is null or equals candidateId (haven't voted for someone else)
   * - Candidate's log is at least as up-to-date as ours:
   *     (req.lastLogTerm > myLastLogTerm) OR
   *     (req.lastLogTerm === myLastLogTerm AND req.lastLogIndex >= myLastLogIndex)
   */
  async handleRequestVote(
    req: RequestVoteRequest,
    ctx: ElectionContext,
  ): Promise<RequestVoteResponse> {
    const currentTerm = ctx.getCurrentTerm();

    // Reject stale terms outright
    if (req.term < currentTerm) {
      return { term: currentTerm, voteGranted: false };
    }

    // If the request carries a newer term, step up to it first
    if (req.term > currentTerm) {
      await ctx.persistTerm(req.term);
    }

    const termAfterUpdate = req.term > currentTerm ? req.term : currentTerm;
    const votedFor = ctx.getVotedFor();

    // Check votedFor constraint: only grant if we haven't voted, or already
    // voted for this candidate in the current term.
    if (votedFor !== null && votedFor !== req.candidateId) {
      return { term: termAfterUpdate, voteGranted: false };
    }

    // Election restriction: candidate's log must be at least as up-to-date
    if (!this.isLogUpToDate(req, ctx)) {
      return { term: termAfterUpdate, voteGranted: false };
    }

    // Grant vote and persist
    await ctx.persistVote(req.candidateId);
    return { term: termAfterUpdate, voteGranted: true };
  }

  /**
   * Handle an incoming PreVote RPC. Same restriction logic as RequestVote but
   * does NOT update votedFor or currentTerm (pre-vote is speculative).
   */
  handlePreVote(req: PreVoteRequest, ctx: ElectionContext): PreVoteResponse {
    const currentTerm = ctx.getCurrentTerm();

    // Pre-vote uses the *proposed* term (candidate's currentTerm + 1).
    // Grant only if the proposed term is at least as high as ours and the
    // candidate's log is at least as up-to-date.
    if (req.term < currentTerm) {
      return { term: currentTerm, voteGranted: false };
    }

    if (!this.isLogUpToDate(req, ctx)) {
      return { term: currentTerm, voteGranted: false };
    }

    return { term: currentTerm, voteGranted: true };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /** Stop the election manager, clearing the timer and all listeners. */
  stop(): void {
    this.stopTimer();
    this.removeAllListeners();
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Check whether the candidate's log is at least as up-to-date as ours.
   * Raft Section 5.4.1: compare last log terms first, then indices.
   */
  private isLogUpToDate(
    req: { lastLogTerm: number; lastLogIndex: number },
    ctx: ElectionContext,
  ): boolean {
    const myLastLogTerm = ctx.getLastLogTerm();
    const myLastLogIndex = ctx.getLastLogIndex();

    if (req.lastLogTerm !== myLastLogTerm) {
      return req.lastLogTerm > myLastLogTerm;
    }
    return req.lastLogIndex >= myLastLogIndex;
  }

  /** Generate a randomised election timeout within the configured range. */
  private randomElectionTimeout(): number {
    const { electionTimeoutMinMs, electionTimeoutMaxMs } = this.config;
    return electionTimeoutMinMs + Math.random() * (electionTimeoutMaxMs - electionTimeoutMinMs);
  }

  private scheduleTimeout(): void {
    const timeout = this.randomElectionTimeout();
    this.electionTimer = setTimeout(() => {
      if (this.isRunning) {
        this.emit('election-timeout');
      }
    }, timeout);
    // Prevent the timer from keeping the process alive
    if (this.electionTimer && typeof this.electionTimer === 'object' && 'unref' in this.electionTimer) {
      (this.electionTimer as NodeJS.Timeout).unref();
    }
  }

  private clearTimer(): void {
    if (this.electionTimer !== null) {
      clearTimeout(this.electionTimer);
      this.electionTimer = null;
    }
  }
}
