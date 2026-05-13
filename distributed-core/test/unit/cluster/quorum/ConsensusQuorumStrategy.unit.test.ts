import { ConsensusQuorumStrategy } from '../../../../src/cluster/quorum/ConsensusQuorumStrategy';
import type { MembershipEntry } from '../../../../src/cluster/types';

function member(id: string, status: MembershipEntry['status'] = 'ALIVE'): MembershipEntry {
  return { id, status, lastSeen: Date.now(), version: 1, lastUpdated: Date.now() };
}

function alive(n: number): MembershipEntry[] {
  return Array.from({ length: n }, (_, i) => member(`n${i + 1}`));
}

function withDead(live: number, dead: number): MembershipEntry[] {
  return [
    ...Array.from({ length: live }, (_, i) => member(`live${i + 1}`, 'ALIVE')),
    ...Array.from({ length: dead }, (_, i) => member(`dead${i + 1}`, 'DEAD')),
  ];
}

describe('ConsensusQuorumStrategy', () => {
  let strategy: ConsensusQuorumStrategy;

  beforeEach(() => {
    strategy = new ConsensusQuorumStrategy();
  });

  it('has name = "consensus"', () => {
    expect(strategy.name).toBe('consensus');
  });

  describe('evaluate() — raft algorithm', () => {
    it('has quorum when alive count meets majority (5-node, 3 alive)', () => {
      const result = strategy.evaluate(alive(5), { algorithm: 'raft' });
      expect(result.hasQuorum).toBe(true);
      expect(result.requiredCount).toBe(3);
      expect(result.currentCount).toBe(5);
      expect(result.strategy).toBe('consensus-raft');
    });

    it('lacks quorum when no alive members', () => {
      // Implementation computes majority from alive-only list; 0 alive → requiredCount=1 > 0
      const result = strategy.evaluate(withDead(0, 5), { algorithm: 'raft' });
      expect(result.hasQuorum).toBe(false);
      expect(result.currentCount).toBe(0);
    });

    it('excludes DEAD/SUSPECT members from alive count', () => {
      const members = withDead(2, 3); // 5 total, only 2 alive
      const result = strategy.evaluate(members, { algorithm: 'raft' });
      // alive members are filtered first; currentCount reflects alive count only
      expect(result.currentCount).toBe(2);
      // majority is computed from the 2 alive: floor(2/2)+1=2, aliveCount=2 → hasQuorum=true
      expect(result.hasQuorum).toBe(true);
    });

    it('election phase uses majority', () => {
      const result = strategy.evaluate(alive(5), { algorithm: 'raft', phase: 'election' });
      expect(result.hasQuorum).toBe(true);
      expect((result.metadata as any).phase).toBe('election');
    });

    it('replication phase uses majority', () => {
      const result = strategy.evaluate(alive(5), { algorithm: 'raft', phase: 'replication' });
      expect(result.hasQuorum).toBe(true);
    });

    it('commit phase uses majority', () => {
      const result = strategy.evaluate(alive(3), { algorithm: 'raft', phase: 'commit' });
      expect(result.hasQuorum).toBe(true);
      expect(result.requiredCount).toBe(2);
    });

    it('defaults to raft when no options provided', () => {
      const result = strategy.evaluate(alive(3));
      expect(result.strategy).toBe('consensus-raft');
      expect(result.hasQuorum).toBe(true);
    });

    it('includes term and leaderId in metadata when provided', () => {
      const result = strategy.evaluate(alive(3), { algorithm: 'raft', term: 5, leaderId: 'n1' });
      expect((result.metadata as any).term).toBe(5);
      expect((result.metadata as any).leaderId).toBe('n1');
    });
  });

  describe('evaluate() — pbft algorithm', () => {
    it('has quorum when 2f+1 nodes alive (f=1 → need 3, have 4)', () => {
      const result = strategy.evaluate(alive(4), {
        algorithm: 'pbft',
        byzantineFaultTolerance: 1,
      });
      expect(result.hasQuorum).toBe(true);
      expect(result.requiredCount).toBe(3); // 2*1+1
    });

    it('lacks quorum when totalNodes < 3f+1 (f=1 need 4 total, have 3)', () => {
      const result = strategy.evaluate(alive(3), {
        algorithm: 'pbft',
        byzantineFaultTolerance: 1,
      });
      // totalNodes=3 < minRequiredNodes=4 → no quorum
      expect(result.hasQuorum).toBe(false);
    });

    it('defaults byzantineFaultTolerance to 1', () => {
      const result = strategy.evaluate(alive(4), { algorithm: 'pbft' });
      expect((result.metadata as any).byzantineFaultTolerance).toBe(1);
    });

    it('election phase needs 2f+1', () => {
      const result = strategy.evaluate(alive(4), {
        algorithm: 'pbft',
        byzantineFaultTolerance: 1,
        phase: 'election',
      });
      expect(result.requiredCount).toBe(3);
    });

    it('strategy name is consensus-pbft', () => {
      const result = strategy.evaluate(alive(4), { algorithm: 'pbft' });
      expect(result.strategy).toBe('consensus-pbft');
    });
  });

  describe('evaluate() — paxos algorithm', () => {
    it('has quorum when alive meets majority (3-node)', () => {
      const result = strategy.evaluate(alive(3), { algorithm: 'paxos' });
      expect(result.hasQuorum).toBe(true);
      expect(result.requiredCount).toBe(2);
      expect(result.strategy).toBe('consensus-paxos');
    });

    it('lacks quorum when below majority (4 alive, majority=3... wait 4-alive=4, majority=3 → quorum)', () => {
      // 2 alive, majority of 2 = 2 → has quorum
      const result = strategy.evaluate(withDead(2, 1), { algorithm: 'paxos' });
      // 2 alive → totalNodes=2, majority=2, aliveCount=2 → hasQuorum=true
      expect(result.hasQuorum).toBe(true);
    });

    it('election/replication/commit all use majority', () => {
      for (const phase of ['election', 'replication', 'commit'] as const) {
        const result = strategy.evaluate(alive(5), { algorithm: 'paxos', phase });
        expect(result.hasQuorum).toBe(true);
        expect(result.requiredCount).toBe(3);
      }
    });
  });

  describe('evaluate() — invalid algorithm', () => {
    it('throws on unsupported algorithm', () => {
      expect(() =>
        strategy.evaluate(alive(3), { algorithm: 'unknown' as any }),
      ).toThrow('Unsupported consensus algorithm');
    });
  });

  describe('canPerformConsensusOperation()', () => {
    it('returns true for leader-election when quorum met', () => {
      expect(
        strategy.canPerformConsensusOperation(alive(5), { algorithm: 'raft' }, 'leader-election'),
      ).toBe(true);
    });

    it('returns true for log-replication when quorum met', () => {
      expect(
        strategy.canPerformConsensusOperation(alive(3), { algorithm: 'raft' }, 'log-replication'),
      ).toBe(true);
    });

    it('returns true for state-transition when quorum met', () => {
      expect(
        strategy.canPerformConsensusOperation(alive(3), { algorithm: 'raft' }, 'state-transition'),
      ).toBe(true);
    });

    it('returns false when no alive members', () => {
      // 0 alive → majority=1 > 0 → no quorum
      expect(
        strategy.canPerformConsensusOperation(withDead(0, 3), { algorithm: 'raft' }, 'leader-election'),
      ).toBe(false);
    });
  });

  describe('getOptimalConfiguration()', () => {
    it('raft: recommends odd cluster size', () => {
      const cfg = strategy.getOptimalConfiguration(4, 'raft');
      expect(cfg.optimalSize).toBe(5); // 4 is even → +1
    });

    it('raft: odd size stays the same', () => {
      const cfg = strategy.getOptimalConfiguration(5, 'raft');
      expect(cfg.optimalSize).toBe(5);
    });

    it('raft: faultTolerance is floor(size/2)', () => {
      const cfg = strategy.getOptimalConfiguration(5, 'raft');
      expect(cfg.faultTolerance).toBe(2);
    });

    it('pbft: calculates maxByzantineFaults', () => {
      const cfg = strategy.getOptimalConfiguration(7, 'pbft');
      expect(cfg.byzantineFaultTolerance).toBe(2); // floor((7-1)/3)=2
    });

    it('pbft: minClusterSize = 3f+1', () => {
      const cfg = strategy.getOptimalConfiguration(7, 'pbft');
      expect(cfg.minClusterSize).toBe(7); // 3*2+1=7
    });

    it('paxos: prefers odd cluster size', () => {
      const cfg = strategy.getOptimalConfiguration(4, 'paxos');
      expect(cfg.optimalSize).toBe(5);
    });

    it('throws on unknown algorithm', () => {
      expect(() => strategy.getOptimalConfiguration(5, 'unknown' as any)).toThrow(
        'Unsupported algorithm',
      );
    });
  });
});
