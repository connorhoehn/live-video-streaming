# Gossip Strategy

`GossipStrategy` manages gossip target selection and message dispatch for the
cluster gossip protocol. In single-AZ mode it selects peers uniformly at
random. In multi-AZ mode it uses **zone-stratified selection** — guaranteeing
at least one cross-zone peer per gossip round — so cluster-wide convergence
stays fast regardless of intra-zone cluster size.

## When to use

| Scenario | Guidance |
|---|---|
| Default gossip protocol (already wired by `createCluster`) | Nothing to configure — used automatically |
| Multi-AZ cluster that needs cross-zone propagation | Pass `zoneTopology` — zone-stratified targeting activates automatically |
| Tune how many cross-zone targets per round | `crossZoneFanout` (default 1) |
| Custom gossip loop or non-standard transport | Instantiate directly with your `Transport` |

## Construction

```ts
import { GossipStrategy } from 'distributed-core';

// Single-AZ (default): random peer selection
const gossip = new GossipStrategy(
  localNodeId,
  transport,
  1000,   // gossipInterval in ms (default 1000)
  false,  // enableLogging
);

// Multi-AZ: zone-stratified selection
const gossip = new GossipStrategy(
  localNodeId,
  transport,
  1000,
  false,
  {
    zoneTopology,       // ZoneTopology — activates zone-stratified mode
    crossZoneFanout: 1, // minimum cross-zone targets per round (default 1)
  },
);
```

## Lifecycle

```ts
await gossip.start();
// → marks the strategy as started (no background timers — caller drives sends)

await gossip.stop();
// → marks as stopped
```

The gossip strategy itself does not own a timer. The caller (typically
`ClusterManager`) drives periodic sends.

## Target selection

```ts
import type { MembershipEntry } from 'distributed-core';

// Pick up to 3 targets from the alive membership
const targets = gossip.selectGossipTargets(allMembershipEntries, 3);
// Returns MembershipEntry[] — at most `count` peers, always ALIVE, never self
```

### Single-AZ mode

`selectGossipTargets` returns a uniformly random sample of up to `count` alive
peers (excluding self).

### Multi-AZ mode

When `zoneTopology.isMultiAz()` is true, selection is zone-stratified:

1. **Cross-zone slots first:** picks up to `crossZoneFanout` peers, one per
   remote zone, in round-robin rotation across zones. This ensures every remote
   zone is contacted within a bounded number of rounds regardless of zone size.
2. **Intra-zone fill:** remaining slots are filled with random local-zone peers.
3. **Overflow:** if slots remain after intra-zone fill, additional cross-zone
   peers (round-robin) are added until `count` is reached.

The round-robin cursor per remote zone persists across calls on the same
instance — over successive rounds, all peers in each remote zone are eventually
targeted.

## Sending gossip

```ts
// Send a specific GossipMessage to a set of targets
await gossip.sendGossip(targets, nodeInfo);
// or send membership diff to multiple targets:
await gossip.sendGossip(targets, [nodeInfoA, nodeInfoB]);

// Periodic send: selects targets internally + picks what to gossip
await gossip.sendPeriodicGossip(
  allMembershipEntries,  // full membership for target selection
  recentUpdates,         // NodeInfo[] of recently changed nodes
  // If recentUpdates is empty, a random alive member is gossipped
);
```

`sendGossip` sends to all targets concurrently via `Promise.allSettled` —
delivery failures to individual peers are silently ignored (unreachable nodes
are handled by the failure detector, not the gossip strategy).

## Operational notes

- **No deduplication.** The same peer may receive the same membership update
  multiple times across rounds. The gossip convergence protocol is idempotent —
  duplicate delivery is harmless.
- **`crossZoneFanout: 1` is the default** and sufficient for most topologies.
  Raising it increases cross-zone traffic in exchange for faster cross-AZ
  convergence. Set `crossZoneFanout >= numRemoteZones` to guarantee one peer
  per zone on every round (O(zones) overhead, not O(peers)).
- **`zoneTopology` must be in multi-AZ mode** (`isMultiAz() === true`) for
  stratified selection to activate. A single-zone topology is treated as
  single-AZ even if `zoneTopology` is passed.
- **`gossipInterval` is advisory.** `GossipStrategy` does not own a timer.
  The parameter is stored but only used by the caller (e.g. `ClusterManager`)
  to schedule periodic sends. Changing it after construction has no effect
  unless the caller re-reads it.
