# Pattern: Quorum Read/Write (Dynamo-style)

**Primitives:** `RequestCoordinator`, `QuorumProtocol`, `quorumFanOut`,
`ConsistencyLevel`, `QuorumNotReachedError`, `computeZoneAwareThreshold`

**When to use:** You're building a data path that fans out reads or
writes to partition replicas and needs tunable consistency — ONE (lowest
latency), QUORUM (majority), or ALL (strongest, sync all replicas). For
multi-AZ you can add LOCAL_QUORUM (majority within the local zone) or
EACH_QUORUM (majority in every zone).

These two primitives compose cleanly:
- **`RequestCoordinator` (B1)** — stateless shell: resolve partition →
  validate consistency level → hand off to FanOut.
- **`QuorumProtocol` (B2)** — Dynamo fan-out: dispatch to N replicas in
  parallel, await the configured ack threshold, stash hints for laggards.

---

## ConsistencyLevel reference

| Level | Acks required | Protocol | Notes |
|---|---|---|---|
| `'ONE'` | 1 (any replica) | Quorum, Raft | Lowest latency; stale reads possible |
| `'QUORUM'` | ⌊N/2⌋ + 1 | Quorum | Standard majority |
| `'ALL'` | All replicas | Quorum only | Highest durability; not supported by Raft |
| `'LINEAR'` | Leader commit | Raft only | Linearizable; not supported by Quorum |
| `'LOCAL_QUORUM'` | Majority in local zone | Quorum | Low cross-zone latency; AZ-local writes |
| `'EACH_QUORUM'` | Majority in every zone | Quorum | Strongest multi-AZ guarantee |

---

## Full composition — coordinator + quorum protocol

```typescript
import {
  RequestCoordinator,
  QuorumProtocol,
  quorumFanOut,
  QuorumNotReachedError,
  firstWinsAggregator,
} from 'distributed-core';

// Step 1 — define your per-replica RPC
type KVRequest = { key: string; value?: string };
type KVResponse = { value: string | null; version: number };

const replicaOp = async (
  nodeId: string,
  req: KVRequest,
  signal: AbortSignal,
): Promise<KVResponse> => {
  return await fetchFromReplica(nodeId, req, { signal });
};

// Step 2 — choose an aggregator (read-repair logic lives here)
const latestVersionAggregator = {
  aggregate(responses: readonly KVResponse[]): KVResponse {
    return responses.reduce((a, b) => (b.version > a.version ? b : a));
  },
};

// Step 3 — wire QuorumProtocol
const quorum = new QuorumProtocol<KVRequest, KVResponse>({
  replicaOp,
  aggregator: latestVersionAggregator,
  handoff: hhq,      // HintedHandoffQueue — stashes hints for laggard replicas
  localNodeId: nodeId,
  metrics,
});

// Step 4 — wrap as FanOut and pass to RequestCoordinator
const coordinator = new RequestCoordinator<KVRequest, KVResponse>({
  resolvePartition: (req) => partitionMap.get(req.key) ?? null,
  fanOut: quorumFanOut(quorum, { timeoutMs: 5_000 }),
  metrics,
});

// Step 5 — issue a coordinated read
try {
  const result = await coordinator.coordinate(
    { key: 'session:abc' },
    { consistency: 'QUORUM', timeoutMs: 5_000 },
  );
  console.log(result.value);
} catch (e) {
  if (e instanceof QuorumNotReachedError) {
    // required = threshold; received = how many responded before timeout
    logger.warn({ required: e.required, received: e.received }, 'quorum miss');
  }
  throw e;
}
```

---

## Simple reads: `firstWinsAggregator`

For writes, or reads where any replica is authoritative (e.g.
consistency=`'ONE'`), use the built-in `firstWinsAggregator`:

```typescript
import { firstWinsAggregator } from 'distributed-core';

const quorum = new QuorumProtocol<WriteReq, WriteAck>({
  replicaOp: writeToReplica,
  aggregator: firstWinsAggregator as ResponseAggregator<WriteAck>,
  handoff: hhq,
  localNodeId: nodeId,
});
```

---

## Zone-aware consistency

Pass `zoneTopology` + `localZone` to enable `LOCAL_QUORUM` /
`EACH_QUORUM`. The protocol delegates ack-threshold computation to
`computeZoneAwareThreshold` internally.

