# Leader-Follower Replication

`LeaderFollower<TCommand>` is an async single-leader replication primitive.
The leader submits commands, assigns sequence numbers, applies locally, and
streams `append` messages to followers — fire-and-forget (no acks, no quorum).

Use it when Raft is too heavy:

| Use case | Tool |
|---|---|
| Redis-style async master-replica | `LeaderFollower` |
| Sub-quorum-latency local reads | `LeaderFollower` (follower reads) |
| Strong-consistency write commit | `RaftGroup` — has quorum |
| Leader election / failover | `LeaderElection` (pair with `LeaderFollower`) |

The library does NOT provide:
- **Leader election** — caller decides who is leader
- **Quorum or acks** — followers may lag indefinitely
- **Persistent log** — use WAL if you need durability
- **Wire transport** — caller supplies a `LeaderFollowerTransport`

---

## Construction

```ts
import { LeaderFollower } from 'distributed-core';
import type { LeaderFollowerOptions } from 'distributed-core';

const opts: LeaderFollowerOptions<MyCommand> = {
  localNodeId: 'node-1',
  initialRole: 'leader',
  followers: ['node-2', 'node-3'],  // only matters when role is 'leader'

  // Called synchronously after seq assignment (leader) or on receive (follower)
  apply: (cmd, seq) => {
    stateMachine.apply(cmd, seq);
  },

  transport,                       // LeaderFollowerTransport<MyCommand>
  heartbeatIntervalMs: 1_000,      // default — leader-side heartbeat cadence

  // Optional — required for follower catch-up after gap detection
  snapshot: async () => stateMachine.serialize(),
  restore: async (state) => stateMachine.restore(state),

  metrics,                         // optional MetricsRegistry
};

const node = new LeaderFollower(opts);
await node.start();
```

---

## Leader path — submitting commands

```ts
// Assigns seq, applies locally, fires append to all followers (best-effort)
await node.submit({ type: 'SET', key: 'x', value: 42 });

// Current sequence pointer
console.log(node.lastAppliedSeq);  // number
console.log(node.role);            // 'leader' | 'follower'
console.log(node.followers);       // NodeId[]
```

`submit` resolves after local apply, NOT after followers acknowledge.
A send failure to a follower is silently swallowed — the follower will
catch up via snapshot when it eventually reconnects.

---

## Role transitions

```ts
// Follower → leader (e.g. after your election logic picks this node)
await node.promoteToLeader({ followers: ['node-2', 'node-3'] });

// Leader → follower (e.g. on receiving a higher-term message)
await node.demoteToFollower({ newLeader: 'node-2' });

// Leader-side: push a snapshot to a lagging follower
// (follower self-flags needsSnapshot when it detects a sequence gap)
if (remoteNode.needsSnapshot) {
  await node.requestSnapshot('node-3');
}
```

Follower-side observable state:

```ts
node.currentLeader       // last seen leader NodeId, or null
node.lastLeaderSeenMs    // wall-clock ms of last leader message
node.needsSnapshot       // true when a gap was detected — signal the leader
```

---

## Follower gap detection and snapshot catch-up

When a follower receives `seq > lastAppliedSeq + 1` it sets `needsSnapshot =
true` and discards the out-of-order append. The library does NOT automatically
signal the leader — the consumer must poll `needsSnapshot` and call
`requestSnapshot(followerId)` on the leader.

```ts
// On the follower node, poll periodically
if (followerNode.needsSnapshot) {
  // signal the leader over your out-of-band channel
  await api.requestSnapshotFrom(followerNode.currentLeader!, followerNode.localNodeId);
}

// On the leader, handle the request
await leaderNode.requestSnapshot(laggingFollowerId);
```

---

## Lifecycle

```ts
await node.start();  // registers inbound handler; starts heartbeat if leader
await node.stop();   // stops heartbeat; idempotent
```

---

## Testing with LeaderFollowerBus

`LeaderFollowerBus` + `InMemoryLeaderFollowerTransport` wire multiple nodes
together in-process for tests. Sends are delivered via microtask to match
real async-replication semantics.

```ts
import {
  LeaderFollowerBus, InMemoryLeaderFollowerTransport,
} from 'distributed-core';

const bus = new LeaderFollowerBus<MyCommand>();

const t1 = new InMemoryLeaderFollowerTransport('node-1', bus);
const t2 = new InMemoryLeaderFollowerTransport('node-2', bus);

const leader = new LeaderFollower({ localNodeId: 'node-1', initialRole: 'leader',
  followers: ['node-2'], apply, transport: t1 });
const follower = new LeaderFollower({ localNodeId: 'node-2', initialRole: 'follower',
  apply, transport: t2 });

await leader.start();
await follower.start();

await leader.submit({ type: 'SET', key: 'a', value: 1 });
// follower's apply fires asynchronously via microtask

// Simulate partition
t2.disconnect();
await leader.submit({ type: 'SET', key: 'b', value: 2 });

// Reconnect
t2.reconnect();
// follower will flag needsSnapshot on next out-of-order append

// Drop predicate (for test scenarios)
bus.dropFilter = (from, to, msg) => to === 'node-2' && msg.type === 'append';
```

`t.disconnect()` / `t.reconnect()` unregister/re-register from the bus,
simulating a crash/restart without tearing down the `LeaderFollower` instance.

---

## Metrics

| Metric | Type | Labels | Description |
|---|---|---|---|
| `leaderfollower.commands.applied` | counter | `node` | Commands applied (leader or follower path) |
| `leaderfollower.followers.active` | gauge | `node` | Followers configured on leader |
| `leaderfollower.lag` | gauge | `node`, `follower` | Estimated seq lag of each follower |

---

## Operational notes

- **No persistence.** Commands applied in memory only. Pair with `WALWriterImpl`
  in your `apply` function if durability is needed.
- **No failure detection.** Wire a `FailureDetector` or use `lastLeaderSeenMs`
  on followers to detect leader absence and trigger `promoteToLeader`.
- **`submit` is synchronous on the leader.** Sequence assignment and local
  `apply` both happen in-turn before the Promise resolves. Callers that need
  a serialized submit queue should `await` each call.
- **Heartbeats are unref'd.** An idle leader node does not hold the Node.js
  event loop open.

## See also

- `src/cluster/replication/leaderFollower/LeaderFollower.ts`
- `src/cluster/replication/leaderFollower/InMemoryLeaderFollowerTransport.ts`
- `docs/patterns/leader-election.md` — Raft-based leader election
- `docs/patterns/raft.md` — if you need quorum/strong consistency
- `docs/patterns/write-ahead-log.md` — add durability to the apply function
