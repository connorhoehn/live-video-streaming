# Phase 1 — Topology Foundation

## Goal

Establish zone as a first-class identity and provide a single service (`ZoneTopology`) that all subsequent phases consult. Threading zone metadata into the bootstrap config, cluster manager, membership records, and the test harness so subsequent phases have a clean substrate. **No behavior changes** — this phase is pure additive plumbing.

## Why this phase first

P2 (resilience), P3 (placement), P4 (replication policies), and P5 (bounded-staleness reads) all need to ask "what zone is node X in?" or "what zones does the cluster span?". Without a canonical zone source, each subsystem will invent its own zone-grouping helper, and they'll drift. P1 establishes the substrate and the convention.

## Required reading

1. `docs/specs/multi-az/00-system-context.md` — the architecture map
2. `docs/specs/multi-az/02-design.md` — full design rationale, especially §4.1 (NodeId and bootstrap)
3. `src/types.ts` — current `NodeId` and `NodeInfo`
4. `src/config/BootstrapConfig.ts` — current bootstrap surface
5. `src/cluster/ClusterManager.ts` — constructor, `getMembership`, `getLocalNodeInfo`
6. `test/harnesses/raft-cluster-harness.ts` — current harness shape

## Files to add or modify

### New files

- `src/cluster/topology/ZoneTopology.ts` — the new service
- `src/cluster/topology/index.ts` — barrel export (add new entries)
- `test/unit/cluster/topology/ZoneTopology.unit.test.ts` — unit tests
- `test/integration/cluster/topology/topology-foundation.integration.test.ts` — wiring tests

### Modified files

- `src/config/BootstrapConfig.ts` — add `topology` block with validation
- `src/types.ts` — add `zone?: string` to `NodeId` (optional for backwards compat)
- `src/cluster/ClusterManager.ts` — accept zone in constructor, thread into membership records, expose `getZone()`
- `src/cluster/types.ts` — add `zone?: string` to `MembershipEntry` / `NodeInfo`
- `src/index.ts` — re-export `ZoneTopology`
- `test/harnesses/raft-cluster-harness.ts` — accept topology layout, route nodes to zones

## API additions (concrete TypeScript)

### BootstrapConfig.topology

```ts
// src/config/BootstrapConfig.ts
export interface TopologyConfig {
  /**
   * Topology mode. Single-AZ is the default — no behavior changes from
   * pre-multi-AZ versions. Multi-AZ enables zone validation and unlocks
   * downstream phases (placement, quorum policies, etc.).
   */
  mode: 'single-az' | 'multi-az';

  /**
   * The zone this node belongs to. Required when mode === 'multi-az'.
   * Single-AZ deployments may omit; defaults to 'default'.
   */
  localZone?: string;

  /**
   * The complete set of zones the cluster spans. Required when
   * mode === 'multi-az'. Used to validate inbound membership updates
   * and to size zone-quorum decisions.
   */
  expectedZones?: string[];

  /**
   * Minimum number of zones that must be represented in a zone-quorum
   * decision. Defaults to floor(expectedZones.length / 2) + 1.
   */
  minZonesForQuorum?: number;

  /**
   * If true, accept membership updates from zones not in expectedZones
   * (logged as warnings). Useful during rolling deploys that change
   * the zone set. Defaults to false.
   */
  allowExtraZones?: boolean;
}

// Add to BootstrapConfig constructor:
// new BootstrapConfig(seedNodes, ..., { topology?: TopologyConfig })
```

Validation rules (enforced in `BootstrapConfig` constructor):
- If `mode === 'multi-az'`: `localZone` is required (throw)
- If `mode === 'multi-az'`: `expectedZones` is required and `localZone` must appear in it (throw)
- If `mode === 'multi-az'`: reject `expectedZones.length < 2` (multi-AZ with 1 zone is nonsense — throw)
- If `expectedZones.length === 2` in multi-AZ mode: warn loudly (2-AZ has no safe quorum story)
- `minZonesForQuorum` defaults to `Math.floor(expectedZones.length / 2) + 1`; must be `>= 1` and `<= expectedZones.length`

### ZoneTopology service

