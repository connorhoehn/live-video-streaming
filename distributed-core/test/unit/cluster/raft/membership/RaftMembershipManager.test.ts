import {
  RaftMembershipManager,
  MembershipContext,
} from '../../../../../src/cluster/raft/membership/RaftMembershipManager';
import type { RaftClusterConfig } from '../../../../../src/cluster/raft/types';

const createMockContext = (
  overrides?: Partial<MembershipContext>,
): MembershipContext => {
  let currentConfig: RaftClusterConfig = {
    members: ['node-1', 'node-2', 'node-3'],
  };

  return {
    isLeader: () => true,
    getClusterConfig: () => currentConfig,
    propose: jest.fn().mockImplementation(async (command) => {
      if (command.type === 'config-change') {
        currentConfig = command.config;
      }
      return { index: 1, result: null };
    }),
    ...overrides,
  };
};

describe('RaftMembershipManager', () => {
  describe('addServer', () => {
    it('should add a node through joint consensus with correct configs', async () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext();

      await manager.addServer('node-4', ctx);

      // Should have been called twice: joint config then final config
      expect(ctx.propose).toHaveBeenCalledTimes(2);

      // First call: joint consensus C_old,new
      expect(ctx.propose).toHaveBeenNthCalledWith(1, {
        type: 'config-change',
        config: {
          members: ['node-1', 'node-2', 'node-3'],
          jointMembers: ['node-1', 'node-2', 'node-3', 'node-4'],
        },
      });

      // Second call: final config C_new
      expect(ctx.propose).toHaveBeenNthCalledWith(2, {
        type: 'config-change',
        config: {
          members: ['node-1', 'node-2', 'node-3', 'node-4'],
        },
      });
    });
  });

  describe('addServer already member', () => {
    it('should throw when node is already a member', async () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext();

      await expect(manager.addServer('node-2', ctx)).rejects.toThrow(
        'Node node-2 is already a member',
      );
    });
  });

  describe('addServer during change', () => {
    it('should throw when a config change is already in progress', async () => {
      const manager = new RaftMembershipManager();

      // Create a context where propose never resolves (simulates in-progress change)
      const blockingCtx = createMockContext({
        propose: jest.fn().mockReturnValue(new Promise(() => {})),
      });

      // Start a change that will block
      const pendingAdd = manager.addServer('node-4', blockingCtx);

      // Try another change immediately
      const ctx2 = createMockContext();
      await expect(manager.addServer('node-5', ctx2)).rejects.toThrow(
        'A membership change is already in progress',
      );

      // Clean up — we don't await pendingAdd since it will never resolve
    });
  });

  describe('removeServer', () => {
    it('should remove a node through joint consensus', async () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext();

      await manager.removeServer('node-3', ctx);

      expect(ctx.propose).toHaveBeenCalledTimes(2);

      // First call: joint consensus
      expect(ctx.propose).toHaveBeenNthCalledWith(1, {
        type: 'config-change',
        config: {
          members: ['node-1', 'node-2', 'node-3'],
          jointMembers: ['node-1', 'node-2'],
        },
      });

      // Second call: final config
      expect(ctx.propose).toHaveBeenNthCalledWith(2, {
        type: 'config-change',
        config: {
          members: ['node-1', 'node-2'],
        },
      });
    });
  });

  describe('removeServer not member', () => {
    it('should throw when node is not a member', async () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext();

      await expect(manager.removeServer('node-99', ctx)).rejects.toThrow(
        'Node node-99 is not a member',
      );
    });
  });

  describe('removeServer during change', () => {
    it('should throw when a config change is already in progress', async () => {
      const manager = new RaftMembershipManager();

      const blockingCtx = createMockContext({
        propose: jest.fn().mockReturnValue(new Promise(() => {})),
      });

      // Start a blocking removal
      const pendingRemove = manager.removeServer('node-3', blockingCtx);

      const ctx2 = createMockContext();
      await expect(manager.removeServer('node-2', ctx2)).rejects.toThrow(
        'A membership change is already in progress',
      );
    });
  });

  describe('getVotingMembers', () => {
    it('should return members in normal mode', () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext();

      const voters = manager.getVotingMembers(ctx);
      expect(voters).toEqual(['node-1', 'node-2', 'node-3']);
    });
  });

  describe('getVotingMembers joint', () => {
    it('should return union during joint consensus', () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext({
        getClusterConfig: () => ({
          members: ['node-1', 'node-2', 'node-3'],
          jointMembers: ['node-1', 'node-2', 'node-3', 'node-4'],
        }),
      });

      const voters = manager.getVotingMembers(ctx);
      expect(voters).toEqual(
        expect.arrayContaining(['node-1', 'node-2', 'node-3', 'node-4']),
      );
      expect(voters.length).toBe(4);
    });
  });

  describe('isCommittedByJointQuorum normal', () => {
    it('should require majority of members', () => {
      const config: RaftClusterConfig = {
        members: ['node-1', 'node-2', 'node-3'],
      };
      const matchIndex = new Map([
        ['node-2', 10],
        ['node-3', 8],
      ]);

      // Index 10: node-1 (self) + node-2 = 2 out of 3 => committed
      expect(
        RaftMembershipManager.isCommittedByJointQuorum(
          config, matchIndex, 'node-1', 10, 1, 1,
        ),
      ).toBe(true);

      // Index 9: node-1 (self) + node-2(10>=9) = 2 out of 3 => committed
      expect(
        RaftMembershipManager.isCommittedByJointQuorum(
          config, matchIndex, 'node-1', 9, 1, 1,
        ),
      ).toBe(true);

      // Index 11: only node-1 (self) >= 11 => 1 out of 3 => NOT committed
      expect(
        RaftMembershipManager.isCommittedByJointQuorum(
          config, matchIndex, 'node-1', 11, 1, 1,
        ),
      ).toBe(false);
    });
  });

  describe('isCommittedByJointQuorum joint', () => {
    it('should require majority of BOTH old and new configs', () => {
      const config: RaftClusterConfig = {
        members: ['node-1', 'node-2', 'node-3'],
        jointMembers: ['node-1', 'node-2', 'node-3', 'node-4'],
      };
      const matchIndex = new Map([
        ['node-2', 10],
        ['node-3', 5],
        ['node-4', 10],
      ]);

      // Index 10: old config majority (node-1 + node-2 = 2/3), new config majority (node-1 + node-2 + node-4 = 3/4) => committed
      expect(
        RaftMembershipManager.isCommittedByJointQuorum(
          config, matchIndex, 'node-1', 10, 1, 1,
        ),
      ).toBe(true);

      // Index 10 with node-4 at 5: old (node-1 + node-2 = 2/3 OK), new (node-1 + node-2 = 2/4, need 3) => NOT committed
      const matchIndex2 = new Map([
        ['node-2', 10],
        ['node-3', 5],
        ['node-4', 5],
      ]);
      expect(
        RaftMembershipManager.isCommittedByJointQuorum(
          config, matchIndex2, 'node-1', 10, 1, 1,
        ),
      ).toBe(false);
    });
  });

  describe('isCommittedByJointQuorum prior term safety', () => {
    it('should NOT commit entries from prior terms', () => {
      const config: RaftClusterConfig = {
        members: ['node-1', 'node-2', 'node-3'],
      };
      const matchIndex = new Map([
        ['node-2', 10],
        ['node-3', 10],
      ]);

      // Entry from term 1, but current term is 2 => should NOT be committed
      expect(
        RaftMembershipManager.isCommittedByJointQuorum(
          config, matchIndex, 'node-1', 10, 1, 2,
        ),
      ).toBe(false);

      // Entry from term 2, current term 2 => committed
      expect(
        RaftMembershipManager.isCommittedByJointQuorum(
          config, matchIndex, 'node-1', 10, 2, 2,
        ),
      ).toBe(true);
    });
  });

  describe('not leader', () => {
    it('should throw when not leader for addServer', async () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext({ isLeader: () => false });

      await expect(manager.addServer('node-4', ctx)).rejects.toThrow(
        'not leader',
      );
    });

    it('should throw when not leader for removeServer', async () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext({ isLeader: () => false });

      await expect(manager.removeServer('node-3', ctx)).rejects.toThrow(
        'not leader',
      );
    });
  });

  describe('isConfigChangeInProgress', () => {
    it('should return false when no change is in progress', () => {
      const manager = new RaftMembershipManager();
      expect(manager.isConfigChangeInProgress()).toBe(false);
    });

    it('should reset to false after a successful change', async () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext();

      await manager.addServer('node-4', ctx);
      expect(manager.isConfigChangeInProgress()).toBe(false);
    });

    it('should reset to false even if propose fails', async () => {
      const manager = new RaftMembershipManager();
      const ctx = createMockContext({
        propose: jest.fn().mockRejectedValue(new Error('propose failed')),
      });

      await expect(manager.addServer('node-4', ctx)).rejects.toThrow(
        'propose failed',
      );
      expect(manager.isConfigChangeInProgress()).toBe(false);
    });
  });
});
