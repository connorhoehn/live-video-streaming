export interface ReadIndexContext {
  isLeader(): boolean;
  getCommitIndex(): number;
  getLastApplied(): number;
  getMembers(): string[]; // Voting members excluding self
  sendHeartbeat(peerId: string): Promise<boolean>; // Returns true if peer acknowledged
}

export class ReadIndexProtocol {
  private lastHeartbeatAckTime = 0;

  constructor(
    private readonly config: {
      leaseReadEnabled: boolean;
      maxClockDriftMs: number;
      electionTimeoutMinMs: number;
    },
  ) {}

  /**
   * Confirm leadership and return the commit index that reads should wait for.
   *
   * 1. If not leader, throw immediately.
   * 2. If lease is valid (leaseReadEnabled && within lease window), return commitIndex.
   * 3. Otherwise send heartbeat to all members and wait for majority ack.
   * 4. If majority ack, return commitIndex.
   * 5. If not, throw 'leadership uncertain'.
   */
  async readIndex(ctx: ReadIndexContext): Promise<number> {
    if (!ctx.isLeader()) {
      throw new Error('not leader');
    }

    // Fast path: lease-based read
    if (this.canUseLease()) {
      return ctx.getCommitIndex();
    }

    // Slow path: heartbeat confirmation
    const members = ctx.getMembers();
    // Total nodes = members.length + 1 (self).
    // Majority = floor((members.length + 1) / 2) + 1.
    // Self always acks, so we need floor(members.length / 2) acks from peers.
    const neededFromPeers = Math.floor(members.length / 2);

    if (neededFromPeers === 0) {
      // Single node cluster — always leader
      this.onHeartbeatAck();
      return ctx.getCommitIndex();
    }

    const results = await Promise.allSettled(
      members.map(peerId => ctx.sendHeartbeat(peerId)),
    );

    const acks = results.filter(
      r => r.status === 'fulfilled' && r.value === true,
    ).length;

    if (acks >= neededFromPeers) {
      this.onHeartbeatAck();
      return ctx.getCommitIndex();
    }

    throw new Error('leadership uncertain — failed to confirm with majority');
  }

  /** Check if lease-based read is valid. */
  canUseLease(): boolean {
    if (!this.config.leaseReadEnabled) return false;
    const elapsed = Date.now() - this.lastHeartbeatAckTime;
    const leaseWindow =
      this.config.electionTimeoutMinMs / 2 - this.config.maxClockDriftMs;
    return elapsed < leaseWindow && leaseWindow > 0;
  }

  /** Update the lease timestamp. Called after successful heartbeat round. */
  onHeartbeatAck(): void {
    this.lastHeartbeatAckTime = Date.now();
  }

  /** Reset lease (called on leadership loss). */
  resetLease(): void {
    this.lastHeartbeatAckTime = 0;
  }
}
