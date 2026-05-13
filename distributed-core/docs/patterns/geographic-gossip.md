# Geographic Zone-Aware Gossip

Use `GeographicGossip` and `RegionSelector` when your cluster spans multiple
availability zones or regions and you need gossip propagation to prefer
low-latency, same-zone peers before fanning out cross-region.

## When to use

| Scenario | Guidance |
|---|---|
| Single-AZ cluster | Flat gossip fan-out; skip this pattern |
| Multi-AZ, same region | Zone-preferring targets reduce cross-AZ latency by 60-80% |
| Multi-region (e.g. live-video-streaming) | Zone → region → cross-region priority + frequency scaling |
| Capability-gated routing (GPU, high-BW) | `RegionSelector.selectOptimalNodes` with `requiredCapabilities` |

## NodeInfo shape

Every node must expose a `NodeInfo` so selectors can make placement decisions:

```ts
import { NodeInfo } from 'distributed-core/geographic';

const myNode: NodeInfo = {
  id: 'node-us-east-1a-01',
  region: 'us-east-1',
  zone: 'us-east-1a',
  coordinates: { lat: 39.0, lng: -77.5 },   // optional; enables haversine proximity
  networkTier: 'core',                        // 'core' | 'edge'
  capabilities: ['gpu', 'hls-transcode'],
  maxBandwidth: 10_000,                       // Mbps
};
```

## GeographicGossip — zone-preferring target selection

`GeographicGossip.selectGossipTargets()` ranks peers in three tiers:

1. **Priority 1** — same zone (`zone === currentNode.zone`)
2. **Priority 2** — same region, different zone
3. **Priority 3** — one representative per remote region

```ts
import { GeographicGossip } from 'distributed-core/geographic';

// allPeers comes from your membership table (ClusterManager.getMembership())
const targets = GeographicGossip.selectGossipTargets(
  { region: 'us-east-1', zone: 'us-east-1a' },
  allPeers,       // Array<{ nodeId, region, zone }>
  maxTargets = 3  // cap; default 3
);
// targets[0].priority === 1  → same-zone peer
// targets[1].priority === 2  → cross-zone same-region peer
// targets[2].priority === 3  → cross-region representative
```

### Annotating your node's gossip message

```ts
const msg = GeographicGossip.createGeographicMessage({
  nodeId: 'node-us-east-1a-01',
  region: 'us-east-1',
  zone: 'us-east-1a',
  tags: {
    coordinates: '39.0,-77.5',
    networkTier: 'core',
    capabilities: 'gpu,hls-transcode',
    maxBandwidth: '10000',
  },
});
```

Pass `msg` through your gossip transport so remote nodes can populate their
`NodeInfo` table and participate in geographic selection.

### Adaptive gossip frequency

Reduce cross-region chatter with `calculateGossipFrequency()`:

```ts
const baseFrequency = 5_000; // ms

// Same-region peer: gossip at full rate
const sameRegionInterval = GeographicGossip.calculateGossipFrequency(
  baseFrequency, 'us-east-1', 'us-east-1'
); // → 5000 ms

// Cross-region peer: halved by default, further scaled by distance map
const crossRegionInterval = GeographicGossip.calculateGossipFrequency(
  baseFrequency, 'us-east-1', 'eu-west-1'
); // → 2500 ms

// With an explicit distance map (km between regions):
const distances = new Map([
  ['us-east-1', new Map([['eu-west-1', 6_500]])],
]);
const scaled = GeographicGossip.calculateGossipFrequency(
  baseFrequency, 'us-east-1', 'eu-west-1', distances
); // → ~1300 ms  (6500/1000 → 5x cap; baseFrequency / 5)
```

## RegionSelector — peer filtering

Use `RegionSelector` when you need to filter the membership table before
routing requests (not gossip itself).

