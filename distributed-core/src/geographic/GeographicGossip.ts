/**
 * Geographic extensions for gossip protocol
 */

export interface GeographicGossipMessage {
  nodeId: string;
  region: string;
  zone: string;
  coordinates?: string;
  networkTier: string;
  capabilities: string;
  maxBandwidth: string;
  timestamp: number;
}

export interface GossipTarget {
  nodeId: string;
  region: string;
  priority: number;
}

/**
 * Geographic gossip optimization utilities
 */
export class GeographicGossip {
  /**
   * Determine gossip targets based on geographic criteria
   */
  static selectGossipTargets(
    currentNode: { region: string; zone: string },
    allNodes: Array<{ nodeId: string; region: string; zone: string }>,
    maxTargets = 3
  ): GossipTarget[] {
    const targets: GossipTarget[] = [];

    // Priority 1: Same zone nodes
    const sameZoneNodes = allNodes.filter(node =>
      node.zone === currentNode.zone && node.nodeId !== currentNode.region
    );

    sameZoneNodes.forEach(node => {
      targets.push({ nodeId: node.nodeId, region: node.region, priority: 1 });
    });

    // Priority 2: Same region, different zone
    const sameRegionNodes = allNodes.filter(node =>
      node.region === currentNode.region &&
      node.zone !== currentNode.zone
    );

    sameRegionNodes.forEach(node => {
      targets.push({ nodeId: node.nodeId, region: node.region, priority: 2 });
    });

    // Priority 3: Different regions (for cross-region awareness)
    const differentRegionNodes = allNodes.filter(node =>
      node.region !== currentNode.region
    );

    // Select representative nodes from each region
    const regionRepresentatives = new Map<string, any>();
    differentRegionNodes.forEach(node => {
      if (!regionRepresentatives.has(node.region)) {
        regionRepresentatives.set(node.region, node);
      }
    });

    Array.from(regionRepresentatives.values()).forEach(node => {
      targets.push({ nodeId: node.nodeId, region: node.region, priority: 3 });
    });

    // Sort by priority and limit
    return targets
      .sort((a, b) => a.priority - b.priority)
      .slice(0, maxTargets);
  }

  /**
   * Create geographic gossip message
   */
  static createGeographicMessage(nodeMetadata: {
    nodeId: string;
    region: string;
    zone: string;
    tags?: {
      coordinates?: string;
      networkTier?: string;
      capabilities?: string;
      maxBandwidth?: string;
    };
  }): GeographicGossipMessage {
    return {
      nodeId: nodeMetadata.nodeId,
      region: nodeMetadata.region,
      zone: nodeMetadata.zone,
      coordinates: nodeMetadata.tags?.coordinates,
      networkTier: nodeMetadata.tags?.networkTier || 'edge',
      capabilities: nodeMetadata.tags?.capabilities || '',
      maxBandwidth: nodeMetadata.tags?.maxBandwidth || '0',
      timestamp: Date.now()
    };
  }

  /**
   * Compress geographic data for efficient transmission
   */
  static compressGeographicData(messages: GeographicGossipMessage[]): string {
    // Simple compression: group by region
    const regionGroups = new Map<string, GeographicGossipMessage[]>();

    messages.forEach(msg => {
      if (!regionGroups.has(msg.region)) {
        regionGroups.set(msg.region, []);
      }
      regionGroups.get(msg.region)!.push(msg);
    });

    const compressed = {
      regions: Array.from(regionGroups.entries()).map(([region, nodes]) => ({
        region,
        count: nodes.length,
        nodes: nodes.map(n => ({
          id: n.nodeId,
          z: n.zone,
          c: n.coordinates,
          t: n.networkTier,
          cap: n.capabilities,
          bw: n.maxBandwidth,
          ts: n.timestamp
        }))
      }))
    };

    return JSON.stringify(compressed);
  }

  /**
   * Decompress geographic data
   */
  static decompressGeographicData(compressedData: string): GeographicGossipMessage[] {
    try {
      const data = JSON.parse(compressedData);
      const messages: GeographicGossipMessage[] = [];

      interface CompressedNode { id: string; z: string; c: string; t: string; cap: string; bw: string; ts: number }
      interface CompressedRegion { region: string; nodes: CompressedNode[] }
      (data.regions as CompressedRegion[]).forEach((regionData) => {
        regionData.nodes.forEach((node) => {
          messages.push({
            nodeId: node.id,
            region: regionData.region,
            zone: node.z,
            coordinates: node.c,
            networkTier: node.t,
            capabilities: node.cap,
            maxBandwidth: node.bw,
            timestamp: node.ts
          });
        });
      });

      return messages;
       
    } catch (_error: unknown) {
      return [];
    }
  }

  /**
   * Calculate geographic gossip frequency based on distance
   */
  static calculateGossipFrequency(
    baseFrequency: number,
    currentRegion: string,
    targetRegion: string,
    regionDistances?: Map<string, Map<string, number>>
  ): number {
    // Same region: higher frequency
    if (currentRegion === targetRegion) {
      return baseFrequency;
    }

    // Different regions: lower frequency based on distance
    if (regionDistances?.has(currentRegion)) {
      const distances = regionDistances.get(currentRegion)!;
      const distance = distances.get(targetRegion) || 1000; // Default distance

      // Reduce frequency based on distance (simplified)
      const distanceFactor = Math.min(distance / 1000, 5); // Cap at 5x reduction
      return Math.max(baseFrequency / distanceFactor, baseFrequency / 5);
    }

    // Default: reduce frequency for cross-region
    return baseFrequency / 2;
  }
}
