# Pattern: RangePartitioner

**Primitive:** `RangePartitioner<K>`

**When to use:** You need to shard an ordered key domain into contiguous
ranges — like Cassandra token ranges or DynamoDB partition keys. Each
shard (partition) owns a `[lo, hi)` key interval, can be split at a
specific key as load grows, and two adjacent shards can be merged when
load shrinks.

Use `RangePartitioner` over `HashPlacement` when:
- Key ordering matters (range scans, sorted iteration).
- You want to co-locate adjacent keys on the same node.
- You need split/merge to dynamically reshape partitions.

Use `HashPlacement` when ordering doesn't matter and you want even
probabilistic distribution without managing partition boundaries.

---

## Creating a partitioner

Pass a `compare` function that defines the total order for your key type.

```typescript
import { RangePartitioner } from 'distributed-core';
import type { Partition } from 'distributed-core';

// String keys: lexicographic order
const partitioner = new RangePartitioner<string>({
  compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  partitions: [
    {
      id: 'p0',
      keyRange: { lo: null, hi: 'n' },    // null = unbounded
      owner: 'node-1',
      replicas: ['node-2', 'node-3'],
      replicationPolicy: { kind: 'quorum', replicationFactor: 3 },
      version: 1,
    },
    {
      id: 'p1',
      keyRange: { lo: 'n', hi: null },     // null hi = unbounded above
      owner: 'node-2',
      replicas: ['node-1', 'node-3'],
      replicationPolicy: { kind: 'quorum', replicationFactor: 3 },
      version: 1,
    },
  ],
});
```

Range semantics: `lo` is inclusive, `hi` is exclusive. `null` lo = unbounded below;
`null` hi = unbounded above. A single catch-all partition uses `{ lo: null, hi: null }`.

---

## Routing a key

```typescript
// O(log N) binary search over sorted partition list
const partition = partitioner.partitionForKey('madrid');
if (partition === null) {
  throw new Error('no partition for key');
}
// partition.owner — nodeId that owns this key range
// partition.replicas — additional replicas for replication
```

---

## Split: subdivide a hot partition

When a partition becomes a hotspot, split it at a chosen key. Both
halves inherit the owner, replicas, and replication policy:

```typescript
// Split p1 at key 's' → p1-l covers [n, s) and p1-r covers [s, ∞)
const [left, right] = partitioner.split('p1', 's');
// left.id = 'p1-l', left.keyRange = { lo: 'n', hi: 's' }
// right.id = 'p1-r', right.keyRange = { lo: 's', hi: null }

// After split, route new keys to the correct shard:
const target = partitioner.partitionForKey('tokyo');  // → p1-r
```

---

## Merge: consolidate light partitions

When two adjacent partitions are under-loaded, merge them. They must
be adjacent (left.hi === right.lo), have the same owner, and the same
replication policy:

```typescript
// Merge p1-l and p1-r back into one partition
const merged = partitioner.merge('p1-l', 'p1-r');
// merged.id = 'p1-l+p1-r'
// merged.keyRange = { lo: 'n', hi: null }
// merged.version = max(left.version, right.version) + 1
```

Throws if the partitions are not adjacent or if owner / replicas differ.

---

## Snapshot — point-in-time view for persistence

`snapshot()` returns an immutable `PartitionMap` that does not observe
further mutations. Use it for persistence, routing cache, or inspection:

```typescript
const snap = partitioner.snapshot();

// Iterate all partitions
for (const p of snap.list()) {
  console.log(p.id, p.keyRange, p.owner);
}

// Key lookup on the frozen snapshot
const p = snap.partitionForKey('oslo');

// Lookup by id
const p2 = snap.byId('p0');

// Version counter — increments on every split/merge
console.log(snap.version);

// Persist: serialize snapshot to WAL or KV
await walWriter.append({ entityId: 'partition-map', metadata: { snap: JSON.stringify(snap.list()) } });
```

---

## Wiring with RequestCoordinator

`RangePartitioner` is the natural `resolvePartition` function for
`RequestCoordinator`. Key lookup routes a request to its owning
partition, then the coordinator fans out via `quorumFanOut`:

