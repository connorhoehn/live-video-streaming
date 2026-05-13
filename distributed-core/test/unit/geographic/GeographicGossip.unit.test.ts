/**
 * Unit tests for `GeographicGossip` — geographic gossip optimization utilities.
 *
 * All methods are static and pure; no external deps.
 *
 * Covers:
 *   - selectGossipTargets(): same-zone (p1) > same-region (p2) > cross-region (p3)
 *   - selectGossipTargets(): respects maxTargets limit, empty input
 *   - createGeographicMessage(): fields populated, defaults for missing tags
 *   - compressGeographicData() / decompressGeographicData(): roundtrip
 *   - decompressGeographicData(): returns [] on invalid JSON
 *   - calculateGossipFrequency(): same region returns baseFrequency, cross-region
 *     reduces, cap at 1/5, custom regionDistances map used when present
 */

import { GeographicGossip } from '../../../src/geographic/GeographicGossip';
import type { GeographicGossipMessage } from '../../../src/geographic/GeographicGossip';

// ─── selectGossipTargets() ───────────────────────────────────────────────────

describe('GeographicGossip.selectGossipTargets()', () => {
  const current = { region: 'us-east', zone: 'us-east-1a' };

  const nodes = [
    { nodeId: 'same-zone-1', region: 'us-east', zone: 'us-east-1a' },
    { nodeId: 'same-zone-2', region: 'us-east', zone: 'us-east-1a' },
    { nodeId: 'same-region', region: 'us-east', zone: 'us-east-1b' },
    { nodeId: 'cross-region', region: 'eu-west', zone: 'eu-west-1a' },
    { nodeId: 'cross-region-2', region: 'ap-east', zone: 'ap-east-1a' },
  ];

  it('returns empty array when no nodes provided', () => {
    expect(GeographicGossip.selectGossipTargets(current, [])).toEqual([]);
  });

  it('assigns priority 1 to same-zone nodes', () => {
    const result = GeographicGossip.selectGossipTargets(current, nodes, 10);
    const p1Nodes = result.filter(t => t.priority === 1);
    expect(p1Nodes.length).toBeGreaterThan(0);
    expect(p1Nodes.every(t => t.priority === 1)).toBe(true);
  });

  it('assigns priority 2 to same-region different-zone nodes', () => {
    const result = GeographicGossip.selectGossipTargets(current, nodes, 10);
    const p2Nodes = result.filter(t => t.priority === 2);
    const ids = p2Nodes.map(t => t.nodeId);
    expect(ids).toContain('same-region');
  });

  it('assigns priority 3 to cross-region nodes', () => {
    const result = GeographicGossip.selectGossipTargets(current, nodes, 10);
    const p3Nodes = result.filter(t => t.priority === 3);
    const ids = p3Nodes.map(t => t.nodeId);
    expect(ids).toContain('cross-region');
    expect(ids).toContain('cross-region-2');
  });

  it('returns at most one representative per remote region (priority 3)', () => {
    const multiSameRegionNodes = [
      { nodeId: 'eu-1', region: 'eu-west', zone: 'eu-west-1a' },
      { nodeId: 'eu-2', region: 'eu-west', zone: 'eu-west-1b' },
    ];
    const result = GeographicGossip.selectGossipTargets(current, multiSameRegionNodes, 10);
    const euNodes = result.filter(t => t.region === 'eu-west');
    expect(euNodes.length).toBe(1); // only one representative per region
  });

  it('respects maxTargets limit', () => {
    const result = GeographicGossip.selectGossipTargets(current, nodes, 2);
    expect(result.length).toBeLessThanOrEqual(2);
  });

  it('sorts results by priority ascending', () => {
    const result = GeographicGossip.selectGossipTargets(current, nodes, 10);
    for (let i = 1; i < result.length; i++) {
      expect(result[i].priority).toBeGreaterThanOrEqual(result[i - 1].priority);
    }
  });
});

// ─── createGeographicMessage() ───────────────────────────────────────────────

