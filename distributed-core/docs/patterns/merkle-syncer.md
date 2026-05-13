# Merkle Syncer

Use `MerkleSyncer<K, V>` as a background anti-entropy process between replicas
of a KVStore partition. Each replica builds a Merkle tree over its local
content; the syncer compares trees pairwise, finds divergent key ranges, and
writes the winning values to the local store. After partitions, dropped writes,
or replica divergence, the syncer silently repairs without blocking normal reads
and writes.

## When to use

| Scenario | Guidance |
|---|---|
| Replicated KVStore: eventual consistency repair | One `MerkleSyncer` per partition per node; `intervalMs: 30_000` |
| Post-partition reconciliation | Call `await syncer.sync()` immediately after partition heals |
| Cassandra-style read-repair complement | Run alongside primary replication; syncer handles the gaps |
| Audit: how many keys diverged? | `SyncResult.keysRepaired` from `sync()` |

**C1 constraint (current):** the syncer writes to the LOCAL store only —
bidirectional repair (pushing local state to remote) is a follow-up. Divergent
remote keys will be repaired on the next sweep from that replica's perspective.

## Construction

```ts
import { MerkleSyncer } from 'distributed-core';

const syncer = new MerkleSyncer<string, Record<string, unknown>>({
  partition: {
    id: 'partition-0',
    keyRange: { lo: null, hi: null },  // entire key space
    replicas: ['node-1', 'node-2', 'node-3'],
    owner: 'node-1',
  },
  localNodeId: 'node-1',
  localStore: myKVStore,          // KVStore<K, V> — reads source-of-truth, written on repair
  intervalMs: 30_000,             // sweep cadence
  compare: (a, b) => a.localeCompare(b),  // key comparator

  // Transport: wire to your RPC layer (gRPC, HTTP, in-process for tests)
  fetchSubtree: async (replica, range) => {
    return rpcClient.call(replica, 'GET_MERKLE_SUBTREE', range);
  },
  fetchValues: async (replica, keys) => {
    return rpcClient.call(replica, 'GET_VALUES', keys);
  },

  // Conflict resolution: library does not impose LWW/CRDT choice
  resolve: {
    resolve(local, remote) {
      if (local === undefined) return remote;
      if (remote === undefined) return local;
      // LWW by updatedAt
      return local.updatedAt >= remote.updatedAt ? local : remote;
    },
  },

  metrics: metricsRegistry,  // optional
});
```

The library does NOT impose a transport. Wire `fetchSubtree` and `fetchValues`
to whatever RPC layer your cluster uses. For tests, point them at in-process
KVStore instances directly.

## Starting, stopping, and manual sync

```ts
await syncer.start();
// → first sweep fires after intervalMs

// Force an immediate sweep (e.g. post-partition heal):
const result = await syncer.sync();
// result: { keysCompared: 1240, keysRepaired: 3, bytesExchanged: 45600 }

// Graceful stop — cancels next scheduled tick, awaits any in-flight sweep
await syncer.stop();
```

`sync()` is idempotent under concurrency: if a sweep is already in flight,
the second call returns the same Promise (no concurrent sweeps). `start()`
throws if called after `stop()` — create a new instance to restart.

## ConflictResolver

The resolver receives `(local, remote)` — either may be `undefined` (key
present on one side but not the other). Return the winning value, or
`undefined` to delete the key locally:

```ts
// LWW by version number
const resolver: ConflictResolver<MyValue> = {
  resolve(local, remote) {
    if (local === undefined && remote === undefined) return undefined;
    if (local === undefined) return remote;
    if (remote === undefined) return local;
    return local.version >= remote.version ? local : remote;
  },
};

// CRDT: merge (e.g. last-write-wins register)
const resolver: ConflictResolver<LWWRegisterState> = {
  resolve(local, remote) {
    if (!local) return remote;
    if (!remote) return local;
    return local.ts >= remote.ts ? local : remote;
  },
};

// Tombstone: return undefined to delete keys present only remotely
const resolver: ConflictResolver<string> = {
  resolve(local, remote) {
    return local ?? remote;  // prefer local; if absent locally, repair from remote
  },
};
```

## Exposing the subtree endpoint (server side)

Each node must serve the `fetchSubtree` RPC so peers can compare trees:

```ts
// Express handler example
app.post('/antientropy/subtree', async (req, res) => {
  const { range } = req.body;
  const tree = await MerkleTree.build({
    store: localKVStore,
    range,
    leafSize: 256,
    compare: (a, b) => a.localeCompare(b),
  });
  res.json(tree);
});

app.post('/antientropy/values', async (req, res) => {
  const { keys } = req.body;
  const entries = await Promise.all(keys.map(async k => ({
    key: k, value: await localKVStore.get(k),
  })));
  res.json(entries.filter(e => e.value !== null));
});
```

## Metrics

When `metrics` is supplied, the syncer registers these counters and histograms
(all labeled `partition: <partition.id>`):

| Metric | Type | Meaning |
|---|---|---|
| `antientropy.sweeps.total` | Counter | Sweeps started |
| `antientropy.sweeps.errors` | Counter | Sweep-level + per-replica errors |
| `antientropy.keys.compared` | Counter | Keys examined across all replicas |
| `antientropy.keys.repaired` | Counter | Keys written to local store |
| `antientropy.bytes.exchanged` | Counter | Approximate bytes from remote replicas |
| `antientropy.sweep.duration` | Histogram | Duration of one sweep (ms) |

## Operational notes

- **One sweep at a time.** Concurrent `sync()` calls share the in-flight
  Promise. The timer skips a tick if a sweep is still running, then
  reschedules at the next `intervalMs`.
- **Per-replica isolation.** A failure fetching from one replica is counted
  as an error and skipped — the sweep continues with remaining replicas.
- **C1 writes local only.** The syncer repairs the local store from remote
  state. Pushing local state to remotes is a follow-up (C2). A partition that
  drops writes on *this* node will be repaired from a sibling node's syncer.
- **Timer is `.unref()`d.** The sweep timer does not keep the process alive.
  Safe to omit explicit `stop()` on graceful shutdown — but call it if you
  need to await the in-flight sweep before exiting.
- **`intervalMs` trade-off.** Shorter intervals catch divergence faster but
  increase read load on peers (every sweep calls `fetchSubtree` + `fetchValues`
  per divergent range per replica). Start at 30s; tune down if repair latency
  matters, up if peer load is a concern.