```typescript
import { ZoneTopology } from 'distributed-core';

const zoneTopology: ZoneTopology = {
  // nodeId → zone name — build from cluster membership
  zoneOf: (nodeId) => nodesByZone.get(nodeId) ?? 'unknown',
  zones: () => ['us-east-1a', 'us-east-1b', 'us-east-1c'],
};

const quorum = new QuorumProtocol<KVRequest, KVResponse>({
  replicaOp,
  aggregator: latestVersionAggregator,
  handoff: hhq,
  localNodeId: nodeId,
  zoneTopology,
  localZone: 'us-east-1a',  // resolved after cluster starts
});

// LOCAL_QUORUM — only fans out to replicas in localZone; majority ACK required
const result = await coordinator.coordinate(req, { consistency: 'LOCAL_QUORUM' });

// EACH_QUORUM — fans out to all replicas; majority in EVERY zone required
const result2 = await coordinator.coordinate(req, { consistency: 'EACH_QUORUM' });
```

`LOCAL_QUORUM` avoids cross-AZ round-trips on writes — latency matches
intra-zone RPCs. Use `EACH_QUORUM` when you need all AZs to acknowledge
(strongest multi-region guarantee; highest latency).

---

## Partition shape

`resolvePartition` must return a `Partition<K>` — the protocol reads
`partition.nodes.owner` + `partition.nodes.replicas` to build the
dispatch set. The `replicationPolicy.kind` also gates which consistency
levels are valid:

```typescript
import type { Partition, ReplicationPolicy } from 'distributed-core';

const partition: Partition<string> = {
  id: 'p0',
  keyRange: { lo: null, hi: null },
  nodes: {
    owner: 'node-1',
    replicas: ['node-2', 'node-3'],
  },
  replicationPolicy: { kind: 'quorum', replicationFactor: 3 },
};
```

Passing a `raft` replication policy and requesting `'ALL'` throws
`UnsupportedConsistencyError` at the coordinator level — the library
rejects the mismatch before any RPC is issued.

---

## Error handling

```typescript
import {
  QuorumNotReachedError,
  UnsupportedConsistencyError,
  PartitionNotFoundError,
  CoordinatorTimeoutError,
} from 'distributed-core';

try {
  await coordinator.coordinate(req, { consistency: 'QUORUM' });
} catch (e) {
  if (e instanceof QuorumNotReachedError) {
    // Threshold not met within timeoutMs — check e.required / e.received
  } else if (e instanceof CoordinatorTimeoutError) {
    // coordinator.coordinate() timed out at the top level
  } else if (e instanceof PartitionNotFoundError) {
    // resolvePartition returned null — route the request elsewhere
  } else if (e instanceof UnsupportedConsistencyError) {
    // consistency level incompatible with the replication policy
  }
}
```

---

## Hints for laggard replicas

Replicas that do not ack within the timeout are NOT dropped — the
protocol enqueues a hint in the `HintedHandoffQueue`. When the replica
recovers, the hint drains and it catches up. This is the same substrate
that `HintedHandoffQueue` uses for node-recovered events:

```typescript
// Hints accumulate while replicas are slow/offline
const pendingHints = await hhq.sizeFor('node-3');

// When node-3 recovers, drain manually (or let Cluster.create() do it):
for await (const hint of hhq.drain('node-3')) {
  await applyHintToReplica('node-3', hint.payload);
  await hhq.ack(hint.id);
}
```

See `docs/patterns/hinted-handoff.md` for the full handoff API.

---

## See also

- `src/cluster/coordinator/RequestCoordinator.ts` — B1 coordinate() API
- `src/cluster/quorum/QuorumProtocol.ts` — B2 execute(), hint stashing
- `src/cluster/quorum/quorumFanOut.ts` — FanOut adapter
- `src/cluster/quorum/types.ts` — ReplicaOp, ResponseAggregator, errors
- `src/cluster/consistency/types.ts` — ConsistencyLevel enum
- `src/cluster/consistency/ZoneAwareConsistency.ts` — computeZoneAwareThreshold
- `docs/patterns/hinted-handoff.md` — HintedHandoffQueue for laggard hints
- `docs/patterns/resource-routing.md` — ResourceRouter partition ownership
