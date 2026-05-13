# Cross-DC Replicator

`CrossDCReplicator<K, V>` streams `ChangeFeed` mutations from a local cluster
to a remote cluster. It is the building block for active-passive and
active-active multi-DC topologies.

Each cluster runs N replicators — one per remote peer cluster. The replicator
consumes one `ChangeFeed` per locally-owned partition, calls your `apply`
callback with each mutation, and advances a durable cursor only after the
remote acknowledges the write. On restart it resumes from the saved cursor.
Replay loops are prevented by the `originClusterId` tag carried on each
mutation: a mutation originating from cluster A is skipped if it arrives at A
via a relay through cluster B.

## When to use

| Scenario | Guidance |
|---|---|
| Active-passive DR: replicate writes to a standby DC | One `CrossDCReplicator` per partition, `apply` = gRPC to standby |
| Active-active: bidirectional replication | Two replicators (A→B and B→A); loop prevention via `originClusterId` |
| Monitor replication lag per partition | `lag()` → `CrossDCLagSample[]` per partition |
| Pause and resume replication | `stop()` then `start()` is NOT supported (stopped replicators cannot restart); create a new instance |
| Test without a real remote cluster | Supply an in-memory `apply` callback + `InMemoryCrossDCCursorStore` |

## Construction

```ts
import { CrossDCReplicator, InMemoryCrossDCCursorStore } from 'distributed-core';
import type { CrossDCReplicatorOptions } from 'distributed-core';

const replicator = new CrossDCReplicator({
  localClusterId: 'us-east-1',
  remoteClusterId: 'eu-west-1',

  // One ChangeFeed per locally-owned partition
  sourceFeeds: partitions.map((p) => p.changeFeed),

  // Durable cursor store — persists per (partition, remoteCluster)
  cursorStore: new MyKVStoreCursorStore(),   // or InMemoryCrossDCCursorStore for tests

  // Called for each mutation — implement your transport here
  apply: async (remoteClusterId, mutation) => {
    await grpcClient.applyMutation(remoteClusterId, mutation);
  },

  metrics: metricsRegistry,

  // Retry backoff defaults: 50ms → 5000ms
  initialBackoffMs: 50,
  maxBackoffMs: 5_000,
});
```

`localClusterId` and `remoteClusterId` must differ — the constructor throws
if they are the same.

## Lifecycle

```ts
// Start replication — loads cursors, subscribes to feeds, spawns per-partition loops
await replicator.start();
// → resolves once cursors are loaded and loops are spawned

// Stop — aborts all in-flight iteration, awaits all loops
await replicator.stop();
```

`start()` is idempotent. A stopped replicator **cannot be restarted** — create
a new instance to resume replication.

## Monitoring lag

```ts
const samples = await replicator.lag();
// [
//   { partitionId: 'shard-0', lag: 17, opaque: false },
//   { partitionId: 'shard-1', lag: 0,  opaque: false },
// ]
```

`lag` is the number of mutations behind the source feed's current cursor.
`opaque: true` means the cursor format is not a plain integer (e.g. a UUID
or composite key); in that case `lag` is reported as `0` and should not
be treated as a numeric backlog.

## Loop prevention

Every mutation carries `originClusterId`. When cluster B receives a mutation
from cluster A and replicates it onward (in an active-active topology), cluster
A's own replicator recognises it as originating locally and skips it. This
prevents infinite relay loops without any coordination protocol.

You must wire the `originClusterId` field when publishing mutations into your
local change feed for the loop detection to work:

```ts
// On the remote side when applying a mutation:
await changeFeed.publish({
  ...mutation,
  // Keep the original originClusterId — do NOT replace with remoteClusterId
});
```

## Cursor store

The cursor marks where each partition's replication has reached. The replicator
saves the cursor only after `apply` succeeds — ensuring at-least-once delivery
on restart.

```ts
import type { CrossDCCursorStore, Cursor, PartitionId, ClusterId } from 'distributed-core';

// Implement a durable cursor store (e.g. backed by a KVStore or database)
class KVStoreCursorStore implements CrossDCCursorStore {
  async load(partitionId: PartitionId, remoteClusterId: ClusterId): Promise<Cursor | null> {
    return (await kv.get(`cursor:${remoteClusterId}:${partitionId}`)) ?? null;
  }

  async save(partitionId: PartitionId, remoteClusterId: ClusterId, cursor: Cursor): Promise<void> {
    await kv.put(`cursor:${remoteClusterId}:${partitionId}`, cursor);
  }
}
```

For tests, use `InMemoryCrossDCCursorStore`:

```ts
import { InMemoryCrossDCCursorStore } from 'distributed-core';

const cursorStore = new InMemoryCrossDCCursorStore();
```

## Retry behavior

When `apply` throws, the replicator retries with exponential backoff
(`initialBackoffMs` → `maxBackoffMs`). The cursor is **not** advanced until
`apply` succeeds, so on restart or after a transient failure the same mutation
is re-attempted. Implement idempotency on the remote side to handle retries
safely.

The per-partition loops are independent — a failure in one partition does not
block others.

## Metrics

When `metrics` is supplied:

| Metric | Labels | Meaning |
|---|---|---|
| `crossdc.mutations.applied` | `{local, remote}` | Successful `apply` calls |
| `crossdc.mutations.failed` | `{local, remote}` | `apply` attempts that threw (before retry) |
| `crossdc.mutations.skipped` | `{local, remote}` | Mutations skipped due to loop prevention |
| `crossdc.apply.duration` | `{local, remote}` | Histogram of `apply` call latency (ms) |
| `crossdc.lag` | `{local, remote, partition}` | Current lag gauge per partition |

## Operational notes

- **At-least-once delivery.** The cursor advances only on successful `apply`.
  A transient remote failure will cause the same mutation to be re-delivered
  after the backoff. Make `apply` idempotent.
- **Stopped replicators cannot restart.** If you need to pause replication,
  call `stop()` and create a new `CrossDCReplicator` instance with the same
  `cursorStore` when ready to resume.
- **Many-to-many topology.** Each direction is a separate `CrossDCReplicator`
  instance. A 3-cluster ring (A↔B↔C↔A) requires 6 replicators (2 per cluster).
- **`InMemoryCrossDCCursorStore` is for tests only.** Cursors are lost on
  restart. Use a durable `KVStore` or database-backed implementation in
  production.
- **Source feeds must be per-partition.** Each `ChangeFeed` in `sourceFeeds`
  must correspond to exactly one partition. Mixing multiple partitions in one
  feed breaks lag accounting and cursor isolation.
- **`apply` is called sequentially per partition.** Within one partition,
  mutations are delivered in order and the next mutation is not sent until
  the previous one resolves. Across partitions, delivery is parallel.
