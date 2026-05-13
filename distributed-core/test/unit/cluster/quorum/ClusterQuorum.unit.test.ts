import { ClusterQuorum } from '../../../../src/cluster/quorum/ClusterQuorum';
import type { MembershipEntry } from '../../../../src/cluster/types';

function member(id: string, opts: { zone?: string; region?: string; role?: string } = {}): MembershipEntry {
  return {
    id,
    status: 'ALIVE',
    lastSeen: Date.now(),
    version: 1,
    lastUpdated: Date.now(),
    metadata: {
      zone: opts.zone,
      region: opts.region,
      role: opts.role,
    },
  };
}

function makeMockCtx(alive: MembershipEntry[], all: MembershipEntry[] = alive) {
  return {
    membership: {
      getAliveMembers: jest.fn().mockReturnValue(alive),
      getAllMembers: jest.fn().mockReturnValue(all),
    },
  };
}

describe('ClusterQuorum — without context', () => {
  it('throws when context is not set', () => {
    const q = new ClusterQuorum();
    expect(() => q.hasQuorum({})).toThrow('requires context');
    expect(() => q.detectPartition()).toThrow('requires context');
    expect(() => q.getRequiredQuorumSize()).toThrow('requires context');
  });
});

describe('ClusterQuorum.hasQuorum', () => {
  it('returns true when alive nodes meet the majority threshold', () => {
    const q = new ClusterQuorum();
    // 5 total, 3 alive → ceil(5/2)=3 → quorum
    q.setContext(makeMockCtx([member('a'), member('b'), member('c')], [member('a'), member('b'), member('c'), member('d'), member('e')]) as never);
    expect(q.hasQuorum({})).toBe(true);
  });

  it('returns false when alive nodes are below majority', () => {
    const q = new ClusterQuorum();
    // 5 total, 2 alive → needs 3
    q.setContext(makeMockCtx([member('a'), member('b')], [member('a'), member('b'), member('c'), member('d'), member('e')]) as never);
    expect(q.hasQuorum({})).toBe(false);
  });

  it('returns false when alive count is below minNodeCount', () => {
    const q = new ClusterQuorum();
    q.setContext(makeMockCtx([member('a'), member('b')]) as never);
    expect(q.hasQuorum({ minNodeCount: 3 })).toBe(false);
  });

  it('returns false when service members are less than half of alive nodes', () => {
    const q = new ClusterQuorum();
    const alive = [
      member('a', { role: 'worker' }),
      member('b', { role: 'worker' }),
      member('c', { role: 'worker' }),
      member('d', { role: 'storage' }), // only 1 storage out of 4 alive → < ceil(4/2)=2
    ];
    q.setContext(makeMockCtx(alive) as never);
    expect(q.hasQuorum({ service: 'storage' })).toBe(false);
  });

  it('returns false when region count is below requiredRegionCount', () => {
    const q = new ClusterQuorum();
    // All nodes in same region
    const alive = [member('a', { region: 'us-east-1' }), member('b', { region: 'us-east-1' })];
    q.setContext(makeMockCtx(alive) as never);
    expect(q.hasQuorum({ requiredRegionCount: 2 })).toBe(false);
  });
});

describe('ClusterQuorum.detectPartition', () => {
  it('returns null when all members are alive (no hidden nodes, no zone gap)', () => {
    const q = new ClusterQuorum();
    // All 3 nodes alive — no hidden nodes, so zone-based check cannot fire
    const nodes = [member('a'), member('b'), member('c')];
    q.setContext(makeMockCtx(nodes, nodes) as never);
    expect(q.detectPartition()).toBeNull();
  });

  it('returns partition info when visible nodes are a minority', () => {
    const q = new ClusterQuorum();
    // 2 of 5 alive → below majority
    q.setContext(makeMockCtx(
      [member('a'), member('b')],
      [member('a'), member('b'), member('c'), member('d'), member('e')]
    ) as never);
    const info = q.detectPartition();
    expect(info).not.toBeNull();
    expect(info!.isPartitioned).toBe(true);
    expect(info!.visibleNodes).toBe(2);
    expect(info!.totalNodes).toBe(5);
  });

  it('returns zone-based partition when all visible nodes share a single zone', () => {
    const q = new ClusterQuorum();
    // 3 alive all in zone-a, but total is 5 → some nodes invisible
    q.setContext(makeMockCtx(
      [member('a', { zone: 'zone-a' }), member('b', { zone: 'zone-a' }), member('c', { zone: 'zone-a' })],
      [member('a', { zone: 'zone-a' }), member('b', { zone: 'zone-a' }), member('c', { zone: 'zone-a' }), member('d', { zone: 'zone-b' }), member('e', { zone: 'zone-b' })]
    ) as never);
    const info = q.detectPartition();
    expect(info).not.toBeNull();
    expect(info!.partitionType).toBe('zone-based');
  });
});

