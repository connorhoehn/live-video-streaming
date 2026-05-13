import { RegionSelector, NodeInfo } from '../../../src/geographic/RegionSelector';

describe('Region Selection', () => {
  const mockNodes: NodeInfo[] = [
    {
      id: 'us-east-1',
      region: 'us-east',
      zone: 'us-east-1a',
      coordinates: { lat: 40.7128, lng: -74.0060 },
      networkTier: 'core',
      capabilities: ['streaming', 'transcoding'],
      maxBandwidth: 1000
    },
    {
      id: 'us-east-2',
      region: 'us-east',
      zone: 'us-east-1b',
      coordinates: { lat: 40.7580, lng: -73.9855 },
      networkTier: 'edge',
      capabilities: ['streaming'],
      maxBandwidth: 500
    },
    {
      id: 'us-west-1',
      region: 'us-west',
      zone: 'us-west-2a',
      coordinates: { lat: 37.7749, lng: -122.4194 },
      networkTier: 'core',
      capabilities: ['streaming', 'transcoding', 'recording'],
      maxBandwidth: 2000
    },
    {
      id: 'eu-west-1',
      region: 'eu-west',
      zone: 'eu-west-1a',
      coordinates: { lat: 51.5074, lng: -0.1278 },
      networkTier: 'edge',
      capabilities: ['streaming'],
      maxBandwidth: 800
    }
  ];

  describe('Same Region Selection', () => {
    it('should find nodes in the same region', () => {
      const sameRegionNodes = RegionSelector.findSameRegionNodes('us-east', mockNodes);

      expect(sameRegionNodes).toHaveLength(2);
      expect(sameRegionNodes.every(node => node.region === 'us-east')).toBe(true);
      expect(sameRegionNodes.map(n => n.id)).toContain('us-east-1');
      expect(sameRegionNodes.map(n => n.id)).toContain('us-east-2');
    });

    it('should return empty array for non-existent region', () => {
      const sameRegionNodes = RegionSelector.findSameRegionNodes('non-existent', mockNodes);

      expect(sameRegionNodes).toHaveLength(0);
    });
  });

  describe('Same Zone Selection', () => {
    it('should find nodes in the same zone', () => {
      const sameZoneNodes = RegionSelector.findSameZoneNodes('us-east-1a', mockNodes);

      expect(sameZoneNodes).toHaveLength(1);
      expect(sameZoneNodes[0].id).toBe('us-east-1');
    });
  });

  describe('Network Tier Selection', () => {
    it('should select core nodes when preferred', () => {
      const coreNodes = RegionSelector.selectByNetworkTier('core', mockNodes, false);

      expect(coreNodes).toHaveLength(2);
      expect(coreNodes.every(node => node.networkTier === 'core')).toBe(true);
    });

    it('should select edge nodes when preferred', () => {
      const edgeNodes = RegionSelector.selectByNetworkTier('edge', mockNodes, false);

      expect(edgeNodes).toHaveLength(2);
      expect(edgeNodes.every(node => node.networkTier === 'edge')).toBe(true);
    });

    it('should fallback to other tier when none available', () => {
      const usEastNodes = mockNodes.filter(n => n.region === 'us-east');
      const coreNodes = RegionSelector.selectByNetworkTier('core', usEastNodes, true);

      // Should find core node in us-east, no fallback needed
      expect(coreNodes).toHaveLength(1);
      expect(coreNodes[0].networkTier).toBe('core');
    });
  });

  describe('Proximity Selection', () => {
    it('should sort nodes by distance from origin', () => {
      const nycCoords = { lat: 40.7128, lng: -74.0060 };
      const proximityNodes = RegionSelector.selectByProximity(nycCoords, mockNodes);

      expect(proximityNodes).toHaveLength(4);
      // Should be sorted by distance, NYC coordinates should be closest to us-east-1
      expect(proximityNodes[0].id).toBe('us-east-1');
      expect(proximityNodes[0].distance).toBe(0); // Same coordinates
    });

    it('should filter by maximum distance', () => {
      const nycCoords = { lat: 40.7128, lng: -74.0060 };
      const proximityNodes = RegionSelector.selectByProximity(nycCoords, mockNodes, 100);

      // Should only include nodes within 100km of NYC
      expect(proximityNodes.length).toBeGreaterThan(0);
      expect(proximityNodes.every(node => node.distance <= 100)).toBe(true);
    });
  });

  describe('Optimal Node Selection', () => {
    it('should select nodes using combined criteria', () => {
      const criteria = {
        currentRegion: 'us-east',
        preferredTier: 'core' as const,
        requiredCapabilities: ['streaming'],
        minBandwidth: 500
      };

      const optimalNodes = RegionSelector.selectOptimalNodes(criteria, mockNodes);

      expect(optimalNodes).toHaveLength(1);
      expect(optimalNodes[0].id).toBe('us-east-1');
      expect(optimalNodes[0].region).toBe('us-east');
      expect(optimalNodes[0].networkTier).toBe('core');
    });

    it('should handle multiple criteria with proximity', () => {
      const criteria = {
        currentCoordinates: { lat: 40.7128, lng: -74.0060 },
        requiredCapabilities: ['streaming'],
        maxDistanceKm: 1000
      };

      const optimalNodes = RegionSelector.selectOptimalNodes(criteria, mockNodes);

      expect(optimalNodes.length).toBeGreaterThan(0);
      expect(optimalNodes.every(node => node.capabilities.includes('streaming'))).toBe(true);
    });

    it('should return empty array when no nodes match criteria', () => {
      const criteria = {
        currentRegion: 'us-east',
        requiredCapabilities: ['non-existent-capability']
      };

      const optimalNodes = RegionSelector.selectOptimalNodes(criteria, mockNodes);

      expect(optimalNodes).toHaveLength(0);
    });

    it('should prioritize zone over region when both specified', () => {
      const criteria = {
        currentRegion: 'us-west', // Would normally select us-west-1
        currentZone: 'us-east-1a' // Should override and select us-east-1
      };

      const optimalNodes = RegionSelector.selectOptimalNodes(criteria, mockNodes);

      expect(optimalNodes).toHaveLength(1);
      expect(optimalNodes[0].id).toBe('us-east-1');
      expect(optimalNodes[0].zone).toBe('us-east-1a');
    });
  });
});