```ts
// src/cluster/topology/ZoneTopology.ts
import { EventEmitter } from 'eventemitter3';
import type { ClusterManager } from '../ClusterManager';
import type { TopologyConfig } from '../../config/BootstrapConfig';

export type ZoneState = 'healthy' | 'degraded' | 'down';

export interface ZoneTopologyEvents {
  'zone-state-changed': [{ zone: string; from: ZoneState; to: ZoneState }];
}

/**
 * Single source of truth for zone-related queries.
 *
 * Backed by the configured topology (immutable per node lifetime) and the
 * live cluster membership (for healthy/degraded/down state derivation).
 *
 * NEVER consult ClusterManager.getMembership() directly for zone queries —
 * use this service. It encapsulates the configured-vs-alive distinction
 * and the zone-state classification rules in one place.
 */
export class ZoneTopology extends EventEmitter<ZoneTopologyEvents> {
  constructor(
    private readonly localNodeId: string,
    private readonly config: TopologyConfig,
    private readonly cluster: ClusterManager,
  ) {
    super();
    // Subscribe to membership updates and recompute zone state on change.
    // Emit 'zone-state-changed' on transitions.
  }

  /** Returns the local node's zone. */
  getLocalZone(): string {
    return this.config.localZone ?? 'default';
  }

  /**
   * Returns all configured zones (immutable). NOT the observed zones —
   * this is the source-of-truth set for quorum and validation.
   */
  getAllZones(): string[] {
    return this.config.expectedZones ?? [this.getLocalZone()];
  }

  /**
   * Returns the configured number of zones required for zone-quorum
   * decisions.
   */
  getMinZonesForQuorum(): number {
    return this.config.minZonesForQuorum ??
      Math.floor(this.getAllZones().length / 2) + 1;
  }

  /**
   * Returns the zone of a given node, derived from membership records.
   * Returns null if the node is unknown or its zone is unset.
   */
  getZoneFor(nodeId: string): string | null { ... }

  /**
   * Returns all nodes currently in `zone` (any status). For ALIVE-only,
   * filter the result.
   */
  getNodesInZone(zone: string): string[] { ... }

  /**
   * Returns the current state of `zone`:
   *   - 'healthy'  — at least one ALIVE node in the zone
   *   - 'degraded' — only SUSPECT nodes in the zone
   *   - 'down'     — all nodes in the zone are DEAD or no nodes are present
   */
  getZoneState(zone: string): ZoneState { ... }

  /** Returns zones currently classified 'healthy'. */
  getHealthyZones(): string[] { ... }

  /** True when topology mode is 'multi-az'. */
  isMultiAz(): boolean {
    return this.config.mode === 'multi-az';
  }
}
```

### ClusterManager wiring

`ClusterManager` constructor signature — promote zone:

```ts
constructor(
  localNodeId: string,
  transport: Transport,
  config: BootstrapConfig,
  virtualNodesPerNode = 100,
  // BEFORE: nodeMetadata: { region?, zone?, role?, tags? }
  // AFTER:  nodeMetadata receives zone implicitly from config.topology.localZone
  nodeMetadata: { region?: string; role?: string; tags?: Record<string, string> } = {},
  lifecycleConfig?: { ... },
)
```

The cluster manager reads `config.topology.localZone` and stamps it on every gossip message it sends. Inbound membership updates are validated:
- If `config.topology.mode === 'multi-az'`:
  - If incoming `zone` is missing: drop the update, log warning
  - If incoming `zone` not in `expectedZones` and `!allowExtraZones`: drop, log warning
  - Otherwise: accept

Add a public method `getZone(): string` that returns the local zone.

### Test harness extension

```ts
// test/harnesses/raft-cluster-harness.ts
export interface RaftClusterHarnessOptions {
  // ... existing fields
  /**
   * Topology layout — maps node index to zone.
   * E.g., for 3+3+3: { 0:'az-a', 1:'az-a', 2:'az-a', 3:'az-b', ... }
   * Or shorthand: { 'az-a': [0,1,2], 'az-b': [3,4,5], 'az-c': [6,7,8] }
   */
  topology?:
    | Record<number, string>
    | Record<string, number[]>;
}
```

When `topology` is set, the harness:
1. Configures each node's `BootstrapConfig.topology` with `mode: 'multi-az'`
2. Sets each node's `localZone` according to the layout
3. Sets `expectedZones` to the union of all zones in the layout
4. Wires `ZoneTopology` into each node's stack (the harness should expose `node.zoneTopology` on `RaftTestNode`)