describe('ClusterQuorum.canHandleFailures', () => {
  it('returns true when losing N nodes still leaves majority alive', () => {
    const q = new ClusterQuorum();
    // 5 alive; lose 1 → 4, ceil(5*0.5)=3 → 4>1 && 4-1=3>=3 ✓
    q.setContext(makeMockCtx(Array.from({ length: 5 }, (_, i) => member(`n${i}`))) as never);
    expect(q.canHandleFailures(1)).toBe(true);
  });

  it('returns false when losing N nodes would drop below threshold', () => {
    const q = new ClusterQuorum();
    // 3 alive; lose 2 → 1, ceil(3*0.5)=2 → 1<2 ✗
    q.setContext(makeMockCtx([member('a'), member('b'), member('c')]) as never);
    expect(q.canHandleFailures(2)).toBe(false);
  });
});

describe('ClusterQuorum.getRequiredQuorumSize', () => {
  it('returns ceil(totalMembers / 2)', () => {
    const q = new ClusterQuorum();
    q.setContext(makeMockCtx(
      [member('a'), member('b'), member('c')],
      [member('a'), member('b'), member('c'), member('d'), member('e')]
    ) as never);
    expect(q.getRequiredQuorumSize()).toBe(3); // ceil(5/2)
  });
});

describe('ClusterQuorum.validateOperationQuorum', () => {
  it('canProceed is false with a reason when nodes are insufficient', () => {
    const q = new ClusterQuorum();
    q.setContext(makeMockCtx([member('a')], [member('a'), member('b'), member('c')]) as never);
    const result = q.validateOperationQuorum('write', 2);
    expect(result.canProceed).toBe(false);
    expect(result.reason).toContain('write');
  });

  it('canProceed is true when nodes are sufficient and no partition', () => {
    const q = new ClusterQuorum();
    const nodes = [member('a'), member('b'), member('c')];
    q.setContext(makeMockCtx(nodes) as never);
    const result = q.validateOperationQuorum('read');
    expect(result.canProceed).toBe(true);
  });
});

describe('ClusterQuorum.getZoneDistribution', () => {
  it('isBalanced true when no zone exceeds 60% of alive nodes', () => {
    const q = new ClusterQuorum();
    q.setContext(makeMockCtx([
      member('a', { zone: 'z1' }), member('b', { zone: 'z1' }),
      member('c', { zone: 'z2' }), member('d', { zone: 'z2' }),
    ]) as never);
    const { isBalanced } = q.getZoneDistribution();
    expect(isBalanced).toBe(true);
  });

  it('isBalanced false and recommendedRebalance true when one zone has > 70% of nodes', () => {
    const q = new ClusterQuorum();
    // 8 in z1, 2 in z2 → 80% in one zone (> 60% threshold for isBalanced, > 70% for rebalance)
    q.setContext(makeMockCtx([
      ...Array.from({ length: 8 }, (_, i) => member(`a${i}`, { zone: 'z1' })),
      member('b1', { zone: 'z2' }), member('b2', { zone: 'z2' }),
    ]) as never);
    const { isBalanced, recommendedRebalance } = q.getZoneDistribution();
    expect(isBalanced).toBe(false);
    expect(recommendedRebalance).toBe(true);
  });
});