```ts
import { RegionSelector, NodeInfo } from 'distributed-core/geographic';

// 1. Same zone — cheapest hop
const zoneLocal = RegionSelector.findSameZoneNodes('us-east-1a', allNodes);

// 2. Same region — cross-AZ fallback
const regional = RegionSelector.findSameRegionNodes('us-east-1', allNodes);

// 3. Network tier — prefer core nodes; fall back to edge if none available
const coreNodes = RegionSelector.selectByNetworkTier('core', allNodes);
// Set fallbackToOther=false to hard-require core:
const coreOnly = RegionSelector.selectByNetworkTier('core', allNodes, false);

// 4. Proximity — haversine distance sort, optional radius cap
const nearby = RegionSelector.selectByProximity(
  { lat: 39.0, lng: -77.5 },
  allNodes,
  maxDistanceKm = 500  // omit for full sorted list
);
// nearby[i].distance contains the km value

// 5. Combined — zone > region > capabilities > bandwidth > tier > proximity
const optimal = RegionSelector.selectOptimalNodes(
  {
    currentRegion: 'us-east-1',
    currentZone: 'us-east-1a',
    currentCoordinates: { lat: 39.0, lng: -77.5 },
    preferredTier: 'core',
    maxDistanceKm: 800,
    requiredCapabilities: ['hls-transcode'],
    minBandwidth: 5_000,
  },
  allNodes
);
```

`selectOptimalNodes` applies filters in cascade — each step narrows the
candidate set. It never returns an empty array due to a filter unless that
filter is the last constraint; the zone/region check silently falls through
if no match.

## Haversine distance helpers

```ts
import { calculateDistance, parseCoordinates, findClosestNode } from 'distributed-core/geographic';

const d = calculateDistance({ lat: 39.0, lng: -77.5 }, { lat: 51.5, lng: -0.1 });
// → ~5,900 km  (Washington DC → London)

const coords = parseCoordinates('39.0,-77.5');  // returns null on invalid input

const closest = findClosestNode(
  { lat: 39.0, lng: -77.5 },
  [{ id: 'lon-01', coordinates: { lat: 51.5, lng: -0.1 } }]
);
// → { id: 'lon-01', distance: ~5900 }
```

## Composition: wiring into GossipCoordinator

`GossipCoordinator` uses `ClusterManager` internally for membership; you
plug geographic selection into your gossip loop by intercepting membership
events and re-ranking targets before transmitting:

```ts
import { GossipCoordinator } from 'distributed-core/gossip';
import { GeographicGossip } from 'distributed-core/geographic';

const coordinator = new GossipCoordinator();

await coordinator.initialize('node-us-east-1a-01', 'ring-primary', {
  gossipInterval: 5_000,
});
await coordinator.joinCluster(['seed-us-east-1a:7946']);

// In your gossip tick, select targets before fan-out:
setInterval(async () => {
  const view = await coordinator.getClusterView();
  const peers = Array.from(view.nodes.values()).map(n => ({
    nodeId: n.nodeId,
    region: (n.metadata as any).region ?? 'unknown',
    zone: (n.metadata as any).zone ?? 'unknown',
  }));

  const targets = GeographicGossip.selectGossipTargets(
    { region: 'us-east-1', zone: 'us-east-1a' },
    peers,
    3
  );

  // targets is now zone-preferring; dispatch your gossip payload to each
  for (const t of targets) {
    // yourTransport.send(t.nodeId, payload);
  }
}, 5_000);
```

## Operational notes

- **Fallback when zone is empty**: `selectGossipTargets` falls through to
  Priority 2 (same-region) automatically — you always get up to `maxTargets`
  peers as long as any cluster member exists.
- **Coordinates are optional**: `selectByProximity` and the `currentCoordinates`
  slot in `selectOptimalNodes` silently skip nodes without coordinates. All
  other RegionSelector filters work without them.
- **Cross-region representatives**: `selectGossipTargets` picks exactly one
  node per remote region to prevent gossip storm at Priority 3; tune
  `maxTargets` to control how many cross-region hops you allow per tick.
- **Message compression**: use `GeographicGossip.compressGeographicData()` /
  `decompressGeographicData()` to batch multiple `GeographicGossipMessage`
  objects into a single wire payload when membership tables are large.
