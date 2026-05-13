# Pattern: Failure Detection

**Primitives:** `FailureDetector`, `PubSubHeartbeatSource`, `FailureDetectorBridge`

**When to use:** Your cluster nodes need to detect when a peer has crashed,
timed out, or partitioned — and automatically release the resources (owned
entities, distributed locks, connections) that the dead node held.

---

## Three-layer composition

```
PubSubHeartbeatSource   ←→   PubSubManager (cluster.heartbeat topic)
        ↓  feeds heartbeats
  FailureDetector             emits node-suspected / node-failed
        ↓  bridges events
FailureDetectorBridge   →    ResourceRouter.handleNodeLeft()
                        →    ConnectionRegistry.handleRemoteNodeFailure()
                        →    DistributedLock.releaseLockForNode()
```

---

## Wiring

```typescript
import {
  FailureDetector,
  PubSubHeartbeatSource,
  FailureDetectorBridge,
} from 'distributed-core';

// Layer 1: heartbeat transport
const heartbeatSource = new PubSubHeartbeatSource(pubsub, failureDetector, localNodeId, {
  topic: 'cluster.heartbeat',
  heartbeatIntervalMs: 1000,
  // Optional: piggyback extra data on every heartbeat
  payloadBuilder: () => ({ load: process.cpuUsage().user }),
});

// Layer 2: failure detection engine
const failureDetector = new FailureDetector(transport, membershipTable, {
  heartbeatInterval: 1000,   // publish heartbeat every 1 s
  failureTimeout: 3000,      // no heartbeat for 3 s → SUSPECT
  deadTimeout: 6000,         // no heartbeat for 6 s → DEAD → node-failed
  pingTimeout: 2000,         // active probe timeout
  maxMissedHeartbeats: 3,
  maxMissedPings: 2,
  enableActiveProbing: true,
  enableLogging: false,
  zoneFailureTrigger: 2,     // see "Multi-AZ" below
  zoneFailureWindowMs: 2000,
  zoneFailureGraceMs: 9000,
});

// Layer 3: bridge failure events to downstream systems
const bridge = new FailureDetectorBridge(failureDetector, {
  router,              // triggers resource:orphaned → AutoReclaimPolicy
  lock,                // releases locks held by the dead node
  connectionRegistry,  // expires tracked connections to the dead node
}, {
  handleSuspected: false,  // true = treat suspected nodes as failed immediately
});

// Start in order
await failureDetector.start();
await heartbeatSource.start();
await bridge.start();
```

---

## Event semantics

| Event | Meaning | Action |
|---|---|---|
| `node-suspected` | Node missed `maxMissedHeartbeats` heartbeats; may be a blip | Log / alert; optionally pre-warm reclaim state |
| `node-failed` | Node is DEAD (no heartbeat for `deadTimeout`); resources must be reassigned | Bridged automatically via FailureDetectorBridge |

`handleSuspected: true` lets you treat suspected nodes as failed immediately
(lower recovery latency, higher false-positive risk). The default `false` waits
for DEAD before triggering bridge reactions.

```typescript
failureDetector.on('node-suspected', (nodeId) => {
  metrics.increment('dc_cluster_node_suspected_total', { nodeId });
});

failureDetector.on('node-failed', (nodeId, reason) => {
  metrics.increment('dc_cluster_node_failed_total', { nodeId, reason });
  logger.error({ nodeId, reason }, 'node declared dead');
});
```

---

## Configuration guide

| Param | Tune when |
|---|---|
| `heartbeatInterval` | Lower → faster detection; higher → less network traffic. Match `failureTimeout / maxMissedHeartbeats`. |
| `failureTimeout` | Set to ~3× `heartbeatInterval` for a good false-positive / latency trade-off. |
| `deadTimeout` | Set to ~2× `failureTimeout`. Drives `node-failed` and FailureDetectorBridge. |
| `enableActiveProbing` | Enable in production. Active pings catch TCP-half-open splits that heartbeats miss. |
| `maxMissedHeartbeats` | 3 is a sensible default; reduce to 2 for stricter latency SLOs. |

---

## Multi-AZ: zone-aware circuit breaker

When using `ZoneTopology`, the detector suppresses SUSPECT → DEAD transitions
across an entire zone when multiple peers fail in the same window — preventing
spurious mass-evictions during transient AZ blips:

```typescript
// Wire ZoneTopology when constructing:
const failureDetector = new FailureDetector(transport, membershipTable, {
  ...config,
  zoneFailureTrigger: 2,        // ≥2 peers SUSPECT in same zone within window
  zoneFailureWindowMs: 2000,    // sliding window
  zoneFailureGraceMs: 9000,     // suppress DEAD for this long after trigger
}, zoneTopology);
```

When `zoneFailureTrigger` fires, `node-failed` is suppressed for that zone
during the grace period. Plan for degraded-but-alive operation during the
grace window.

---

## Shutdown order

```typescript
await bridge.stop();
await heartbeatSource.stop();
await failureDetector.stop();
```

Stop the bridge first so it doesn't process failure events for nodes that
are leaving gracefully during your own shutdown.

---

## See also

- `src/monitoring/FailureDetector.ts` — full config reference and event list
- `src/cluster/failure/FailureDetectorBridge.ts` — bridge target types
- `src/cluster/failure/PubSubHeartbeatSource.ts` — heartbeat transport
- `docs/patterns/resource-routing.md` — AutoReclaimPolicy wiring (downstream of bridge)
- `docs/patterns/distributed-lock.md` — lock release on node failure
