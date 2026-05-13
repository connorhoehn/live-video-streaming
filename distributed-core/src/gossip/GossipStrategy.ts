import { randomUUID } from 'crypto';
import { Transport } from '../transport/Transport';
import { MembershipEntry, GossipMessage, NodeInfo } from '../cluster/types';
import { Message, MessageType } from '../types';
import { LifecycleAware } from '../common/LifecycleAware';
import type { ZoneTopology } from '../cluster/topology/ZoneTopology';
import type { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';

export interface GossipStrategyOptions {
  /**
   * Optional zone-topology reference. When provided AND the topology is in
   * multi-AZ mode, target selection becomes zone-stratified: at least
   * `crossZoneFanout` cross-zone targets are picked per round before
   * filling intra-zone slots. Bounds cluster-wide convergence at ~1
   * round across AZs regardless of cluster size.
   *
   * No effect in single-AZ mode (target selection stays random).
   */
  zoneTopology?: ZoneTopology;
  /**
   * Minimum cross-zone targets per gossip round. Defaults to 1.
   */
  crossZoneFanout?: number;
  /**
   * Optional metrics registry. When provided, emits:
   *   dcore_gossip_messages_sent_total — per successful send
   *   dcore_gossip_messages_dropped_total — per failed send
   *   dcore_gossip_messages_received_total — via recordReceive()
   */
  metrics?: MetricsRegistry;
}

export class GossipStrategy implements LifecycleAware {
  private _started = false;
  private readonly zoneTopology: ZoneTopology | null;
  private readonly crossZoneFanout: number;
  private readonly metrics: MetricsRegistry | null;

  /**
   * Round-robin pointer per cross-zone, used to deterministically rotate
   * which cross-zone peer is picked on each round. Prevents always
   * gossiping to the same peer in az-b while ignoring peers in az-c.
   */
  private readonly crossZoneCursors = new Map<string, number>();

  constructor(
    private localNodeId: string,
    private transport: Transport,
    private gossipInterval: number = 1000,
    private enableLogging: boolean = false,
    options?: GossipStrategyOptions,
  ) {
    this.zoneTopology = options?.zoneTopology ?? null;
    this.crossZoneFanout = options?.crossZoneFanout ?? 1;
    this.metrics = options?.metrics ?? null;
  }

  /** Call when a gossip message is received (from the transport receive handler). */
  recordReceive(): void {
    this.metrics?.counter('gossip_messages_received_total', {}, 'Total gossip messages received').inc();
  }

  isStarted(): boolean {
    return this._started;
  }

  async start(): Promise<void> {
    if (this._started) return;
    this._started = true;
  }

  async stop(): Promise<void> {
    if (!this._started) return;
    this._started = false;
  }

  /**
   * Send gossip message to target nodes
   */
  async sendGossip(targets: MembershipEntry[], data: NodeInfo | NodeInfo[]): Promise<void> {
    const gossipData: GossipMessage = {
      type: 'GOSSIP',
      ...(Array.isArray(data) 
        ? { membershipDiff: data }
        : { nodeInfo: data }
      )
    };

    const transportMessage: Message = {
      id: `gossip-${Date.now()}-${randomUUID()}`,
      type: MessageType.GOSSIP,
      data: gossipData,
      sender: { id: this.localNodeId, address: '', port: 0 },
      timestamp: Date.now()
    };

    const promises = targets.map(async target => {
      try {
        await this.transport.send(transportMessage, {
          id: target.id,
          address: target.metadata?.address || '',
          port: target.metadata?.port || 0
        });
        this.metrics?.counter('gossip_messages_sent_total', {}, 'Total gossip messages sent successfully').inc();
      } catch {
        // Silently fail for unreachable nodes.
        this.metrics?.counter('gossip_messages_dropped_total', {}, 'Total gossip messages dropped due to send failure').inc();
      }
    });

    await Promise.allSettled(promises);
  }

  /**
   * Select gossip targets.
   *
   * In single-AZ mode (or when no zone topology is wired), selection is
   * a uniform random sample of `count` ALIVE peers — existing behavior.
   *
   * In multi-AZ mode, selection is zone-stratified:
   *   1. Up to `crossZoneFanout` cross-zone peers are picked first, with
   *      a deterministic round-robin rotation per zone so cross-zone
   *      coverage rotates round-to-round (instead of always picking the
   *      same peer in each remote zone).
   *   2. Remaining slots are filled with random intra-zone peers.
   *
   * The total returned set is at most `count` peers. Cross-zone fanout
   * is capped at `count` to avoid producing more targets than requested.
   */
  selectGossipTargets(allNodes: MembershipEntry[], count = 3): MembershipEntry[] {
    const availableNodes = allNodes.filter(node =>
      node.id !== this.localNodeId &&
      node.status === 'ALIVE'
    );

    if (!this.zoneTopology || !this.zoneTopology.isMultiAz()) {
      const shuffled = [...availableNodes].sort(() => Math.random() - 0.5);
      return shuffled.slice(0, Math.min(count, shuffled.length));
    }

    return this.selectStratifiedTargets(availableNodes, count);
  }

  /**
   * Zone-stratified target selection. Picks at least one peer per remote
   * zone (rotated round-robin) before filling with random intra-zone
   * peers. See {@link selectGossipTargets} for the contract.
   */
  private selectStratifiedTargets(
    available: MembershipEntry[],
    count: number,
  ): MembershipEntry[] {
    const localZone = this.zoneTopology!.getLocalZone();

    // Bucket peers by zone.
    const byZone = new Map<string, MembershipEntry[]>();
    for (const peer of available) {
      const z = this.zoneTopology!.getZoneFor(peer.id) ?? localZone;
      let bucket = byZone.get(z);
      if (!bucket) {
        bucket = [];
        byZone.set(z, bucket);
      }
      bucket.push(peer);
    }

    const remoteZones = Array.from(byZone.keys()).filter((z) => z !== localZone);
    const intraZone = byZone.get(localZone) ?? [];

    const result: MembershipEntry[] = [];
    const seen = new Set<string>();

    // Cap cross-zone slots: never exceed `count` total.
    const crossZoneSlots = Math.min(this.crossZoneFanout, count);

    // Pick one per remote zone in deterministic order, up to crossZoneSlots.
    let crossZonePicked = 0;
    for (const zone of remoteZones) {
      if (crossZonePicked >= crossZoneSlots) break;
      const bucket = byZone.get(zone)!;
      if (bucket.length === 0) continue;
      const cursor = this.crossZoneCursors.get(zone) ?? 0;
      const peer = bucket[cursor % bucket.length]!;
      this.crossZoneCursors.set(zone, cursor + 1);
      if (!seen.has(peer.id)) {
        seen.add(peer.id);
        result.push(peer);
        crossZonePicked++;
      }
    }

    // Fill remaining slots with intra-zone peers (random).
    const intraShuffled = [...intraZone].sort(() => Math.random() - 0.5);
    for (const peer of intraShuffled) {
      if (result.length >= count) break;
      if (seen.has(peer.id)) continue;
      seen.add(peer.id);
      result.push(peer);
    }

    // If we still have slots, fill with additional cross-zone peers (round-robin).
    if (result.length < count) {
      for (const zone of remoteZones) {
        if (result.length >= count) break;
        const bucket = byZone.get(zone)!;
        for (const peer of bucket) {
          if (result.length >= count) break;
          if (seen.has(peer.id)) continue;
          seen.add(peer.id);
          result.push(peer);
        }
      }
    }

    return result;
  }

  /**
   * Send periodic gossip with membership updates
   */
  async sendPeriodicGossip(
    membership: MembershipEntry[], 
    recentUpdates: NodeInfo[]
  ): Promise<void> {
    const targets = this.selectGossipTargets(membership);
    
    if (targets.length === 0) {
      return;
    }

    // Send recent updates if any, otherwise send random member info
    const gossipData = recentUpdates.length > 0 
      ? recentUpdates 
      : this.selectRandomMemberInfo(membership);

    await this.sendGossip(targets, gossipData);
  }

  /**
   * Select random member info for gossip
   */
  private selectRandomMemberInfo(membership: MembershipEntry[]): NodeInfo {
    const aliveMembers = membership.filter(m => m.status === 'ALIVE');
    if (aliveMembers.length === 0) {
      throw new Error('No alive members to gossip about');
    }
    
    const randomIndex = Math.floor(Math.random() * aliveMembers.length);
    const selected = aliveMembers[randomIndex]!;

    return {
      id: selected.id,
      status: selected.status,
      lastSeen: selected.lastSeen,
      version: selected.version,
      metadata: selected.metadata
    };
  }
}
