import {
  LocalPlacement,
  HashPlacement,
  LeastLoadedPlacement,
  RandomPlacement,
} from '../../../src/routing/PlacementStrategy';
import type { ResourceHandle } from '../../../src/routing/types';

function handle(ownerNodeId: string): ResourceHandle {
  return { resourceId: 'r', ownerNodeId, metadata: {}, claimedAt: 0, version: 1 };
}

describe('LocalPlacement', () => {
  it('always returns the local node regardless of resource id and candidates', () => {
    const p = new LocalPlacement();
    expect(p.selectNode('resource-1', 'local', ['node-a', 'node-b'])).toBe('local');
    expect(p.selectNode('resource-2', 'local', [])).toBe('local');
  });
});

describe('HashPlacement', () => {
  it('returns localNodeId when candidates is empty', () => {
    const p = new HashPlacement();
    expect(p.selectNode('res', 'local', [])).toBe('local');
  });

  it('is deterministic — same resourceId + candidates always picks the same node', () => {
    const p = new HashPlacement();
    const candidates = ['node-a', 'node-b', 'node-c'];
    const first = p.selectNode('res-42', 'local', candidates);
    for (let i = 0; i < 5; i++) {
      expect(p.selectNode('res-42', 'local', candidates)).toBe(first);
    }
  });

  it('returns one of the candidates', () => {
    const p = new HashPlacement();
    const candidates = ['node-a', 'node-b', 'node-c'];
    const selected = p.selectNode('res-x', 'local', candidates);
    expect(candidates).toContain(selected);
  });

  it('different resourceIds can map to different nodes', () => {
    const p = new HashPlacement();
    const candidates = ['node-a', 'node-b', 'node-c'];
    const results = new Set(
      Array.from({ length: 30 }, (_, i) => p.selectNode(`res-${i}`, 'local', candidates)),
    );
    expect(results.size).toBeGreaterThan(1);
  });
});

describe('LeastLoadedPlacement', () => {
  it('returns localNodeId when candidates is empty', () => {
    const p = new LeastLoadedPlacement(() => []);
    expect(p.selectNode('r', 'local', [])).toBe('local');
  });

  it('picks the node with the fewest existing resources', () => {
    const handles = [handle('node-a'), handle('node-a'), handle('node-b')];
    const p = new LeastLoadedPlacement(() => handles);
    // node-b has 1 resource, node-a has 2 — should pick node-b
    expect(p.selectNode('r', 'local', ['node-a', 'node-b'])).toBe('node-b');
  });

  it('ties go to localNodeId when it is a candidate', () => {
    const handles: ResourceHandle[] = []; // all nodes have 0 resources
    const p = new LeastLoadedPlacement(() => handles);
    expect(p.selectNode('r', 'node-b', ['node-a', 'node-b'])).toBe('node-b');
  });

  it('only counts resources whose ownerNodeId is in candidates', () => {
    const handles = [handle('node-x'), handle('node-x'), handle('node-a')];
    const p = new LeastLoadedPlacement(() => handles);
    // node-x is not in candidates; node-a has 1, node-b has 0
    expect(p.selectNode('r', 'local', ['node-a', 'node-b'])).toBe('node-b');
  });
});

describe('RandomPlacement', () => {
  it('returns localNodeId when candidates is empty', () => {
    const p = new RandomPlacement();
    expect(p.selectNode('r', 'local', [])).toBe('local');
  });

  it('returns one of the candidates', () => {
    const p = new RandomPlacement();
    const candidates = ['node-a', 'node-b', 'node-c'];
    const selected = p.selectNode('r', 'local', candidates);
    expect(candidates).toContain(selected);
  });

  it('distributes across all candidates over many calls', () => {
    const p = new RandomPlacement();
    const candidates = ['node-a', 'node-b', 'node-c'];
    const seen = new Set(
      Array.from({ length: 300 }, () => p.selectNode('r', 'local', candidates)),
    );
    expect(seen.size).toBe(candidates.length);
  });
});
