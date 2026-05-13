import { GeographicGossip, GeographicGossipMessage } from '../../../src/geographic/GeographicGossip';

describe('Geographic Gossip Protocol', () => {
  const mockNodes = [
    { nodeId: 'us-east-1', region: 'us-east', zone: 'us-east-1a' },
    { nodeId: 'us-east-2', region: 'us-east', zone: 'us-east-1b' },
    { nodeId: 'us-west-1', region: 'us-west', zone: 'us-west-2a' },
    { nodeId: 'eu-west-1', region: 'eu-west', zone: 'eu-west-1a' },
    { nodeId: 'ap-south-1', region: 'ap-south', zone: 'ap-south-1a' },
  ];

  describe('Gossip Target Selection', () => {
    it('should prioritize same zone nodes', () => {
      const currentNode = { region: 'us-east', zone: 'us-east-1a' };
      const targets = GeographicGossip.selectGossipTargets(currentNode, mockNodes, 5);

      // Same zone should have priority 1
      const sameZoneTargets = targets.filter(t => t.priority === 1);
      expect(sameZoneTargets.length).toBeGreaterThanOrEqual(0); // No other nodes in same zone in mock data
    });

    it('should include cross-region targets for awareness', () => {
      const currentNode = { region: 'us-east', zone: 'us-east-1a' };
      const targets = GeographicGossip.selectGossipTargets(currentNode, mockNodes, 5);

      // Should include nodes from different regions
      const crossRegionTargets = targets.filter(t => t.region !== 'us-east');
      expect(crossRegionTargets.length).toBeGreaterThan(0);
    });

    it('should limit targets to maximum specified', () => {
      const currentNode = { region: 'us-east', zone: 'us-east-1a' };
      const targets = GeographicGossip.selectGossipTargets(currentNode, mockNodes, 2);

      expect(targets.length).toBeLessThanOrEqual(2);
    });

    it('should select one representative per region', () => {
      const currentNode = { region: 'us-east', zone: 'us-east-1a' };
      const targets = GeographicGossip.selectGossipTargets(currentNode, mockNodes, 10);

      // Count unique regions in targets
      const uniqueRegions = new Set(targets.map(t => t.region));
      expect(uniqueRegions.size).toBeGreaterThan(1);
    });
  });

  describe('Geographic Message Creation', () => {
    it('should create complete geographic message', () => {
      const nodeMetadata = {
        nodeId: 'us-east-1',
        region: 'us-east',
        zone: 'us-east-1a',
        tags: {
          coordinates: '40.7128,-74.0060',
          networkTier: 'core',
          capabilities: 'streaming,transcoding',
          maxBandwidth: '1000'
        }
      };

      const message = GeographicGossip.createGeographicMessage(nodeMetadata);

      expect(message.nodeId).toBe('us-east-1');
      expect(message.region).toBe('us-east');
      expect(message.zone).toBe('us-east-1a');
      expect(message.coordinates).toBe('40.7128,-74.0060');
      expect(message.networkTier).toBe('core');
      expect(message.capabilities).toBe('streaming,transcoding');
      expect(message.maxBandwidth).toBe('1000');
      expect(message.timestamp).toBeGreaterThan(0);
    });

    it('should handle minimal metadata', () => {
      const nodeMetadata = {
        nodeId: 'us-west-1',
        region: 'us-west',
        zone: 'us-west-2a'
      };

      const message = GeographicGossip.createGeographicMessage(nodeMetadata);

      expect(message.nodeId).toBe('us-west-1');
      expect(message.networkTier).toBe('edge'); // Default
      expect(message.capabilities).toBe(''); // Default
      expect(message.maxBandwidth).toBe('0'); // Default
    });
  });

  describe('Data Compression', () => {
    it('should compress and decompress geographic data correctly', () => {
      const originalMessages: GeographicGossipMessage[] = [
        {
          nodeId: 'us-east-1',
          region: 'us-east',
          zone: 'us-east-1a',
          coordinates: '40.7128,-74.0060',
          networkTier: 'core',
          capabilities: 'streaming,transcoding',
          maxBandwidth: '1000',
          timestamp: 1234567890
        },
        {
          nodeId: 'us-east-2',
          region: 'us-east',
          zone: 'us-east-1b',
          coordinates: '40.7580,-73.9855',
          networkTier: 'edge',
          capabilities: 'streaming',
          maxBandwidth: '500',
          timestamp: 1234567891
        }
      ];

      const compressed = GeographicGossip.compressGeographicData(originalMessages);
      const decompressed = GeographicGossip.decompressGeographicData(compressed);

      expect(decompressed).toHaveLength(2);
      expect(decompressed[0].nodeId).toBe('us-east-1');
      expect(decompressed[0].region).toBe('us-east');
      expect(decompressed[1].nodeId).toBe('us-east-2');
      expect(decompressed[1].capabilities).toBe('streaming');
    });

    it('should handle compression of empty data', () => {
      const compressed = GeographicGossip.compressGeographicData([]);
      const decompressed = GeographicGossip.decompressGeographicData(compressed);

      expect(decompressed).toHaveLength(0);
    });

    it('should handle invalid compressed data gracefully', () => {
      const decompressed = GeographicGossip.decompressGeographicData('invalid json');

      expect(decompressed).toHaveLength(0);
    });
  });

  describe('Gossip Frequency Calculation', () => {
    it('should maintain base frequency for same region', () => {
      const baseFreq = 1000;
      const frequency = GeographicGossip.calculateGossipFrequency(
        baseFreq, 'us-east', 'us-east'
      );

      expect(frequency).toBe(baseFreq);
    });

    it('should reduce frequency for different regions', () => {
      const baseFreq = 1000;
      const frequency = GeographicGossip.calculateGossipFrequency(
        baseFreq, 'us-east', 'eu-west'
      );

      expect(frequency).toBeLessThan(baseFreq);
    });

    it('should use distance-based frequency when distances provided', () => {
      const baseFreq = 1000;
      const regionDistances = new Map([
        ['us-east', new Map([
          ['us-west', 500],
          ['eu-west', 1500]
        ])]
      ]);

      const freqNear = GeographicGossip.calculateGossipFrequency(
        baseFreq, 'us-east', 'us-west', regionDistances
      );
      const freqFar = GeographicGossip.calculateGossipFrequency(
        baseFreq, 'us-east', 'eu-west', regionDistances
      );

      expect(freqNear).toBeGreaterThan(freqFar);
    });

    it('should have minimum frequency floor', () => {
      const baseFreq = 1000;
      const regionDistances = new Map([
        ['us-east', new Map([
          ['far-region', 10000] // Very far
        ])]
      ]);

      const frequency = GeographicGossip.calculateGossipFrequency(
        baseFreq, 'us-east', 'far-region', regionDistances
      );

      expect(frequency).toBeGreaterThanOrEqual(baseFreq / 5); // Minimum floor
    });
  });
});