describe('GeographicGossip.createGeographicMessage()', () => {
  it('populates core fields from metadata', () => {
    const msg = GeographicGossip.createGeographicMessage({
      nodeId: 'n1',
      region: 'us-east',
      zone: 'us-east-1a',
    });
    expect(msg.nodeId).toBe('n1');
    expect(msg.region).toBe('us-east');
    expect(msg.zone).toBe('us-east-1a');
  });

  it('defaults networkTier to "edge" when not provided', () => {
    const msg = GeographicGossip.createGeographicMessage({ nodeId: 'n1', region: 'r', zone: 'z' });
    expect(msg.networkTier).toBe('edge');
  });

  it('defaults capabilities to empty string when not provided', () => {
    const msg = GeographicGossip.createGeographicMessage({ nodeId: 'n1', region: 'r', zone: 'z' });
    expect(msg.capabilities).toBe('');
  });

  it('defaults maxBandwidth to "0" when not provided', () => {
    const msg = GeographicGossip.createGeographicMessage({ nodeId: 'n1', region: 'r', zone: 'z' });
    expect(msg.maxBandwidth).toBe('0');
  });

  it('uses provided tag values when present', () => {
    const msg = GeographicGossip.createGeographicMessage({
      nodeId: 'n1',
      region: 'r',
      zone: 'z',
      tags: { networkTier: 'core', capabilities: 'gpu', maxBandwidth: '10000', coordinates: '51.5,0.1' },
    });
    expect(msg.networkTier).toBe('core');
    expect(msg.capabilities).toBe('gpu');
    expect(msg.maxBandwidth).toBe('10000');
    expect(msg.coordinates).toBe('51.5,0.1');
  });

  it('timestamp is a recent epoch ms value', () => {
    const before = Date.now();
    const msg = GeographicGossip.createGeographicMessage({ nodeId: 'n1', region: 'r', zone: 'z' });
    expect(msg.timestamp).toBeGreaterThanOrEqual(before);
    expect(msg.timestamp).toBeLessThanOrEqual(Date.now());
  });
});

// ─── compress / decompress ────────────────────────────────────────────────────

describe('GeographicGossip compress/decompress roundtrip', () => {
  const msgs: GeographicGossipMessage[] = [
    { nodeId: 'n1', region: 'us-east', zone: '1a', networkTier: 'core', capabilities: 'gpu', maxBandwidth: '1000', timestamp: 1000 },
    { nodeId: 'n2', region: 'us-east', zone: '1b', networkTier: 'edge', capabilities: '', maxBandwidth: '500', timestamp: 2000 },
    { nodeId: 'n3', region: 'eu-west', zone: '1a', networkTier: 'core', capabilities: '', maxBandwidth: '800', timestamp: 3000 },
  ];

  it('decompressed result has the same number of messages', () => {
    const compressed = GeographicGossip.compressGeographicData(msgs);
    const decompressed = GeographicGossip.decompressGeographicData(compressed);
    expect(decompressed.length).toBe(msgs.length);
  });

  it('preserves nodeId, region, zone after roundtrip', () => {
    const compressed = GeographicGossip.compressGeographicData(msgs);
    const decompressed = GeographicGossip.decompressGeographicData(compressed);
    const byId = new Map(decompressed.map(m => [m.nodeId, m]));
    expect(byId.get('n1')?.region).toBe('us-east');
    expect(byId.get('n3')?.zone).toBe('1a');
  });

  it('decompressGeographicData returns [] for invalid JSON', () => {
    expect(GeographicGossip.decompressGeographicData('garbage')).toEqual([]);
  });

  it('decompressGeographicData returns [] for empty string', () => {
    expect(GeographicGossip.decompressGeographicData('')).toEqual([]);
  });
});

// ─── calculateGossipFrequency() ──────────────────────────────────────────────

describe('GeographicGossip.calculateGossipFrequency()', () => {
  it('returns baseFrequency for same-region gossip', () => {
    expect(GeographicGossip.calculateGossipFrequency(100, 'us-east', 'us-east')).toBe(100);
  });

  it('returns baseFrequency / 2 for cross-region without distance map', () => {
    expect(GeographicGossip.calculateGossipFrequency(100, 'us-east', 'eu-west')).toBe(50);
  });

  it('uses the distance map to scale frequency when provided', () => {
    const distances = new Map([['us-east', new Map([['eu-west', 2000]])]]);
    const freq = GeographicGossip.calculateGossipFrequency(100, 'us-east', 'eu-west', distances);
    // distanceFactor = min(2000/1000, 5) = 2; result = 100/2 = 50
    expect(freq).toBe(50);
  });

  it('caps the reduction at 1/5 of baseFrequency for very large distances', () => {
    const distances = new Map([['us-east', new Map([['far-away', 9999]])]]);
    const freq = GeographicGossip.calculateGossipFrequency(100, 'us-east', 'far-away', distances);
    // distanceFactor capped at 5; min freq = 100/5 = 20
    expect(freq).toBe(20);
  });
});
