import { RoleBasedQuorumStrategy } from '../../../../src/cluster/quorum/RoleBasedQuorumStrategy';
import type { MembershipEntry } from '../../../../src/cluster/types';

function member(
  id: string,
  role?: string,
  status: MembershipEntry['status'] = 'ALIVE',
): MembershipEntry {
  return {
    id,
    status,
    lastSeen: Date.now(),
    version: 1,
    lastUpdated: Date.now(),
    metadata: role ? { role } : undefined,
  };
}

const leaderConfig = { minCount: 1, weight: 3, required: true };
const workerConfig = { minCount: 2, weight: 1, required: false };

describe('RoleBasedQuorumStrategy', () => {
  let strategy: RoleBasedQuorumStrategy;

  beforeEach(() => {
    strategy = new RoleBasedQuorumStrategy();
  });

  it('has name = "role-based"', () => {
    expect(strategy.name).toBe('role-based');
  });

  describe('evaluate()', () => {
    it('has quorum when required role present and weight threshold met', () => {
      const members = [member('l1', 'leader'), member('w1', 'worker'), member('w2', 'worker')];
      const result = strategy.evaluate(members, {
        roles: { leader: leaderConfig, worker: workerConfig },
        totalWeightRequired: 4, // leader(min=1, weight=3 → effective 1*3=3) + worker(min=2, effective 2*1=2) = 5 ≥ 4
      });
      expect(result.hasQuorum).toBe(true);
    });

    it('lacks quorum when required role is missing', () => {
      const members = [member('w1', 'worker'), member('w2', 'worker')];
      const result = strategy.evaluate(members, {
        roles: { leader: leaderConfig, worker: workerConfig },
        totalWeightRequired: 1,
      });
      expect(result.hasQuorum).toBe(false);
      expect((result.metadata as any).missingRoles).toContain('leader');
    });

    it('lacks quorum when weight threshold not met even with roles satisfied', () => {
      const members = [member('l1', 'leader')];
      const result = strategy.evaluate(members, {
        roles: { leader: leaderConfig },
        totalWeightRequired: 10, // 1 leader × weight 3 = 3 < 10
      });
      expect(result.hasQuorum).toBe(false);
    });

    it('excludes DEAD members from evaluation', () => {
      const members = [
        member('l1', 'leader', 'DEAD'),
        member('w1', 'worker'),
        member('w2', 'worker'),
      ];
      const result = strategy.evaluate(members, {
        roles: { leader: leaderConfig, worker: workerConfig },
        totalWeightRequired: 1,
      });
      expect(result.hasQuorum).toBe(false); // leader is dead → required role unsatisfied
    });

    it('excludes SUSPECT members from alive count', () => {
      const members = [member('l1', 'leader', 'SUSPECT')];
      const result = strategy.evaluate(members, {
        roles: { leader: leaderConfig },
        totalWeightRequired: 1,
      });
      expect(result.hasQuorum).toBe(false);
    });

    it('assigns weight=1 to members with unknown roles', () => {
      const members = [member('x1', 'observer'), member('x2', 'observer')];
      const result = strategy.evaluate(members, {
        roles: {}, // no role config → all unknown
        totalWeightRequired: 2,
      });
      expect(result.hasQuorum).toBe(true); // 2 unknown members × 1 = 2 ≥ 2
      expect(result.currentCount).toBe(2);
    });

    it('uses default options when none provided', () => {
      const result = strategy.evaluate([member('n1')]);
      expect(result.strategy).toBe('role-based');
      expect(typeof result.hasQuorum).toBe('boolean');
    });

    it('non-required role below minCount does not fail quorum', () => {
      const members = [member('l1', 'leader')]; // worker not present but not required
      const result = strategy.evaluate(members, {
        roles: {
          leader: leaderConfig,
          worker: { minCount: 2, weight: 1, required: false },
        },
        totalWeightRequired: 3,
      });
      // leader present (weight 1*3=3 >= 3) and worker not required
      expect(result.hasQuorum).toBe(true);
    });
  });

  describe('hasRoleQuorum()', () => {
    it('returns true when enough alive members have the role', () => {
      const members = [member('l1', 'leader'), member('l2', 'leader')];
      expect(strategy.hasRoleQuorum(members, 'leader', 2)).toBe(true);
    });

    it('returns false when below minCount', () => {
      const members = [member('l1', 'leader')];
      expect(strategy.hasRoleQuorum(members, 'leader', 2)).toBe(false);
    });

    it('returns false when role is absent', () => {
      const members = [member('w1', 'worker')];
      expect(strategy.hasRoleQuorum(members, 'leader', 1)).toBe(false);
    });

    it('excludes dead members', () => {
      const members = [member('l1', 'leader', 'DEAD'), member('l2', 'leader', 'ALIVE')];
      expect(strategy.hasRoleQuorum(members, 'leader', 2)).toBe(false);
      expect(strategy.hasRoleQuorum(members, 'leader', 1)).toBe(true);
    });
  });

  describe('getRoleWeights()', () => {
    it('returns weight × count for configured roles', () => {
      const members = [member('l1', 'leader'), member('w1', 'worker'), member('w2', 'worker')];
      const weights = strategy.getRoleWeights(members, {
        leader: leaderConfig,
        worker: workerConfig,
      });
      expect(weights.get('leader')).toBe(3); // 1 × 3
      expect(weights.get('worker')).toBe(2); // 2 × 1
    });

    it('uses weight=1 for roles not in config', () => {
      const members = [member('o1', 'observer')];
      const weights = strategy.getRoleWeights(members, {});
      expect(weights.get('observer')).toBe(1);
    });

    it('excludes dead members from weight calculation', () => {
      const members = [member('l1', 'leader', 'DEAD'), member('l2', 'leader', 'ALIVE')];
      const weights = strategy.getRoleWeights(members, { leader: leaderConfig });
      expect(weights.get('leader')).toBe(3); // 1 alive × weight 3
    });
  });

  describe('recommendRoleDistribution()', () => {
    it('allocates required roles first', () => {
      const options = {
        roles: {
          leader: { minCount: 1, weight: 3, required: true },
          worker: { minCount: 0, weight: 1, required: false },
        },
        totalWeightRequired: 3,
      };
      const recs = strategy.recommendRoleDistribution(5, options);
      expect(recs['leader']).toBe(1); // required, minCount=1
    });

    it('returns at least minCount for non-required roles', () => {
      const options = {
        roles: {
          leader: { minCount: 1, weight: 3, required: true },
          worker: { minCount: 2, weight: 1, required: false },
        },
        totalWeightRequired: 5,
      };
      const recs = strategy.recommendRoleDistribution(6, options);
      expect(recs['worker']).toBeGreaterThanOrEqual(2);
    });
  });

  describe('validateRoleConfiguration()', () => {
    it('is valid for a correctly configured setup', () => {
      const result = strategy.validateRoleConfiguration({
        roles: {
          leader: { minCount: 1, weight: 3, required: true },
          worker: { minCount: 2, weight: 1, required: false },
        },
        totalWeightRequired: 3,
      });
      expect(result.isValid).toBe(true);
      expect(result.issues).toHaveLength(0);
    });

    it('flags zero-weight roles as an issue', () => {
      const result = strategy.validateRoleConfiguration({
        roles: {
          ghost: { minCount: 1, weight: 0, required: false },
        },
        totalWeightRequired: 1,
      });
      expect(result.isValid).toBe(false);
      expect(result.issues.some(i => i.includes('zero'))).toBe(true);
    });

    it('flags required-roles weight exceeding totalWeightRequired', () => {
      const result = strategy.validateRoleConfiguration({
        roles: {
          leader: { minCount: 2, weight: 3, required: true }, // 2*3=6
        },
        totalWeightRequired: 4, // required weight 6 > threshold 4
      });
      expect(result.isValid).toBe(false);
      expect(result.issues.some(i => i.includes('exceed'))).toBe(true);
    });

    it('recommends at least 3 nodes for fault tolerance', () => {
      const result = strategy.validateRoleConfiguration({
        roles: {
          leader: { minCount: 1, weight: 1, required: true },
        },
        totalWeightRequired: 1,
      });
      expect(result.recommendations.some(r => r.includes('3'))).toBe(true);
    });

    it('recommends marking at least one role as required', () => {
      const result = strategy.validateRoleConfiguration({
        roles: {
          worker: { minCount: 3, weight: 1, required: false },
        },
        totalWeightRequired: 3,
      });
      expect(result.recommendations.some(r => r.includes('required'))).toBe(true);
    });
  });
});
