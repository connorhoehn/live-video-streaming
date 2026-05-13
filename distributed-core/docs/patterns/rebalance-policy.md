# Pattern: RebalancePolicy

<<<<<<< HEAD
`RebalancePolicy` is an opt-in load-shedding layer that sits on top of
`ResourceRouter`. When a node's load rises sufficiently above the cluster mean
it schedules transfers of owned resources to lighter peers, subject to jitter,
rate-limiting, and dampening to prevent thrashing.

---

## Quick-start

```ts
import { RebalancePolicy } from 'distributed-core/routing';

const policy = new RebalancePolicy(router, {
  trigger: 'member-joined',
  loadFn: (resourceId) => getQueueDepth(resourceId),
  peerLoadProvider: async () => {
    // Return Map<nodeId, load> gathered via gossip metadata
    return clusterManager.getPeerLoads();
  },
  thresholdAboveMean: 0.25,   // trigger only when 25% above cluster mean
  jitterMs: 3_000,            // spread transfers after trigger fires
  maxTransfersPerSecond: 3,   // rate-limit outbound transfers
});

await policy.start();
// later:
await policy.stop();
=======
**Primitives:** `RebalancePolicy`, `AutoReclaimPolicy`, `ResourceRouter`

**When to use:** Your cluster scales out (new nodes join) and you want
existing over-loaded nodes to shed resources toward the new joiner automatically.
`RebalancePolicy` is the proactive counterpart to `AutoReclaimPolicy`:

| Scenario | Use |
|---|---|
| Node died → orphaned resources need a new owner | `AutoReclaimPolicy` (reactive, default-on) |
| Node joined → over-loaded nodes should redistribute | `RebalancePolicy` (proactive, opt-in) |
| Load drifts without membership change | `RebalancePolicy` with `trigger: 'periodic'` |

Neither replaces the other — wire both if you need full coverage.

---

## Minimal wiring (count-based, member-joined trigger)

```typescript
import { RebalancePolicy } from 'distributed-core';

const rebalance = new RebalancePolicy(router, {
  trigger: 'member-joined',  // default
  jitterMs: 2000,            // 0–2s random delay before each pass (default)
  maxTransfersPerSecond: 5,  // throttle across this node (default)
  peerLoadProvider: async () => {
    // Return a Map<nodeId, load> from whatever channel you already run.
    // RebalancePolicy does nothing without at least 2 entries here.
    return await fetchPeerLoadViaGossip();
  },
});

await rebalance.start();

// Stop cleanly on shutdown — cancels pending jitter timers and throttle queue
await rebalance.stop();
```

The policy subscribes to the cluster `member-joined` event via
`router.getCluster()`. When a join fires it:
1. Waits `jitterMs * Math.random()` (de-synchronizes across nodes).
2. Measures local load via `loadFn` (default: count of owned resources).
3. Computes cluster mean from `peerLoadProvider` + local measurement.
4. Only rebalances if `localLoad > clusterMean * (1 + thresholdAboveMean)`.
5. For each locally-owned resource whose ideal owner (per placement strategy)
   is a different alive node, calls `router.transfer()` at the configured rate.

---

## Load-aware mode — weight resources by real load

Override `loadFn` to weight resources by actual load instead of count.
This is how an SFU or streaming server would configure it:

```typescript
import { RebalancePolicy } from 'distributed-core';

