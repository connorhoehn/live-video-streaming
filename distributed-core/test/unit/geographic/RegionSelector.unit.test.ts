/**
 * Unit tests for `RegionSelector` — geographic node selection utilities.
 *
 * All methods are pure/static; no external deps.
 *
 * Covers:
 *   - findSameRegionNodes(): matches region, excludes others, empty input
 *   - findSameZoneNodes(): matches zone, excludes others
 *   - selectByNetworkTier(): preferred tier returned, fallback when empty, no-fallback flag
 *   - selectByProximity(): sorted by distance, maxDistanceKm filter, nodes without coords excluded
 *   - selectOptimalNodes(): zone wins over region, capability filter, bandwidth filter,
 *                           tier preference, proximity filter, empty candidates passthrough
 */

import { RegionSelector, NodeInfo } from '../../../src/geographic/RegionSelector';
import type { Coordinates } from '../../../src/geographic/distance';

function makeNode(overrides: Partial<NodeInfo> & { id: string }): NodeInfo {
  return {
    region: 'us-east',
    zone: 'us-east-1a',
    networkTier: 'core',
    capabilities: [],
    maxBandwidth: 1000,
    ...overrides,
  };
}

// ─── findSameRegionNodes() ───────────────────────────────────────────────────

describe('RegionSelector.findSameRegionNodes()', () => {
  it('returns empty array when input is empty', () => {
    expect(RegionSelector.findSameRegionNodes('us-east', [])).toEqual([]);
  });

  it('returns only nodes matching the given region', () => {
    const nodes = [
      makeNode({ id: 'a', region: 'us-east' }),
      makeNode({ id: 'b', region: 'eu-west' }),
      makeNode({ id: 'c', region: 'us-east' }),
    ];
    const result = RegionSelector.findSameRegionNodes('us-east', nodes);
    expect(result.map(n => n.id)).toEqual(['a', 'c']);
  });

  it('returns empty array when no nodes match', () => {
    const nodes = [makeNode({ id: 'a', region: 'eu-west' })];
    expect(RegionSelector.findSameRegionNodes('us-east', nodes)).toEqual([]);
  });
});

// ─── findSameZoneNodes() ─────────────────────────────────────────────────────

describe('RegionSelector.findSameZoneNodes()', () => {
  it('returns only nodes in the specified zone', () => {
    const nodes = [
      makeNode({ id: 'a', zone: 'us-east-1a' }),
      makeNode({ id: 'b', zone: 'us-east-1b' }),
      makeNode({ id: 'c', zone: 'us-east-1a' }),
    ];
    const result = RegionSelector.findSameZoneNodes('us-east-1a', nodes);
    expect(result.map(n => n.id)).toEqual(['a', 'c']);
  });

  it('returns empty when no zone matches', () => {
    const nodes = [makeNode({ id: 'a', zone: 'us-east-1b' })];
    expect(RegionSelector.findSameZoneNodes('us-east-1a', nodes)).toEqual([]);
  });
});

// ─── selectByNetworkTier() ───────────────────────────────────────────────────

describe('RegionSelector.selectByNetworkTier()', () => {
  const nodes = [
    makeNode({ id: 'core-1', networkTier: 'core' }),
    makeNode({ id: 'core-2', networkTier: 'core' }),
    makeNode({ id: 'edge-1', networkTier: 'edge' }),
  ];

  it('returns nodes of the preferred tier', () => {
    const result = RegionSelector.selectByNetworkTier('core', nodes);
    expect(result.every(n => n.networkTier === 'core')).toBe(true);
    expect(result.length).toBe(2);
  });

  it('falls back to the other tier when preferred tier has no nodes', () => {
    const edgeOnly = [makeNode({ id: 'e1', networkTier: 'edge' })];
    const result = RegionSelector.selectByNetworkTier('core', edgeOnly);
    expect(result[0].id).toBe('e1');
  });

  it('returns empty when preferred tier absent and fallback=false', () => {
    const edgeOnly = [makeNode({ id: 'e1', networkTier: 'edge' })];
    const result = RegionSelector.selectByNetworkTier('core', edgeOnly, false);
    expect(result).toEqual([]);
  });

  it('returns preferred tier directly when present (no fallback needed)', () => {
    const result = RegionSelector.selectByNetworkTier('edge', nodes);
    expect(result.map(n => n.id)).toEqual(['edge-1']);
  });
});

// ─── selectByProximity() ─────────────────────────────────────────────────────

