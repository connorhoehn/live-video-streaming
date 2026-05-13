/**
 * Region-based node selection utilities
 */

import { calculateDistance, Coordinates } from './distance';

export interface NodeInfo {
  id: string;
  region: string;
  zone: string;
  coordinates?: Coordinates;
  networkTier: 'core' | 'edge';
  capabilities: string[];
  maxBandwidth: number;
}

/**
 * Select nodes based on geographic criteria
 */
export class RegionSelector {
  /**
   * Find nodes in the same region
   */
  static findSameRegionNodes(currentRegion: string, allNodes: NodeInfo[]): NodeInfo[] {
    return allNodes.filter(node => node.region === currentRegion);
  }

  /**
   * Find nodes in the same zone
   */
  static findSameZoneNodes(currentZone: string, allNodes: NodeInfo[]): NodeInfo[] {
    return allNodes.filter(node => node.zone === currentZone);
  }

  /**
   * Select nodes by network tier preference
   */
  static selectByNetworkTier(
    preferredTier: 'core' | 'edge',
    allNodes: NodeInfo[],
    fallbackToOther = true
  ): NodeInfo[] {
    const preferredNodes = allNodes.filter(node => node.networkTier === preferredTier);

    if (preferredNodes.length > 0 || !fallbackToOther) {
      return preferredNodes;
    }

    // Fallback to other tier if none found
    const otherTier = preferredTier === 'core' ? 'edge' : 'core';
    return allNodes.filter(node => node.networkTier === otherTier);
  }

  /**
   * Select nodes by proximity using coordinates
   */
  static selectByProximity(
    originCoordinates: Coordinates,
    allNodes: NodeInfo[],
    maxDistanceKm?: number
  ): Array<NodeInfo & { distance: number }> {
    const nodesWithDistance = allNodes
      .filter(node => node.coordinates)
      .map(node => ({
        ...node,
        distance: calculateDistance(originCoordinates, node.coordinates!)
      }))
      .sort((a, b) => a.distance - b.distance);

    if (maxDistanceKm) {
      return nodesWithDistance.filter(node => node.distance <= maxDistanceKm);
    }

    return nodesWithDistance;
  }

  /**
   * Select optimal nodes using combined criteria
   */
  static selectOptimalNodes(
    criteria: {
      currentRegion?: string;
      currentZone?: string;
      currentCoordinates?: Coordinates;
      preferredTier?: 'core' | 'edge';
      maxDistanceKm?: number;
      requiredCapabilities?: string[];
      minBandwidth?: number;
    },
    allNodes: NodeInfo[]
  ): NodeInfo[] {
    let candidates = [...allNodes];

    // If both region and zone are specified, prioritize zone
    if (criteria.currentZone) {
      const sameZoneNodes = this.findSameZoneNodes(criteria.currentZone, candidates);
      if (sameZoneNodes.length > 0) {
        candidates = sameZoneNodes;
      }
    } else if (criteria.currentRegion) {
      // Only filter by region if zone is not specified
      const sameRegionNodes = this.findSameRegionNodes(criteria.currentRegion, candidates);
      if (sameRegionNodes.length > 0) {
        candidates = sameRegionNodes;
      }
    }

    // Filter by capabilities
    if (criteria.requiredCapabilities && criteria.requiredCapabilities.length > 0) {
      candidates = candidates.filter(node =>
        criteria.requiredCapabilities!.every(cap => node.capabilities.includes(cap))
      );
    }

    // Filter by bandwidth
    if (criteria.minBandwidth) {
      candidates = candidates.filter(node => node.maxBandwidth >= criteria.minBandwidth!);
    }

    // Apply network tier preference
    if (criteria.preferredTier) {
      const tierFiltered = this.selectByNetworkTier(criteria.preferredTier, candidates, true);
      if (tierFiltered.length > 0) {
        candidates = tierFiltered;
      }
    }

    // Apply proximity filtering if coordinates provided
    if (criteria.currentCoordinates) {
      const proximityFiltered = this.selectByProximity(
        criteria.currentCoordinates,
        candidates,
        criteria.maxDistanceKm
      );
      return proximityFiltered;
    }

    return candidates;
  }
}
