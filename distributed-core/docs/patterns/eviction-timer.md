# Pattern — idle-key eviction (EvictionTimer)

`EvictionTimer<K>` fires a callback after N milliseconds of inactivity for a
given key. Renewing the key before the deadline cancels the pending timer.
Use it wherever you need to clean up idle resources — subscriptions, channels,
connections, or caches — without a sweep loop.

---

## When to use

| Scenario | Use EvictionTimer? |
|---|---|
| Clean up idle connections after T seconds of no traffic | **Yes** |
| Expire a channel with no subscribers after a grace period | **Yes** |
| Evict a local cache entry T seconds after last read/write | **Yes** |
| Batch expiry of thousands of keys per second | No — use `TTLSweeper` instead |
| Hard time-to-live regardless of activity | No — use `InMemoryTTLStore` |

---

## Basic usage

```typescript
import { EvictionTimer } from 'distributed-core';

// Fire after 30 s of no activity
const eviction = new EvictionTimer<string>(30_000);

// Schedule eviction for a key
eviction.schedule('room:abc', async (key) => {
  console.log(`Evicting idle room ${key}`);
  await rooms.delete(key);
});

// Renew on activity — cancels the pending timer and restarts it
function onActivity(roomId: string) {
  eviction.schedule(roomId, async (key) => {
    await rooms.delete(key);
  });
}

// Cancel explicitly (e.g. room was deleted by the user)
eviction.cancel('room:abc');
```

---

## Channel idle-eviction example

```typescript
import { ChannelManager, EvictionTimer } from 'distributed-core';

const channels = new ChannelManager(/* ... */);
const idleEviction = new EvictionTimer<string>(60_000); // 1-minute idle

channels.on('client-joined', ({ channelId }) => {
  // Someone joined — cancel any pending eviction
  idleEviction.cancel(channelId);
});

channels.on('client-left', ({ channelId }) => {
  const subs = channels.getSubscriberCount(channelId);
  if (subs === 0) {
    // Last client left — schedule eviction
    idleEviction.schedule(channelId, async (id) => {
      await channels.deleteChannel(id);
    });
  }
});
```

---

## Introspection

```typescript
// How many keys are pending eviction?
console.log(eviction.pendingCount);

// Is a specific key scheduled?
if (eviction.isScheduled('room:abc')) {
  console.log('room:abc is idle and will be evicted');
}
```

---

## Cleanup

```typescript
// Cancel all timers (e.g. on graceful shutdown)
eviction.cancelAll();
```

The underlying `setTimeout` handles are `unref()`'d, so pending evictions do
not prevent Node.js from exiting.

---

## EvictionTimer vs. TTLStore vs. TTLSweeper

| Concern | Primitive |
|---|---|
| Idle-based eviction (reset on activity) | `EvictionTimer<K>` |
| Absolute TTL, sweep on interval | `InMemoryTTLStore` + `TTLSweeper` |
| High-volume key expiry (thousands/s) | `TTLSweeper` with a sorted-set backing |

---

## Source

`src/gateway/eviction/EvictionTimer.ts`
