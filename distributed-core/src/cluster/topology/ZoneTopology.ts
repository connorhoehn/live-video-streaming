/**
 * ZoneTopology — single source of truth for zone-related queries in
 * multi-AZ deployments.
 *
 * Backed by:
 *  - The configured topology block (`BootstrapConfig.topology`), which is
 *    immutable for the lifetime of the node.
 *  - The live cluster membership (for healthy/degraded/down zone-state
 *    derivation).
 *
 * Subsequent multi-AZ phases (placement, quorum policies, replication
 * batching, bounded-staleness reads) consult this service rather than
 * reading `metadata.zone` from membership entries directly. That keeps
 * the configured-vs-alive distinction and the zone-state classification
 * rules in a single place.
 *
 * This class is purely additive — it does not modify membership state.
 * Single-AZ deployments still construct it with a `single-az` config and
 * receive sensible defaults (`getLocalZone() === 'default'`,
 * `isMultiAz() === false`).
 *
 * See `docs/specs/multi-az/phases/P1-topology-foundation.md` for the
 * full design.
 */

import { EventEmitter } from 'eventemitter3';
import type { ClusterManager } from '../ClusterManager';
import type { TopologyConfig } from '../../config/BootstrapConfig';
import type { MembershipEntry, NodeInfo } from '../types';

/**
 * Coarse-grained zone state derived from member statuses in the zone.
 *
 *  - `healthy`  — at least one ALIVE node in the zone
 *  - `degraded` — only SUSPECT nodes in the zone (no ALIVE nodes)
 *  - `down`     — all nodes are DEAD/LEAVING/DRAINING, or no nodes are
 *                 present at all
 */
export type ZoneState = 'healthy' | 'degraded' | 'down';

/**
 * Event payloads emitted by ZoneTopology.
 */
export interface ZoneTopologyEvents {
  'zone-state-changed': [{ zone: string; from: ZoneState; to: ZoneState }];
}

/**
 * Resolve the zone of a single membership entry. Prefers the first-class
 * `zone` field; falls back to `metadata.zone` for compatibility with
 * pre-P1 records.
 */
function entryZone(entry: NodeInfo | MembershipEntry): string | undefined {
  return (entry as { zone?: string }).zone ?? entry.metadata?.zone;
}

export class ZoneTopology extends EventEmitter<ZoneTopologyEvents> {
  private readonly localNodeId: string;
  private readonly config: TopologyConfig | undefined;
  private readonly cluster: ClusterManager;

  /**
   * Last known zone state, used to detect transitions and emit
   * `'zone-state-changed'` events. Keyed by zone name.
   */
  private readonly lastState: Map<string, ZoneState> = new Map();

  /**
   * Bound listener for `membership:updated` so we can detach cleanly.
   */
  private readonly _onMembershipUpdated: () => void;

  constructor(
    localNodeId: string,
    config: TopologyConfig | undefined,
    cluster: ClusterManager,
  ) {
    super();
    this.localNodeId = localNodeId;
    this.config = config;
    this.cluster = cluster;

    this._onMembershipUpdated = () => {
      this.recomputeAndEmit();
    };

    // Subscribe to membership updates so we can derive zone state changes.
    // `membership:updated` is emitted by ClusterManager whenever the
    // underlying MembershipTable changes.
    this.cluster.on('membership:updated', this._onMembershipUpdated);

    // Seed initial state so the first transition is detected correctly.
    for (const zone of this.getAllZones()) {
      this.lastState.set(zone, this.getZoneState(zone));
    }
  }

  /**
   * Detach listeners. Call this when the cluster is shutting down to
   * avoid leaking memory across test runs.
   */
  dispose(): void {
    this.cluster.removeListener('membership:updated', this._onMembershipUpdated);
    this.removeAllListeners();
  }

  /** Returns the local node's zone. Defaults to `'default'` for single-AZ. */
  getLocalZone(): string {
    return this.config?.localZone ?? 'default';
  }

