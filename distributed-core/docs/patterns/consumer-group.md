# Pattern — consumer-group fan-out (ConsumerGroup + Assignor + OffsetStore)

This is the recipe for Kafka-shaped partitioned fan-out: multiple workers each
own a slice of the partition space, rebalance when the member set changes, and
resume from the last committed offset after a restart or failover.

**The library does NOT pick the queue backend.** `ConsumerGroup` coordinates
_who owns which partition_ — reading messages from those partitions is the
consumer's responsibility (wire a `BatchedQueue`, `ChangeFeed`, or any other
readable surface per partition).

---

## What problem this solves

You have a set of partitions (e.g. `["p0","p1","p2","p3"]`) and a pool of
workers. You want:

- Each partition owned by exactly one worker at any time.
- Automatic re-assignment when a worker joins, leaves, or times out.
- Workers that restart picking up where they left off (resumable offset).
- No split-brain: the rebalance is serialised through a state machine (in-memory
  or Raft-backed).

---

## Core primitives

| Concern | Primitive |
|---|---|
| Partition ownership + rebalance | `ConsumerGroup` / `InMemoryConsumerGroup` |
| Deterministic partition-to-member mapping | `Assignor` (via `RangeAssignor` or `RoundRobinAssignor`) |
| Resume position after restart | `OffsetStore` / `InMemoryOffsetStore` |

---

## Lifecycle

```
worker boots
  └─ group.join({ memberId, subscriptions? })
       → JoinResult { generation, partitions, committedOffsets? }
           ├─ seek each partition to committedOffsets[p] (or earliest if null)
           └─ start consuming each assigned partition

while alive
  └─ group.heartbeat(memberId)   // call every sessionTimeoutMs / 3

another worker joins / leaves
  └─ 'rebalance' event fires
       └─ stop consuming old partitions
          │   ├─ commit in-flight offsets first
          │   └─ release resources
          └─ start consuming newly assigned partitions (seek to committed offset)

worker shuts down
  └─ commit final offsets
     └─ group.leave(memberId)
```

---

## Minimal wiring example

```typescript
import {
  InMemoryConsumerGroup,
  RangeAssignor,
  InMemoryOffsetStore,
} from 'distributed-core';

const partitions = ['p0', 'p1', 'p2', 'p3'];
const offsetStore = new InMemoryOffsetStore();

const group = new InMemoryConsumerGroup({
  groupId: 'my-worker-group',
  assignor: new RangeAssignor(),
  partitions,
  sessionTimeoutMs: 30_000,   // evict member after 30 s of silence
  offsetStore,                // optional — omit for stateless consumers
});

const MEMBER = 'worker-1';
const { generation, partitions: mine, committedOffsets } = await group.join({ memberId: MEMBER });

// Seek each partition to its last committed offset (or earliest if null).
for (const p of mine) {
  const committed = committedOffsets?.get(p) ?? null;
  const startOffset = committed?.offset ?? 0;
  consumePartition(p, startOffset);
}

// React to future rebalances.
group.on('rebalance', async (evt) => {
  const nowMine = evt.assignment
    .find(([m]) => m === MEMBER)?.[1] ?? [];
  await stopAllConsumers();
  for (const p of nowMine) {
    const committed = await offsetStore.fetch('my-worker-group', p);
    consumePartition(p, committed?.offset ?? 0);
  }
});

// Heartbeat loop.
const hbInterval = setInterval(
  () => group.heartbeat(MEMBER),
  10_000,
);

// Shutdown path.
async function shutdown() {
  clearInterval(hbInterval);
  await commitAllOffsets();
  await group.leave(MEMBER);
}
```

---

## Assignor choice

| Assignor | Behaviour | When to use |
|---|---|---|
| `RangeAssignor` | Each member gets a contiguous block. First `partitions % members` members get one extra. | When partition locality matters (e.g. ordered processing within a key range). |
| `RoundRobinAssignor` | Partition `i` → `members[i % count]`. More even distribution. | When even load matters more than locality. |

Both are deterministic: they sort inputs internally so every Raft replica that
applies the same rebalance command computes identical assignments.

---

## Offset commit discipline

Commit offsets **after** processing, not before — this gives at-least-once
delivery. For exactly-once, wrap the commit and the side-effect in the same
transaction (e.g. KVStore batched write).

```typescript
for (const message of batch) {
  await processSideEffect(message);
  // commit after the side-effect succeeds
  await offsetStore.commit('my-worker-group', message.partitionId, {
    offset: message.offset,
    committedAtMs: Date.now(),
  });
}
```

---

## Testing with InMemoryConsumerGroup

`InMemoryConsumerGroup` is the single-node, in-process reference impl — no
Raft, no network. Use it in unit tests without spinning up a cluster:

```typescript
const group = new InMemoryConsumerGroup({
  groupId: 'test-group',
  assignor: new RoundRobinAssignor(),
  partitions: ['a', 'b'],
  sessionTimeoutMs: 5_000,
});

const r1 = await group.join({ memberId: 'w1' });
const r2 = await group.join({ memberId: 'w2' });
// after the second join a rebalance fires; each member owns 1 partition
```

For replicated deployments, `RaftConsumerGroup` wraps the same `ConsumerGroup`
contract over a `RaftNode` — the shape is identical, just backed by Raft log
consensus instead of an in-process state machine.

---

## See also

- [`docs/patterns/job-queue.md`](./job-queue.md) — full SQS-shaped job queue that composes ConsumerGroup with BatchedQueue, DLQ, and Inspector
- [`docs/patterns/distributed-lock.md`](./distributed-lock.md) — when you need mutual exclusion rather than partition assignment