```typescript
import {
  RangePartitioner,
  RequestCoordinator,
  QuorumProtocol,
  quorumFanOut,
} from 'distributed-core';

type KVReq = { key: string; value?: string };
type KVResp = { value: string | null; version: number };

const partitioner = new RangePartitioner<string>({ compare, partitions });

const quorum = new QuorumProtocol<KVReq, KVResp>({
  replicaOp: async (nodeId, req, signal) => fetchFromReplica(nodeId, req, { signal }),
  aggregator: { aggregate: (rs) => rs.reduce((a, b) => b.version > a.version ? b : a) },
  handoff: hhq,
  localNodeId: nodeId,
  metrics,
});

const coordinator = new RequestCoordinator<KVReq, KVResp>({
  resolvePartition: (req) => partitioner.partitionForKey(req.key),
  fanOut: quorumFanOut(quorum),
  metrics,
});

// Route and replicate a read at QUORUM consistency
const result = await coordinator.coordinate(
  { key: 'user:42' },
  { consistency: 'QUORUM', timeoutMs: 5_000 },
);
```

---

## Numeric keys

For numeric keys (e.g. 64-bit user IDs), pass a numeric comparator:

```typescript
const partitioner = new RangePartitioner<number>({
  compare: (a, b) => a - b,
  partitions: [
    { id: 'p0', keyRange: { lo: null, hi: 1_000_000 }, owner: 'node-1',
      replicas: ['node-2'], replicationPolicy: { kind: 'quorum', replicationFactor: 2 }, version: 1 },
    { id: 'p1', keyRange: { lo: 1_000_000, hi: null }, owner: 'node-2',
      replicas: ['node-1'], replicationPolicy: { kind: 'quorum', replicationFactor: 2 }, version: 1 },
  ],
});

partitioner.partitionForKey(750_000);   // → p0 (node-1)
partitioner.partitionForKey(1_500_000); // → p1 (node-2)
```

---

---

## Partition primitives — makePartition and InMemoryPartitionMap

Use `makePartition` and `InMemoryPartitionMap` directly when you need to
manage a partition map without `RangePartitioner` — for example in tests, in
a custom routing layer, or when you receive partition records from an external
source.

### makePartition — immutable partition descriptor

```ts
import { makePartition } from 'distributed-core';
import type { Partition } from 'distributed-core';

const p: Partition<number> = makePartition({
  id: 'shard-0',
  keyRange: { lo: null, hi: 1_000_000 },  // null = unbounded
  owner: { id: 'node-1' },
  replicas: [{ id: 'node-2' }],
  replicationPolicy: { kind: 'quorum', replicationFactor: 2 },
  version: 1,           // defaults to 0
});
// Returned record is deeply frozen — safe to share across subsystems.
```

### InMemoryPartitionMap — mutable key→partition lookup

```ts
import { InMemoryPartitionMap } from 'distributed-core';

const map = new InMemoryPartitionMap<number>({
  compare: (a, b) => a - b,      // total order over key type
  partitions: [p0, p1],          // optional initial set
});

// Lookup
const partition = map.partitionForKey(750_000);
const all = map.list();          // sorted by keyRange.lo
const byId = map.byId('shard-0');

// Mutations (routing layer only — consumers use the read-only PartitionMap interface)
map.upsert(updatedPartition);    // bumps map.version if record changed
map.remove('shard-0');           // bumps map.version
const v: number = map.version;   // monotonic counter; used to detect stale snapshots
```

`upsert` is idempotent — reinserting a structurally identical partition does
NOT bump `version`. `RangePartitioner` builds its own `InMemoryPartitionMap`
internally; construct one directly only in custom routing layers or tests.

---

## See also

- `src/routing/RangePartitioner.ts` — full API; split/merge invariants
- `src/cluster/partition/` — Partition, KeyRange, PartitionMap types
- `docs/patterns/quorum-readwrite.md` — RequestCoordinator + QuorumProtocol composition
- `docs/patterns/resource-routing.md` — HashPlacement for unordered key routing
- `docs/patterns/hinted-handoff.md` — HintedHandoffQueue for replica hints
