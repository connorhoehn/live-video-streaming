import { MembershipEntry } from "../cluster/types";

export interface VirtualNode {
  nodeId: string;
  hash: number;
  replica: number;
}

export class ConsistentHashRing {
  private ring: VirtualNode[] = [];
  private virtualNodesPerNode: number;
  // Per-key hash cache. Hashing each ring key is deterministic, so caching the
  // result amortises the SHA-256 cost across repeated `getNode` / `getNodes`
  // calls for the same key (which is the common access pattern in routing).
  private hashCache: Map<string, number> = new Map();

  constructor(virtualNodesPerNode = 100) {
    this.virtualNodesPerNode = virtualNodesPerNode;
  }

  /**
   * Add node to the hash ring with virtual nodes
   */
  addNode(nodeId: string): void {
    for (let i = 0; i < this.virtualNodesPerNode; i++) {
      const virtualNodeKey = `${nodeId}:${i}`;
      const hash = this.hash(virtualNodeKey);
      
      this.ring.push({
        nodeId,
        hash,
        replica: i
      });
    }
    
    // Keep ring sorted by hash
    this.ring.sort((a, b) => a.hash - b.hash);
  }

  /**
   * Remove node from the hash ring
   */
  removeNode(nodeId: string): void {
    this.ring = this.ring.filter(vnode => vnode.nodeId !== nodeId);
  }

  /**
   * Clear the per-key hash cache. Exposed for tests and rebuild flows; the
   * hash function itself is pure, so dropping the cache is always safe.
   */
  clearHashCache(): void {
    this.hashCache.clear();
  }

  /**
   * Find the node responsible for a given key
   */
  getNode(key: string): string | null {
    if (this.ring.length === 0) {
      return null;
    }

    const keyHash = this.hash(key);
    
    // Find first node with hash >= keyHash
    for (const vnode of this.ring) {
      if (vnode.hash >= keyHash) {
        return vnode.nodeId;
      }
    }
    
    // Wrap around to first node
    return this.ring[0]!.nodeId;
  }

  /**
   * Get N nodes responsible for a key (for replication)
   */
  getNodes(key: string, count: number): string[] {
    if (this.ring.length === 0 || count <= 0) {
      return [];
    }

    const keyHash = this.hash(key);
    const result: string[] = [];
    const seen = new Set<string>();
    
    // Find starting position
    let startIndex = 0;
    for (let i = 0; i < this.ring.length; i++) {
      if (this.ring[i]!.hash >= keyHash) {
        startIndex = i;
        break;
      }
    }

    // Collect unique nodes
    for (let i = 0; i < this.ring.length && result.length < count; i++) {
      const index = (startIndex + i) % this.ring.length;
      const nodeId = this.ring[index]!.nodeId;
      
      if (!seen.has(nodeId)) {
        seen.add(nodeId);
        result.push(nodeId);
      }
    }

    return result;
  }

  /**
   * Rebuild ring from membership table
   */
  rebuild(members: MembershipEntry[]): void {
    this.ring = [];
    
    for (const member of members) {
      if (member.status === 'ALIVE') {
        this.addNode(member.id);
      }
    }
  }

  /**
   * Get all nodes in the ring
   */
  getAllNodes(): string[] {
    const uniqueNodes = new Set(this.ring.map(vnode => vnode.nodeId));
    return Array.from(uniqueNodes);
  }

  /**
   * Get ring statistics
   */
  getStats(): { totalVirtualNodes: number; uniqueNodes: number; averageVirtualNodes: number } {
    const uniqueNodes = new Set(this.ring.map(vnode => vnode.nodeId));
    return {
      totalVirtualNodes: this.ring.length,
      uniqueNodes: uniqueNodes.size,
      averageVirtualNodes: uniqueNodes.size > 0 ? this.ring.length / uniqueNodes.size : 0
    };
  }

  /**
   * Hash function for consistent hashing.
   *
   * Uses SHA-256 (a FIPS 140-approved digest). The previous implementation
   * used MD5, which is not FIPS-compliant and trips compliance scans even
   * though it is only used here for non-cryptographic distribution. We slice
   * the digest to the same byte width consumed downstream (the first 4 bytes
   * / 8 hex chars, parsed as an unsigned 32-bit integer) so the ring shape
   * and `getNode` / `getNodes` semantics are preserved within a single run.
   *
   * BREAKING (cross-version): switching from MD5 to SHA-256 reshuffles the
   * key-to-virtual-node mapping. Two deployments running different versions
   * of this class will assign the same key to different nodes. This is a
   * wire-protocol-breaking change for any consumer that relies on stable
   * `HashPlacement` decisions across library versions; see CHANGELOG.md
   * (Unreleased → "Changed (breaking)") for guidance.
   *
   * Results are cached per key — the digest is deterministic, so a single
   * compute amortises across repeated lookups for hot keys.
   */
  private hash(key: string): number {
    const cached = this.hashCache.get(key);
    if (cached !== undefined) {
      return cached;
    }

    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy-load crypto for hashing
    const crypto = require('crypto');
    const digest = crypto.createHash('sha256').update(key).digest('hex');

    // Take the same byte width the previous (MD5-based) implementation
    // consumed: the first 8 hex chars (4 bytes), parsed as a 32-bit integer.
    const hashValue = parseInt(digest.substring(0, 8), 16);
    const result = Math.abs(hashValue);

    this.hashCache.set(key, result);
    return result;
  }
}