  /**
   * Returns all configured zones (immutable for the node's lifetime).
   *
   * NOT the observed zones — this is the source-of-truth set for quorum
   * and validation. For "what zones do we currently see in the gossip
   * view?" iterate `getZoneFor(nodeId)` over alive members.
   */
  getAllZones(): string[] {
    if (this.config?.expectedZones && this.config.expectedZones.length > 0) {
      return [...this.config.expectedZones];
    }
    return [this.getLocalZone()];
  }

  /**
   * Returns the configured number of zones required for zone-quorum
   * decisions. Defaults to `floor(zones / 2) + 1` when not explicitly
   * configured.
   *
   * Phase 1 does NOT consult this anywhere — it's exposed for P3
   * (zone-aware quorum policies). Provided here so downstream code has
   * a stable API surface.
   */
  getMinZonesForQuorum(): number {
    const zones = this.getAllZones();
    return this.config?.minZonesForQuorum ?? Math.floor(zones.length / 2) + 1;
  }

  /**
   * Returns the zone of a given node, derived from the membership
   * record. Returns `null` if the node is unknown or its zone is unset.
   *
   * The local node is special-cased: it always returns the configured
   * `localZone`, even before its own gossip record lands in the
   * MembershipTable.
   */
  getZoneFor(nodeId: string): string | null {
    if (nodeId === this.localNodeId) {
      return this.getLocalZone();
    }
    const entry = this.cluster.membership.getMember(nodeId);
    if (!entry) return null;
    const zone = entryZone(entry);
    return zone ?? null;
  }

  /**
   * Returns all nodes currently associated with `zone`, regardless of
   * status. Callers that want only alive nodes should filter the result
   * via `cluster.membership.getMember(id)` and check status.
   */
  getNodesInZone(zone: string): string[] {
    const members = this.cluster.membership.getAllMembers();
    const result: string[] = [];
    for (const member of members) {
      if (entryZone(member) === zone) {
        result.push(member.id);
      }
    }
    // Include local node if it's in this zone and not already in the table.
    if (this.getLocalZone() === zone && !result.includes(this.localNodeId)) {
      result.push(this.localNodeId);
    }
    return result;
  }

  /**
   * Returns the current state of `zone`:
   *   - 'healthy'  — at least one ALIVE node in the zone
   *   - 'degraded' — only SUSPECT nodes in the zone (no ALIVE)
   *   - 'down'     — all nodes are DEAD or no nodes present
   */
  getZoneState(zone: string): ZoneState {
    const members = this.cluster.membership.getAllMembers();
    let hasAlive = false;
    let hasSuspect = false;
    let hasAny = false;

    for (const member of members) {
      if (entryZone(member) !== zone) continue;
      hasAny = true;
      if (member.status === 'ALIVE') {
        hasAlive = true;
      } else if (member.status === 'SUSPECT') {
        hasSuspect = true;
      }
    }

    // The local node may not yet be reflected in the membership table
    // (e.g., during early startup). Treat it as ALIVE in its own zone.
    if (this.getLocalZone() === zone) {
      hasAlive = true;
      hasAny = true;
    }

    if (!hasAny) return 'down';
    if (hasAlive) return 'healthy';
    if (hasSuspect) return 'degraded';
    return 'down';
  }

  /**
   * Returns the subset of configured zones currently classified as
   * `'healthy'`. Useful for placement strategies that want to skip
   * zones that are currently down.
   */
  getHealthyZones(): string[] {
    return this.getAllZones().filter((zone) => this.getZoneState(zone) === 'healthy');
  }

  /** True when topology mode is `'multi-az'`. */
  isMultiAz(): boolean {
    return this.config?.mode === 'multi-az';
  }

  /**
   * Recompute zone state for every configured zone and emit
   * `'zone-state-changed'` for any transitions. Called on every
   * membership update.
   */
  private recomputeAndEmit(): void {
    for (const zone of this.getAllZones()) {
      const next = this.getZoneState(zone);
      const prev = this.lastState.get(zone);
      if (prev !== next) {
        this.lastState.set(zone, next);
        if (prev !== undefined) {
          this.emit('zone-state-changed', { zone, from: prev, to: next });
        }
      }
    }
  }
}
