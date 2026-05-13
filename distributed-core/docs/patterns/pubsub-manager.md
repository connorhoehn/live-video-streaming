# Pattern — topic-based publish/subscribe (PubSubManager)

`PubSubManager` provides topic-based fan-out across a cluster. Publishing to a
topic delivers the message to every subscriber on every node. Use it for
cluster-wide notifications, heartbeats, state replication, and coordinated
broadcasts.

---

## PubSubManager vs. PeerMessaging

| Primitive | Delivery model | Use when |
|---|---|---|
| `PubSubManager` | Publish to topic → all subscribers on all nodes | Fan-out, event broadcast, replication |
| `PeerMessaging` | Send to a specific node by ID | Point-to-point requests/responses |
| `ChannelManager` | Broadcast to clients within a named channel | Gateway-layer client fan-out |

---

## Access via Cluster facade (preferred)

```typescript
import type { Cluster } from 'distributed-core';

// cluster.pubsub is ready after cluster.start()
const { pubsub } = cluster;
```

---

## Construct directly

```typescript
import { PubSubManager } from 'distributed-core';
import type { PubSubConfig } from 'distributed-core';

const pubsub = new PubSubManager(
  localNodeId,
  transport,       // Transport — used for cross-node delivery
  clusterManager,  // ClusterManager — determines which nodes to reach
  {
    enableCrossNodeDelivery: true,   // default; set false for local-only testing
    messageDeduplicationTTL: 60_000, // deduplicate cross-node messages for 60 s (default)
  } satisfies PubSubConfig,
);
```

---

## Subscribe to a topic

`subscribe` returns a subscription ID. Keep it to unsubscribe later:

```typescript
const subId = pubsub.subscribe('order:placed', (topic, payload, meta) => {
  const order = payload as Order;
  console.log(`Order ${order.id} placed by node ${meta.publisherNodeId}`);
});

// Unsubscribe when no longer needed (e.g. on component teardown)
pubsub.unsubscribe(subId);
```

`PubSubMessageMetadata` includes:
- `messageId` — unique per publish call; used for deduplication
- `publisherNodeId` — which node originally published
- `timestamp` — wall-clock at publish time
- `topic`

---

## Publish to a topic

```typescript
await pubsub.publish('order:placed', { id: 'o-123', total: 99.99 });
```

`publish` delivers locally to all same-node subscribers, then fans out to all
alive cluster nodes via Transport. The receiving nodes deliver to their local
subscribers. Cross-node deduplication prevents double-delivery when multiple
nodes reach the same cluster member concurrently.

---

## Message deduplication

Each published message carries a unique `messageId`. Remote nodes remember
seen IDs for `messageDeduplicationTTL` (default 60 s) and silently drop
duplicates. This provides at-least-once delivery semantics with duplicate
suppression within the window.

If you publish at higher rates, shorten the TTL. If you need exact-once
over longer windows, layer `IdempotentProducer` on top.

---

## Introspection

```typescript
const stats = pubsub.getStats();
// {
//   topicCount: 3,
//   totalSubscriptions: 12,
//   messagesPublished: 4418,
//   messagesDelivered: 13254,
//   crossNodeMessages: 8836,
// }

// Topics with at least one active subscriber
const topics = pubsub.getTopics(); // string[]

// Subscriber count for one topic
const count = pubsub.getSubscriptionCount('order:placed');
```

---

## Teardown

```typescript
// Called automatically via cluster.stop(); only needed for standalone use
pubsub.destroy();
```

`destroy()` clears the deduplication timer, removes transport listeners, and
empties all subscriptions.

---

## Add message authentication

Wrap `PubSubManager` in `SignedPubSubManager` to sign every publish and verify
every received message — see [`key-management.md`](./key-management.md#signedpubsubmanager--sign-on-publish-verify-on-subscribe).

---

## Related primitives

- [`channel-manager.md`](./channel-manager.md) — broadcast to gateway-layer clients
- [`peer-messaging.md`](./peer-messaging.md) — addressed node-to-node send/request
- [`failure-detection.md`](./failure-detection.md) — `PubSubHeartbeatSource` uses PubSub for node heartbeats
- [`shared-state-manager.md`](./shared-state-manager.md) — uses PubSub for state fan-out across nodes
- [`key-management.md`](./key-management.md) — `SignedPubSubManager` for authenticated topics

---

## Source

`src/gateway/pubsub/PubSubManager.ts`  
`src/gateway/pubsub/types.ts`
