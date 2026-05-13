# Pattern: Compare-and-Swap (CAS)

**Primitives:** `VersionedKVStoreCAS<K, V>`, `ConditionalProtocol<K, V>`,
`CASResult<V>`

**When to use:** You need atomic conditional writes — "update this value
only if it hasn't changed since I read it" — without holding a lock for
the full read-modify-write window. CAS is the optimistic alternative to
`DistributedLock`:

| Scenario | Use |
|---|---|
| Low-contention, short-lived update (inventory, counters) | CAS — retry on conflict |
| High-contention, multi-key critical section | `DistributedLock` |
| "Update config only if nobody changed it" | CAS `casVersion` |
| Single-process atomic update | `VersionedKVStoreCAS` |
| Cluster-wide atomic update | `VersionedKVStoreCAS` + `RequestCoordinator` + Raft |

---

## Wiring

`VersionedKVStoreCAS` wraps any `KVStore<K, { value: V; version: number }>`.
The value type in the store must carry a `version` field so CAS can read
both atomically:

```typescript
import { VersionedKVStoreCAS, MemoryKVStore } from 'distributed-core';
import type { VersionedValue } from 'distributed-core';

// KV store whose values carry a version
const store = new MemoryKVStore<string, VersionedValue<number>>();

const cas = new VersionedKVStoreCAS<string, number>({
  store,
  // Optional: custom equality predicate for value-CAS path
  valueEquals: (a, b) => a === b,  // default: deep JSON equality
});
```

---

## cas() — value-based compare-and-swap

Swap the value only if the current value equals `expected`:

```typescript
import type { CASResult } from 'distributed-core';

// Initial write: expected=undefined means "only if key is absent"
const r1: CASResult<number> = await cas.cas('stock:widget', undefined, 100);
// r1 = { kind: 'committed', value: 100, version: 1 }

// Decrement stock by 1 (optimistic concurrency)
async function decrementStock(key: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await store.get(key);
    const currentValue = current?.value ?? 0;

    const result = await cas.cas(key, currentValue, currentValue - 1);

    if (result.kind === 'committed') {
      return true;  // write landed
    }
    // result.kind === 'aborted' with reason 'mismatch'
    // result.current = what the store actually had
    // Retry with the observed value
  }
  return false;  // gave up after 3 attempts
}
```

`CASResult` is a discriminated union — always check `kind`:
- `{ kind: 'committed', value, version }` — swap succeeded; `version` is the post-write counter.
- `{ kind: 'aborted', reason: 'mismatch', current, currentVersion }` — precondition failed; `current` is what the store had.
- `{ kind: 'aborted', reason: 'unavailable', ... }` — underlying store error.

---

## casVersion() — version-based compare-and-swap

Swap only if the version matches a specific number. This is the
DynamoDB `ConditionExpression` / Cassandra Lightweight Transaction pattern:

```typescript
// Read first
const stored = await store.get('config:featureFlags');
const currentVersion = stored?.version ?? 0;
const currentValue = stored?.value ?? {};

// Mutate
const next = { ...currentValue, betaEnabled: true };

// Write-if-unchanged
const result = await cas.casVersion('config:featureFlags', currentVersion, next);

if (result.kind === 'committed') {
  console.log('config updated, new version:', result.version);
} else {
  // result.reason === 'mismatch' — someone else updated it between read and write
  console.warn('concurrent update; retry or discard');
}
```

`casVersion` is more efficient than `cas` when the value type is large —
it compares a single integer rather than doing a deep equality check.

---

## Idempotent write — "create if absent"

```typescript
// Create only if the key doesn't exist
const result = await cas.cas('session:abc', undefined, { userId: 'u1', createdAt: Date.now() });
if (result.kind === 'aborted') {
  // Key already exists — that's fine if this is a retry
  console.log('session already created');
}
```

---

## Retry loop with backoff

CAS conflicts are expected under contention. Wrap in a retry loop with
small jitter to avoid synchronized retries:

```typescript
async function atomicIncrement(key: string, by = 1): Promise<number> {
  const MAX_RETRIES = 10;
  for (let i = 0; i < MAX_RETRIES; i++) {
    const entry = await store.get(key);
    const cur = entry?.value ?? 0;
    const result = await cas.casVersion(key, entry?.version ?? 0, cur + by);
    if (result.kind === 'committed') return result.value as number;
    // Jitter: 10–50ms before retry
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 40));
  }
  throw new Error(`atomicIncrement: max retries exceeded for key ${key}`);
}
```

---

## Serialization guarantees

Within a single `VersionedKVStoreCAS` instance, calls to `cas()` and
`casVersion()` on the **same key** are serialized — each read-modify-write
runs strictly after the previous one finishes. This prevents two concurrent
calls from both reading "unmodified" and both succeeding.

This is **per-instance, single-process** serialization. For cluster-wide
atomicity, compose with `RequestCoordinator` + Raft:

```typescript
import {
  RequestCoordinator,
  VersionedKVStoreCAS,
  quorumFanOut,
  QuorumProtocol,
} from 'distributed-core';

// Each replica has its own VersionedKVStoreCAS; QuorumProtocol fans out.
// The Raft leader enforces linearizability at the cluster level.
const coordinator = new RequestCoordinator<CASReq, CASResult<V>>({
  resolvePartition: (req) => partitioner.partitionForKey(req.key),
  fanOut: raftFanOut(raftGroup),  // or quorumFanOut for AP CAS
  metrics,
});
```

---

## See also

- `src/cluster/conditional/ConditionalProtocol.ts` — interface + CASResult type
- `src/cluster/conditional/VersionedKVStoreCAS.ts` — reference impl + per-key serialization
- `docs/patterns/distributed-lock.md` — pessimistic alternative for multi-key critical sections
- `docs/patterns/quorum-readwrite.md` — RequestCoordinator for cluster-wide dispatch
- `docs/patterns/replayer.md` — idempotent replay using version-based CAS gates