// SFU example: shed rooms by egress bitrate
const rebalance = new RebalancePolicy(router, {
  loadFn: (resourceId) => egressBpsByRoom.get(resourceId) ?? 0,

  peerLoadProvider: async () => {
    // Fetch peer loads via PubSub gossip or Prometheus scrape
    const snapshot = await pubsub.request<Map<string, number>>('cluster.loads');
    return snapshot;
  },

  // Only migrate if this node is 20%+ above cluster mean (default)
  thresholdAboveMean: 0.20,

  // P95 over the last 60s must also clear the threshold (default)
  // Prevents spike-triggered migrations during transient bursts
  dampeningWindowMs: 60_000,
  dampeningPercentile: 0.95,
});
```

The dual-gate logic:
- **Instantaneous gate**: `localLoad / clusterMean > 1 + thresholdAboveMean`
- **Dampened gate**: `P95(window) / clusterMean > 1 + thresholdAboveMean * 0.85`

Both must pass. A single spike cannot trigger a migration; a sustained
overload will cross both gates within one dampening window.

---

## Trigger options

### `member-joined` (default) — scale-out rebalancing

Fires once when a new peer joins. Right for consistent-hash clusters
where a join changes ideal owners for ~1/N resources.

```typescript
const rebalance = new RebalancePolicy(router, { trigger: 'member-joined' });
```

### `member-left` — shrink rebalancing

Fires once when a peer leaves. Does NOT overlap with `AutoReclaimPolicy`
(which handles orphaned resources from node death). Use this if you also
want surviving nodes to converge toward ideal placement after a graceful leave.

```typescript
const rebalance = new RebalancePolicy(router, { trigger: 'member-left' });
```

### `periodic` — drift correction

Fires on a fixed interval regardless of membership changes. Use when
load drifts independently (e.g. room sizes change without any join/leave).

```typescript
const rebalance = new RebalancePolicy(router, {
  trigger: 'periodic',
  periodicIntervalMs: 30_000,  // default: 30s
});
>>>>>>> distributed-core-2
```

---

<<<<<<< HEAD
## Trigger type selection

| Trigger | When it fires | Best fit |
|---|---|---|
| `'member-joined'` | Every time a new node joins | Rebalance **into** new capacity — most common default |
| `'member-left'` | Every time a node leaves | Rebalance **away from** departed node's orphaned load |
| `'periodic'` | Every `periodicIntervalMs` (default 30 s) | Drift correction when membership events are infrequent |

Use `'member-joined'` for most clusters. Add `'periodic'` with a
longer interval (e.g. 120 s) if your `loadFn` drifts without membership
changes (e.g. message-queue depth).

---

## PeerLoadProvider contract

`peerLoadProvider` is an `async () => Map<nodeId, number>` function. It must
return a load reading for every peer node the local node can observe. The
policy overwrites the local node's entry with its own real-time measurement, so
you don't need to exclude yourself.

**Wiring options**

- **Gossip metadata** — store the load value in cluster membership metadata and
  read it back via `clusterManager.getMembers()`. Zero extra infrastructure.
- **Prometheus scrape** — scrape `/metrics` on each peer and parse the relevant
  gauge. Works when Prometheus is already present.
- **PubSub** — broadcast load on a dedicated channel; receiver maintains an
  in-memory snapshot map.

If `peerLoadProvider` is `null` (the default), every evaluation skips with
reason `'peer-load-unavailable'`. Wire up a provider before calling `start()`.

---

## Threshold-based skipping

A rebalance pass is a no-op unless **both** of these pass:

1. **Instantaneous gate**: current load / cluster mean > 1 + `thresholdAboveMean`
2. **Dampening gate**: P95 of load samples over `dampeningWindowMs` (default 60 s)
   / cluster mean > 1 + `thresholdAboveMean * 0.5`

The two-gate design prevents single spikes from triggering mass transfers while
still reacting to sustained overload. Tune `thresholdAboveMean` (default 0.2)
upward if you see unnecessary churn.

---

## Relationship with AutoReclaimPolicy

`RebalancePolicy` **sheds** load when overloaded. `AutoReclaimPolicy`
**reclaims** resources after a node rejoins. They are complementary:

- `AutoReclaimPolicy` fires on `node-recovered` and pulls back resources that
  were previously relinquished.
- `RebalancePolicy` fires on membership changes or periodically and pushes
  resources to lighter nodes.

Run both if you want symmetric behaviour: reclaim on recovery, shed on
overload.

---

## Events emitted

| Event | Payload | Description |
|---|---|---|
| `rebalance:scheduled` | `{ delayMs }` | A rebalance was queued after jitter delay |
| `rebalance:evaluated` | `{ transferred, skipped, considered, reason? }` | Pass completed |
| `rebalance:transferred` | `ResourceHandle` | A single resource was moved |
| `rebalance:skipped` | `(resourceId \| null, reason)` | Pass or individual resource skipped |
| `rebalance:failed` | `(resourceId \| null, Error)` | Transfer or provider error |

`reason` values for `rebalance:skipped`: `'peer-load-unavailable'` |
`'below-threshold'` | `'dampened'` | `'already-ideal'` | `'ideal-not-alive'`

---

## Full config reference

```ts
interface RebalancePolicyConfig {
  strategy?:              PlacementStrategy;    // default: HashPlacement
  trigger?:               RebalanceTrigger;     // default: 'member-joined'
  jitterMs?:              number;               // default: 2000
  maxTransfersPerSecond?: number;               // default: 5  (0 = unlimited)
  periodicIntervalMs?:    number;               // default: 30_000
  loadFn?:                (resourceId: string) => number;  // default: () => 1
  thresholdAboveMean?:    number;               // default: 0.2
  dampeningWindowMs?:     number;               // default: 60_000
  dampeningPercentile?:   number;               // default: 0.95
  peerLoadProvider?:      PeerLoadProvider | null;  // default: null
}
```
=======
## Config reference

| Option | Default | Description |
|---|---|---|
| `strategy` | `HashPlacement` | Determines ideal owner per resource |
| `trigger` | `'member-joined'` | When to run a rebalance pass |
| `jitterMs` | `2000` | Max random pre-pass delay (ms); spreads simultaneous rebalances |
| `maxTransfersPerSecond` | `5` | Throttle on outbound `router.transfer()` calls; `0` = unlimited |
| `periodicIntervalMs` | `30_000` | Interval for `'periodic'` trigger only |
| `loadFn` | `() => 1` | Per-resource load contribution; called once per owned resource per pass |
| `peerLoadProvider` | `null` | Async source of peer loads; no-ops (with warning) if absent |
| `thresholdAboveMean` | `0.20` | Asymmetric gate: only rebalances when `localLoad > mean * 1.20` |
| `dampeningWindowMs` | `60_000` | Sliding window (ms) for P95 load samples |
| `dampeningPercentile` | `0.95` | Percentile of window used as spike-resistant estimate |

---

## Events

```typescript
rebalance.on('rebalance:scheduled', ({ delayMs }) => {
  // Trigger fired; will evaluate after jitter of delayMs
});