Backward compat: if `topology` is omitted, harness behavior is unchanged (single-AZ default).

## Behavior changes

**None** — every change is additive. Existing tests must continue passing. The new APIs are opt-in via `topology.mode === 'multi-az'`.

## Test plan

### Unit tests

`test/unit/cluster/topology/ZoneTopology.unit.test.ts`:

1. `getLocalZone()` returns config value
2. `getAllZones()` returns expected zones, in order
3. `getMinZonesForQuorum()` defaults correctly: 3 zones → 2, 5 zones → 3
4. `getZoneFor(nodeId)`: known node returns zone, unknown returns null
5. `getNodesInZone(zone)`: filters by zone, includes all statuses
6. `getZoneState(zone)`:
   - all ALIVE → healthy
   - mix of ALIVE + SUSPECT → healthy
   - only SUSPECT → degraded
   - all DEAD → down
   - empty → down
7. `'zone-state-changed'` event fires when state transitions

`test/unit/config/BootstrapConfig.topology.unit.test.ts`:

1. `mode: 'single-az'` accepts no other topology config
2. `mode: 'multi-az'` requires `localZone` (throws)
3. `mode: 'multi-az'` requires `expectedZones` (throws)
4. `mode: 'multi-az'` rejects `localZone` not in `expectedZones` (throws)
5. `mode: 'multi-az'` warns on `expectedZones.length === 2`
6. `minZonesForQuorum` validation: `>= 1` and `<= expectedZones.length`
7. `allowExtraZones` defaults to `false`

### Integration tests

`test/integration/cluster/topology/topology-foundation.integration.test.ts`:

1. **3-AZ cluster bring-up**: harness with 9 nodes laid out 3+3+3. Each node's `ZoneTopology.getLocalZone()` matches the layout. Each node's `getZoneFor(otherId)` resolves correctly across the cluster.

2. **Membership validation rejects unknown zones**: configure 3 nodes with `expectedZones: ['az-a', 'az-b']`. Try to inject a membership update from a node claiming `zone: 'az-c'`. Verify the update is dropped and a warning is logged.

3. **`allowExtraZones: true` accepts unknown zones**: same setup as above with `allowExtraZones: true`. Update is accepted; warning is logged.

4. **Zone-state derivation**: kill all nodes in `az-c`. Verify `getZoneState('az-c')` transitions through `healthy` → `degraded` → `down` and `'zone-state-changed'` fires for both transitions.

5. **Single-AZ mode is unchanged**: harness without `topology` option produces a working cluster with no zone-related behavior. All zones default to `'default'`.

## Acceptance criteria

- [ ] All listed unit tests pass
- [ ] All listed integration tests pass
- [ ] Existing tests (full unit + integration suites) still pass — no regressions
- [ ] `npx tsc --noEmit` clean
- [ ] `ZoneTopology` documented in `src/index.ts` exports
- [ ] `BootstrapConfig.topology` documented in `docs/API.md`
- [ ] Sample config block added to `docs/DEPLOYMENT.md` showing 3+3+3 layout

## Out of scope (do NOT do)

- Don't modify `FailureDetector` (that's P2)
- Don't modify `GossipStrategy` (that's P2)
- Don't add zone-aware quorum to `ElectionManager` or `QuorumDistributedLock` (that's P3)
- Don't modify replication batching or heartbeat cadence (that's P4)
- Don't add new read modes (that's P5)
- Don't refactor `ClusterRouting.getLocalityAwareNodes` (P3 will replace it)
- Don't update sample apps (that's P6)
- Don't introduce zone-aware metrics labels (P6)

If you discover an unstated dependency, surface it in your output instead of working around it. Don't expand scope.

## Dispatch context for the agent

```
Implement Phase 1 from /Users/dev/Projects/distributed-core/docs/specs/multi-az/phases/P1-topology-foundation.md.

Required reading (read all before coding):
- docs/specs/multi-az/00-system-context.md
- docs/specs/multi-az/02-design.md
- docs/specs/multi-az/phases/P1-topology-foundation.md (your brief)

Earlier phases that have shipped: precursor (Raft fixes).

Don't expand scope beyond your brief. Surface unstated dependencies rather than working around them. Run unit + integration tests at the end.
```