describe('RegionSelector.selectByProximity()', () => {
  const london: Coordinates = { lat: 51.5074, lng: -0.1278 };
  const paris: Coordinates = { lat: 48.8566, lng: 2.3522 };   // ~340 km
  const berlin: Coordinates = { lat: 52.52, lng: 13.405 };    // ~930 km
  const nyc: Coordinates = { lat: 40.7128, lng: -74.006 };    // ~5500 km

  const nodes: NodeInfo[] = [
    makeNode({ id: 'berlin', coordinates: berlin }),
    makeNode({ id: 'paris', coordinates: paris }),
    makeNode({ id: 'nyc', coordinates: nyc }),
  ];

  it('sorts results by distance ascending', () => {
    const result = RegionSelector.selectByProximity(london, nodes);
    expect(result.map(n => n.id)).toEqual(['paris', 'berlin', 'nyc']);
  });

  it('attaches a numeric distance field', () => {
    const result = RegionSelector.selectByProximity(london, nodes);
    expect(result[0].distance).toBeGreaterThan(300);
    expect(result[0].distance).toBeLessThan(400);
  });

  it('filters by maxDistanceKm', () => {
    const result = RegionSelector.selectByProximity(london, nodes, 500);
    expect(result.map(n => n.id)).toEqual(['paris']);
  });

  it('excludes nodes without coordinates', () => {
    const noCoord = makeNode({ id: 'ghost' }); // no coordinates field
    const result = RegionSelector.selectByProximity(london, [...nodes, noCoord]);
    expect(result.find(n => n.id === 'ghost')).toBeUndefined();
  });

  it('returns empty when no nodes have coordinates', () => {
    expect(RegionSelector.selectByProximity(london, [makeNode({ id: 'x' })])).toEqual([]);
  });
});

// ─── selectOptimalNodes() ────────────────────────────────────────────────────

describe('RegionSelector.selectOptimalNodes()', () => {
  const london: Coordinates = { lat: 51.5074, lng: -0.1278 };

  const baseNodes: NodeInfo[] = [
    makeNode({ id: 'z1', region: 'eu-west', zone: 'eu-west-1a', networkTier: 'core', capabilities: ['gpu'], maxBandwidth: 2000, coordinates: { lat: 48.8566, lng: 2.3522 } }),
    makeNode({ id: 'z2', region: 'eu-west', zone: 'eu-west-1b', networkTier: 'edge', capabilities: [], maxBandwidth: 500, coordinates: { lat: 52.52, lng: 13.405 } }),
    makeNode({ id: 'us1', region: 'us-east', zone: 'us-east-1a', networkTier: 'core', capabilities: ['gpu'], maxBandwidth: 1000, coordinates: { lat: 40.7128, lng: -74.006 } }),
  ];

  it('returns all nodes when no criteria specified', () => {
    expect(RegionSelector.selectOptimalNodes({}, baseNodes).length).toBe(3);
  });

  it('filters by zone when currentZone specified', () => {
    const result = RegionSelector.selectOptimalNodes({ currentZone: 'eu-west-1a' }, baseNodes);
    expect(result.map(n => n.id)).toEqual(['z1']);
  });

  it('zone takes priority over region when both specified', () => {
    const result = RegionSelector.selectOptimalNodes({ currentRegion: 'eu-west', currentZone: 'eu-west-1b' }, baseNodes);
    expect(result.map(n => n.id)).toEqual(['z2']);
  });

  it('falls back to all nodes when no zone matches, using region instead', () => {
    const result = RegionSelector.selectOptimalNodes({ currentRegion: 'eu-west' }, baseNodes);
    const ids = result.map(n => n.id);
    expect(ids).toContain('z1');
    expect(ids).toContain('z2');
    expect(ids).not.toContain('us1');
  });

  it('filters by required capabilities', () => {
    const result = RegionSelector.selectOptimalNodes({ requiredCapabilities: ['gpu'] }, baseNodes);
    expect(result.every(n => n.capabilities.includes('gpu'))).toBe(true);
    expect(result.map(n => n.id)).not.toContain('z2');
  });

  it('filters by minBandwidth', () => {
    const result = RegionSelector.selectOptimalNodes({ minBandwidth: 1500 }, baseNodes);
    expect(result.map(n => n.id)).toEqual(['z1']);
  });

  it('applies preferred tier', () => {
    const result = RegionSelector.selectOptimalNodes({ preferredTier: 'edge' }, baseNodes);
    expect(result.map(n => n.id)).toEqual(['z2']);
  });

  it('applies proximity and returns nodes sorted by distance when coordinates provided', () => {
    const result = RegionSelector.selectOptimalNodes({ currentCoordinates: london }, baseNodes) as Array<NodeInfo & { distance: number }>;
    expect(result[0].id).toBe('z1'); // Paris (~340 km) is closest to London
  });

  it('applies maxDistanceKm filter with proximity', () => {
    const result = RegionSelector.selectOptimalNodes({ currentCoordinates: london, maxDistanceKm: 500 }, baseNodes);
    expect(result.length).toBe(1);
    expect(result[0].id).toBe('z1');
  });
});
