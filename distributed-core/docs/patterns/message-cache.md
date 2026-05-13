# Message Cache

Use `MessageCache` as a sliding-window deduplication seen-set for message IDs.
When gossip fan-out or transport retries cause the same message to arrive
multiple times, a quick `has(id)` check gates delivery before the message
reaches application logic. TTL-based eviction keeps memory bounded without
manual cleanup.

## When to use

| Scenario | Guidance |
|---|---|
| Gossip fan-out: same message arrives N times | `has(id)` before processing; `add(id)` on first pass |
| Transport retry dedup | One `MessageCache` per queue or per worker; `ttlMs ≥ maxRetryWindow` |
| Exactly-once delivery gate | Combine with `IdempotentProducer` (producer) + `MessageCache` (consumer) |
| Bounded memory with many short-lived IDs | Tune `maxSize` and `sweepIntervalMs` |

`MessageCache` is a transport-layer seen-set, not a persistence guarantee. For
durable dedup across process restarts, use `InMemoryDedupStore` (backed by a
KVStore or Raft state machine) instead.

## Construction

```ts
import { MessageCache } from 'distributed-core';

// Defaults: ttl=60s, sweep=30s, maxSize=100k
const cache = new MessageCache();

// Custom TTL to match your retry window
const cache = new MessageCache({
  ttlMs: 5 * 60_000,      // 5 minutes — match RetryManager maxRetries×delay
  sweepIntervalMs: 60_000, // periodic sweep every 60s (0 = disable)
  maxSize: 50_000,         // hard cap; evicts oldest 10% on overflow
});
```

Call `cache.destroy()` on shutdown to stop the periodic sweep timer.

## Core usage

```ts
// Consumer dedup gate
function onMessageReceived(msg: IncomingMessage): void {
  if (cache.has(msg.id)) {
    metrics.increment('message.duplicate_dropped');
    return;  // already processed
  }
  cache.add(msg.id);
  processMessage(msg);
}
```

`add(id)` refreshes the TTL if the ID is already present — safe to call
unconditionally on receipt. `has(id)` lazily evicts the entry if its TTL has
expired, so the check is always accurate.

## Gossip fan-out dedup

In a gossip cluster, a single message may be forwarded by multiple peers
before reaching this node. One `MessageCache` per node deduplicates the fan-out:

```ts
const seen = new MessageCache({ ttlMs: 30_000 });

gossip.on('message', (msg) => {
  if (seen.has(msg.id)) return;
  seen.add(msg.id);
  eventBus.publish(msg.topic, msg.payload);
  // Optionally re-gossip to peers not yet seen
});
```

Set `ttlMs` to at least the maximum gossip propagation delay plus one retry
window — messages arriving within that window are guaranteed to be caught.

## Eviction model

The cache evicts on four paths (no explicit flush needed):

| Path | When |
|---|---|
| `has(id)` | Lazily removes the single inspected entry if expired |
| `size()` | Full sweep before returning count (use for metrics/logging only) |
| Periodic timer | Background sweep every `sweepIntervalMs` (default 30s, unref'd) |
| `add()` overflow | When `cache.size ≥ maxSize`, evicts oldest 10% before inserting |

The overflow eviction uses Map insertion order (oldest first), so under steady
load the evicted entries are those that have been in the cache longest —
approximately the oldest TTL bucket.

## Sizing the cache

```
maxSize ≥ peak_msg_rate × ttlMs_in_seconds
```

Example: 1000 msg/s, 60s TTL → maxSize = 60,000. The default 100k covers
most deployments. If you're hitting the cap before TTL expiry, increase
`maxSize` or reduce `ttlMs` — overflow eviction is O(maxSize × 0.1) and runs
synchronously in `add()`.

## Operational notes

- **Timer is `.unref()`d.** The periodic sweep does not keep the process alive.
  Only call `destroy()` if you need to stop the timer explicitly (e.g. in
  tests).
- **`add` refreshes in place.** Re-adding an existing ID resets its expiry
  without evicting and re-inserting — Map position (insertion order) is
  unchanged. This means repeated-add IDs are "promoted" in the eviction queue
  even though their apparent age is refreshed.
- **`size()` is O(n).** It triggers a full sweep. Use it for metrics/dashboards,
  not on the hot path.
- **Not thread-safe.** Node.js is single-threaded; the cache is safe for
  concurrent async callers on the same event loop. Cluster-wide dedup requires
  a shared store (Redis, Raft KVStore).