rebalance.on('rebalance:evaluated', ({ transferred, skipped, considered, reason? }) => {
  // Pass complete. transferred = number of router.transfer() calls issued.
  metrics.gauge('rebalance.transfers', transferred);
});

rebalance.on('rebalance:transferred', (handle) => {
  // One resource moved: handle.resourceId, handle.ownerNodeId (new owner)
  logger.info({ resourceId: handle.resourceId }, 'resource migrated');
});

rebalance.on('rebalance:skipped', (resourceId, reason) => {
  // reason: 'already-ideal' | 'ideal-not-alive' |
  //         'below-threshold' | 'dampened' | 'peer-load-unavailable'
});

rebalance.on('rebalance:failed', (resourceId, err) => {
  // router.transfer() threw for this resource — handle/alert
  logger.error({ resourceId, err }, 'rebalance transfer failed');
});
```

---

## Combining with AutoReclaimPolicy

Wire both — they listen to different router events and never conflict:

```typescript
import { AutoReclaimPolicy, RebalancePolicy } from 'distributed-core';

// Reactive: re-claims orphaned resources when a node dies
const autoReclaim = new AutoReclaimPolicy(router, {
  jitterMs: 500,
  onReclaim: async (resourceId, handle) => {
    await rebindLocalState(resourceId);  // re-acquire any local state
  },
  metrics,
});

// Proactive: redistributes over-loaded resources when a node joins
const rebalance = new RebalancePolicy(router, {
  trigger: 'member-joined',
  loadFn: (rid) => activeSessions.get(rid)?.count ?? 0,
  peerLoadProvider: async () => fetchPeerLoads(),
  metrics,
});

await autoReclaim.start();
await rebalance.start();

// Shutdown (reverse order)
await rebalance.stop();
await autoReclaim.stop();
```

`AutoReclaimPolicy` listens to `resource:orphaned` (router event).
`RebalancePolicy` listens to `member-joined` / `member-left` / timer (cluster event).
They share the same `router` but subscribe to different events — no double-transfer.

---

## Wiring peerLoadProvider via PubSub

A common pattern: broadcast load periodically and answer requests from a local cache.

```typescript
// On each node: publish local load every 10s
setInterval(async () => {
  const load = computeLocalLoad();
  await pubsub.publish('cluster.load', { nodeId, load });
}, 10_000);

// Maintain a local cache of peer loads
const peerLoads = new Map<string, number>();
pubsub.subscribe('cluster.load', ({ nodeId: peerId, load }) => {
  peerLoads.set(peerId, load);
});

const rebalance = new RebalancePolicy(router, {
  peerLoadProvider: async () => new Map(peerLoads),
});
```

Stale entries are acceptable — RebalancePolicy uses them as a best-effort
signal, not a consensus value. If `peerLoads` has fewer than 2 entries,
the policy emits `rebalance:skipped` with reason `peer-load-unavailable`
and no transfers occur.

---

## See also

- `src/routing/RebalancePolicy.ts` — full config reference and algorithm details
- `src/routing/AutoReclaimPolicy.ts` — reactive reclaim for node-died events
- `docs/patterns/resource-routing.md` — ResourceRouter, PlacementStrategy, AutoReclaimPolicy
- `docs/patterns/cluster-setup.md` — Cluster.create() and router access
- `docs/patterns/failure-detection.md` — member-joined/member-left event sources
>>>>>>> distributed-core-2
