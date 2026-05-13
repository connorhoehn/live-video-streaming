# Request Coordinator

`RequestCoordinator<TReq, TResp>` is a generic, protocol-agnostic coordinator
that decouples the routing concern (resolve partition, validate consistency,
apply timeout) from the protocol concern (how to fan out to replicas). You
supply a `resolvePartition` callback and a `FanOut` function; the coordinator
handles the rest.

Raft, quorum reads/writes, and any custom replication strategy all plug in
through the same `FanOut` seam.

## When to use

| Scenario | Guidance |
|---|---|
| Raft or quorum writes on a partitioned KV store | `RequestCoordinator` routes to the right partition; your `FanOut` proposes to Raft / quorum |
| Cluster-wide atomic CAS | Compose `VersionedKVStoreCAS` with `RequestCoordinator` + Raft |
| Per-call timeout across any replicated operation | `coordinate(req, { timeoutMs })` — coordinator fires `AbortSignal` and throws `CoordinatorTimeoutError` |
| Fail fast on unsupported consistency levels | Coordinator checks policy vs. level before invoking `FanOut` |
| Uniform `coordinator.*` metrics across all protocols | Pass `metrics` once; every `coordinate()` call records outcome, labels, and latency |

## Construction

```ts
import {
  RequestCoordinator,
  PartitionNotFoundError,
  CoordinatorTimeoutError,
} from 'distributed-core';
import type { FanOut } from 'distributed-core';

type WriteReq = { key: string; value: string };
type WriteResp = { version: number };

const coordinator = new RequestCoordinator<WriteReq, WriteResp>({
  // Map a request to its partition. Return null/undefined to throw PartitionNotFoundError.
  resolvePartition: (req) => partitionMap.get(shardKey(req.key)) ?? null,

  // Protocol implementation. Receives the partition, consistency level,
  // request payload, and an AbortSignal that fires on coordinator timeout.
  fanOut: async (partition, consistency, req, signal) => {
    const replicas = partition.replicas;
    return raftPropose(replicas, req, { consistency, signal });
  },

  metrics: metricsRegistry,  // optional
});
```

## Coordinating a request

```ts
import type { CoordinateOptions } from 'distributed-core';

const opts: CoordinateOptions = {
  consistency: 'QUORUM',  // 'ONE' | 'QUORUM' | 'ALL' | 'LINEAR'
  timeoutMs: 3000,        // optional; omit for no timeout
};

const result = await coordinator.coordinate({ key: 'room:1', value: 'open' }, opts);
// result: { version: 7 }
```

The coordinator runs four steps in order:

1. **Resolve partition** — calls `resolvePartition(req)`. Throws
   `PartitionNotFoundError` if the result is null/undefined.
2. **Validate consistency** — checks the consistency level against the
   partition's `replicationPolicy`. Throws `UnsupportedConsistencyError` on
   incompatible combinations (see table below).
3. **Wire timeout** — if `timeoutMs` is set, creates an `AbortController` and
   fires it after the deadline; fan-out sees `signal.aborted`.
4. **Invoke fan-out** — calls your `FanOut` function. On success, returns the
   response. On timeout, throws `CoordinatorTimeoutError`. On other errors,
   re-throws from the fan-out.

## Consistency × replication policy matrix

| Policy | ONE | QUORUM | ALL | LINEAR |
|---|---|---|---|---|
| `'raft'` | ✓ | ✓ | — | ✓ (read-index) |
| `'quorum'` | ✓ | ✓ | ✓ | — |
| `'single'` | ✓ | ✓ | ✓ | ✓ |

`'—'` throws `UnsupportedConsistencyError` before the fan-out is called.

## Error handling

```ts
import {
  PartitionNotFoundError,
  CoordinatorTimeoutError,
  UnsupportedConsistencyError,
} from 'distributed-core';

try {
  await coordinator.coordinate(req, { consistency: 'QUORUM', timeoutMs: 2000 });
} catch (err) {
  if (err instanceof PartitionNotFoundError) {
    // resolvePartition returned null — the request cannot be routed
  }
  if (err instanceof CoordinatorTimeoutError) {
    // err.timeoutMs — configured deadline
    // err.cause     — the abort cause when available
  }
  if (err instanceof UnsupportedConsistencyError) {
    // consistency level not supported by the partition's replication policy
  }
}
```

## FanOut type

```ts
import type { FanOut, Partition } from 'distributed-core';

// Full signature
type FanOut<TReq, TResp> = (
  partition: Partition<unknown>,
  consistency: ConsistencyLevel,
  req: TReq,
  signal: AbortSignal,
) => Promise<TResp>;
```

The coordinator is protocol-agnostic — it passes the resolved `Partition`,
the requested `ConsistencyLevel`, the original request, and an `AbortSignal`
to your `FanOut`. The fan-out is the only place where protocol-specific logic
lives.

## Composing with VersionedKVStoreCAS for distributed CAS

`VersionedKVStoreCAS` serializes CAS within a single process. For
cluster-wide atomicity, route through `RequestCoordinator` + Raft:

```ts
const coordinator = new RequestCoordinator<CASReq, CASResp>({
  resolvePartition: (req) => partitionMap.get(req.key),
  fanOut: async (partition, consistency, req, signal) => {
    // Propose to the Raft leader for this partition
    return raftClient.propose(partition.leaderId, req, { signal });
    // The Raft state machine runs VersionedKVStoreCAS.cas() on apply
  },
  metrics,
});
```

## Metrics

When `metrics` is supplied:

| Metric | Labels | Meaning |
|---|---|---|
| `coordinator.requests.total` | `{consistency, partitionId, outcome}` | All `coordinate()` calls |
| `coordinator.requests.errors` | `{consistency, partitionId, outcome}` | Failed calls (outcome ≠ `'success'`) |
| `coordinator.request.duration` | `{consistency, partitionId, outcome}` | Latency per call (ms), histogram |

`outcome` values: `'success'`, `'timeout'`, `'error'`, `'unsupported_consistency'`.

## Operational notes

- **Stateless except metrics accumulators.** A single `RequestCoordinator`
  instance is safe to share across concurrent callers. No per-request or
  per-partition state is held in the coordinator itself.
- **`resolvePartition` is called on every `coordinate()`.** Keep it O(1) —
  a map lookup against a pre-maintained partition table, not a network call.
- **Timeout fires an `AbortSignal`, not a hard kill.** The fan-out receives
  `signal` and is responsible for respecting it. If the fan-out ignores the
  signal, the coordinator still throws `CoordinatorTimeoutError` when it
  sees the timer fire — but the fan-out work continues in the background
  until it settles.
- **`UnsupportedConsistencyError` is a call-site misconfiguration.** Detect
  these in tests, not production retries — they indicate a mismatch between
  the requested consistency level and the partition's replication policy.
- **The coordinator does not retry.** Retry logic (backoff, jitter) belongs
  in the caller or the fan-out. The coordinator exposes clean error types
  so retry logic can distinguish transient from permanent failures.
