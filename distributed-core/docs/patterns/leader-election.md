# Pattern — cluster leader election

The `Cluster` facade provides a built-in election mechanism that picks one
active leader per named group across all live cluster members. Leaders hold a
renewable lock; followers poll until the lock becomes available. Use this for
single-writer coordination, cron-job deduplication, or shard ownership.

## Basic pattern — via `cluster.election()`

The preferred way to create an election is through the `Cluster` facade. It
caches instances by `groupId` so subsequent calls return the same handle, and
automatically tears elections down on `cluster.stop()`.

```ts
import type { Cluster } from 'distributed-core';

// Called once at startup; subsequent calls with the same groupId return the same handle.
const election = cluster.election('cron-leader', {
  leaseDurationMs:  15_000,   // lock TTL; see tradeoff table below
  renewIntervalMs:   5_000,   // how often the leader renews the lock
});

// Elections do NOT auto-start — start explicitly after wiring listeners.
election.on('elected', () => {
  console.log('This node is now the leader for cron-leader');
  startCronScheduler();
});

election.on('deposed', () => {
  console.log('Leadership lost — another node took over or we missed a renewal');
  stopCronScheduler();
});

await election.start();
```

## Guarding leader-only work

Check `isLeader()` before executing any operation that must only run on one
node. This is a synchronous point-in-time check — do not assume leadership
persists across an `await`:

```ts
async function maybeRunExport() {
  if (!election.isLeader()) return;          // fast-path skip for followers

  const handle = await db.acquire('export-lock');  // still worth a separate lock
  try {
    await runExport();
  } finally {
    await db.release(handle);
  }
}
```

If your leader work is non-idempotent and the process can lose leadership
mid-operation (e.g. GC pause delays lock renewal), combine the election with
a fencing-token-aware storage write — see [`distributed-lock.md`](./distributed-lock.md).

## Lease duration vs. failover time

| Config | Meaning | Trade-off |
|---|---|---|
| `leaseDurationMs` | How long the lock lives without renewal | Higher = slower failover if leader dies; lower = more renewal traffic |
| `renewIntervalMs` | How often the leader renews before the lease expires | Should be < `leaseDurationMs / 2` to tolerate one missed renewal |

**Rule of thumb:** `leaseDurationMs = 3 × renewIntervalMs`. With the defaults
(15 s lease, 5 s renew), a follower can take over within 15 s of a crashed leader.

```ts
// Fast failover (~5 s) at the cost of more Redis/gossip chatter:
cluster.election('hot-shard', { leaseDurationMs: 5_000, renewIntervalMs: 1_500 });

// Slow failover (~60 s) for rarely-changing singleton workers:
cluster.election('nightly-job', { leaseDurationMs: 60_000, renewIntervalMs: 20_000 });
```

## Multiple independent elections

Create one election per logical group. Each group has its own lock key so
their leaders are independent:

```ts
const shardALeader  = cluster.election('shard-a');
const shardBLeader  = cluster.election('shard-b');
const cronLeader    = cluster.election('cron');

await Promise.all([shardALeader.start(), shardBLeader.start(), cronLeader.start()]);
```

A node can be the leader for `shard-a` and a follower for `cron` at the same
time. Elections are not mutually exclusive across groups.

## Stopping

Elections constructed via `cluster.election()` stop automatically when
`cluster.stop()` is called — you do not need to stop them individually:

```ts
// Normal shutdown: stops all elections and releases any held locks.
await cluster.stop();
```

If you need to step down from a specific group without stopping the whole
cluster (e.g. before a rolling restart):

```ts
await election.stop();   // releases the lock; triggers 'deposed' if leader
```

After `stop()`, the same `cluster.election(groupId)` call returns the cached
(now-stopped) instance. To restart, call `election.start()` again.

## `guard()` — fencing-safe leader work

`cluster.election()` returns a `ClusterLeaderElection` whose `guard()` method
wraps leader-only work in an epoch check. After your callback resolves,
`guard()` verifies the fencing token hasn't changed — if it has, the lease was
lost mid-operation (GC pause, network hiccup) and the callback's side-effects
must be considered suspect.

```ts
const election = cluster.election('primary-writer');

try {
  const result = await election.guard(async (epoch) => {
    // epoch is the fencing token for this lease. Pass it to any
    // downstream write that accepts a fencing token for CAS protection.
    await storage.write(data, { fencingToken: epoch });
    return result;
  });
} catch (err) {
  if (err instanceof StaleLeaderError) {
    // Lease was lost while the callback ran.
    // Abort any in-flight side-effects; the new leader will redo the work.
    logger.warn('leadership lost mid-operation, aborting', { err });
  }
}
```

`guard()` does NOT cancel the callback mid-flight — it only checks at the
boundary. For long-running work, pass the epoch as a fencing token to each
write so the storage layer enforces the check.

---

## `getLeaderRoute()` — service discovery

`ClusterLeaderElection` registers a `ResourceRouter` route on election win and
releases it on deposition. Followers can look up the current leader's address:

```ts
const leaderRoute = await election.getLeaderRoute();
if (leaderRoute) {
  await transport.send(message, leaderRoute.nodeId);
} else {
  // No leader currently elected — queue the request or retry.
}
```

`getLeaderId()` returns just the node ID string without a router lookup, which
is cheaper for local comparisons:

```ts
if (election.getLeaderId() === localNodeId) {
  // This node is currently the leader.
}
```

---

## `ownsRouter` — shared vs. dedicated router

When multiple elections share the same `ResourceRouter` (as elections created
via `cluster.election()` do), set `ownsRouter: false` so stopping one election
does not tear down the router under its siblings:

```ts
import { ClusterLeaderElection } from 'distributed-core';

// shared router — lifecycle managed externally
const election = new ClusterLeaderElection('shard-a', nodeId, lock, router, {
  ownsRouter: false,   // default is true; set false for shared routers
  leaseDurationMs: 15_000,
  renewIntervalMs:  5_000,
});
```

`cluster.election()` handles this automatically; only pass `ownsRouter: false`
when constructing `ClusterLeaderElection` directly.

---

## Using `LeaderElection` directly (advanced)

For cases without a `Cluster` facade (custom lock, no `ResourceRouter`), use
`LeaderElection` directly with any `DistributedLock` implementation:

```ts
import { LeaderElection } from 'distributed-core';

const lock     = new DistributedLock('my-group', nodeId, registry);
const election = new LeaderElection('my-group', nodeId, lock, {
  leaseDurationMs: 15_000,
  renewIntervalMs:  5_000,
});

election.on('elected', doLeaderWork);
election.on('deposed', stopLeaderWork);
await election.start();
```

`LeaderElection` does not integrate with `ResourceRouter` — route registration
for service discovery is not automatic. Prefer `cluster.election()` in
production.
