import type { RaftClusterConfig, RaftCommand } from '../types';

export interface MembershipContext {
  propose(command: RaftCommand): Promise<{ index: number; result: unknown }>;
  getClusterConfig(): RaftClusterConfig;
  isLeader(): boolean;
}

export class RaftMembershipManager {
  private configChangeInProgress = false;

  /**
   * Propose adding a server to the Raft group.
   *
   * Uses two-phase joint consensus:
   * 1. Propose C_old,new (joint config with both old and new member sets)
   * 2. Wait for commit
   * 3. Propose C_new (final config with the new member)
   * 4. Wait for commit
   */
  async addServer(nodeId: string, ctx: MembershipContext): Promise<void> {
    if (!ctx.isLeader()) throw new Error('not leader');

    const current = ctx.getClusterConfig();
    if (current.members.includes(nodeId)) {
      throw new Error(`Node ${nodeId} is already a member`);
    }
    if (this.configChangeInProgress) {
      throw new Error('A membership change is already in progress');
    }

    this.configChangeInProgress = true;
    try {
      // Phase 1: Joint consensus C_old,new
      const jointConfig: RaftClusterConfig = {
        members: current.members,
        jointMembers: [...current.members, nodeId],
      };
      await ctx.propose({ type: 'config-change', config: jointConfig });

      // Phase 2: Final config C_new
      const finalConfig: RaftClusterConfig = {
        members: [...current.members, nodeId],
      };
      await ctx.propose({ type: 'config-change', config: finalConfig });
    } finally {
      this.configChangeInProgress = false;
    }
  }

  /**
   * Propose removing a server from the Raft group.
   *
   * Same two-phase joint consensus flow, but removing the nodeId.
   */
  async removeServer(nodeId: string, ctx: MembershipContext): Promise<void> {
    if (!ctx.isLeader()) throw new Error('not leader');

    const current = ctx.getClusterConfig();
    if (!current.members.includes(nodeId)) {
      throw new Error(`Node ${nodeId} is not a member`);
    }
    if (this.configChangeInProgress) {
      throw new Error('A membership change is already in progress');
    }

    this.configChangeInProgress = true;
    try {
      const newMembers = current.members.filter(m => m !== nodeId);

      // Phase 1: Joint consensus
      const jointConfig: RaftClusterConfig = {
        members: current.members,
        jointMembers: newMembers,
      };
      await ctx.propose({ type: 'config-change', config: jointConfig });

      // Phase 2: Final config
      const finalConfig: RaftClusterConfig = {
        members: newMembers,
      };
      await ctx.propose({ type: 'config-change', config: finalConfig });
    } finally {
      this.configChangeInProgress = false;
    }
  }

  /** Get current cluster config. */
  getClusterConfig(ctx: MembershipContext): RaftClusterConfig {
    return ctx.getClusterConfig();
  }

  /**
   * Get voting members (union of members and jointMembers during transition).
   */
  getVotingMembers(ctx: MembershipContext): string[] {
    const config = ctx.getClusterConfig();
    if (config.jointMembers) {
      // During joint consensus: union of old and new
      const all = new Set([...config.members, ...config.jointMembers]);
      return Array.from(all);
    }
    return config.members;
  }

  isConfigChangeInProgress(): boolean {
    return this.configChangeInProgress;
  }

  /**
   * Check if an entry index is committed by both quorums during joint consensus.
   *
   * This is called by ReplicationManager to determine if an entry is committed.
   * Safety: only commit entries from the current term.
   */
  static isCommittedByJointQuorum(
    config: RaftClusterConfig,
    matchIndex: Map<string, number>,
    selfNodeId: string,
    index: number,
    entryTerm: number,
    currentTerm: number,
  ): boolean {
    // Safety: only commit entries from current term
    if (entryTerm !== currentTerm) return false;

    if (!config.jointMembers) {
      // Normal mode: majority of members
      return RaftMembershipManager.hasMajority(
        config.members,
        matchIndex,
        selfNodeId,
        index,
      );
    }

    // Joint consensus: majority of BOTH old and new configs
    return (
      RaftMembershipManager.hasMajority(
        config.members,
        matchIndex,
        selfNodeId,
        index,
      ) &&
      RaftMembershipManager.hasMajority(
        config.jointMembers,
        matchIndex,
        selfNodeId,
        index,
      )
    );
  }

  private static hasMajority(
    members: string[],
    matchIndex: Map<string, number>,
    selfNodeId: string,
    index: number,
  ): boolean {
    const majority = Math.floor(members.length / 2) + 1;
    let count = 0;
    for (const member of members) {
      if (member === selfNodeId) {
        count++; // Leader always has latest
      } else if ((matchIndex.get(member) ?? 0) >= index) {
        count++;
      }
    }
    return count >= majority;
  }
}
