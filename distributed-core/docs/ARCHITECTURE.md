# Architecture

## Core idea

Ownership of named resources is the center of gravity. Every useful distributed primitive in this library reduces to "who owns this right now, and how do other nodes find out?" `EntityRegistry` is the local answer; `EntityRegistrySyncAdapter` is the cross-node layer. Everything else — locks, sessions, connections, leader election — is a specialization built on those two.

A single `EntityRegistry` + `EntityRegistrySyncAdapter` pair makes all primitives cluster-aware at once. None of the primitives above the foundation layer do their own cross-node sync; they rely entirely on registry events.

## The layering

```
┌─────────────────────────────────────────────────────────┐
│ Applications (examples/, user code)                      │
├─────────────────────────────────────────────────────────┤
│ Composition layer                                        │
│   SharedStateManager, ClusterLeaderElection,            │
│   AutoReclaimPolicy, FailureDetectorBridge,             │
│   ForwardingRouter, ForwardingServer, EventBus          │
├─────────────────────────────────────────────────────────┤
│ Primitive layer                                          │
│   ResourceRouter, DistributedSession,                   │
│   DistributedLock, QuorumDistributedLock,               │
│   ConnectionRegistry, LeaderElection                    │
├─────────────────────────────────────────────────────────┤
│ Foundation                                               │
│   EntityRegistry (InMemory | WAL | CRDT),               │
│   EntityRegistrySyncAdapter, PubSubManager,             │
│   ClusterManager, FailureDetector                       │
└─────────────────────────────────────────────────────────┘
```

Source locations:
- Foundation: `src/cluster/entity/`, `src/gateway/pubsub/`, `src/cluster/ClusterManager.ts`, `src/monitoring/FailureDetector.ts`
- Primitive layer: `src/routing/ResourceRouter.ts`, `src/cluster/locks/`, `src/cluster/sessions/`, `src/connections/ConnectionRegistry.ts`
- Composition layer: `src/gateway/state/SharedStateManager.ts`, `src/cluster/locks/ClusterLeaderElection.ts`, `src/routing/AutoReclaimPolicy.ts`, `src/cluster/failure/FailureDetectorBridge.ts`, `src/routing/ForwardingRouter.ts`, `src/routing/ForwardingServer.ts`, `src/messaging/EventBus.ts`

## Key design principles

**1. Pluggable storage.** Every `EntityRegistry`-based primitive works with any registry implementation. `InMemoryEntityRegistry` is zero-overhead for unit tests. `WriteAheadLogEntityRegistry` adds disk durability. `CrdtEntityRegistry` uses a CRDT for multi-master scenarios. Switch by passing a different registry to the constructor — no other code changes.

**2. Opt-in cross-node sync.** Attaching one `EntityRegistrySyncAdapter` to a registry makes every primitive built on that registry cluster-aware. Without the adapter, you get local-only semantics, which is exactly what you want in unit tests. The adapter subscribes to `entity:created`, `entity:updated`, `entity:deleted`, and `entity:transferred` events and forwards them over PubSub. Incoming messages call `registry.applyRemoteUpdate()`; self-messages are dropped by comparing `publisherNodeId` to `localNodeId`.

**3. Transport independence.** PubSub is the cross-node backplane; PubSubManager implementations are swappable. `SignedPubSubManager` wraps any PubSub with HMAC signing and verification. `ForwardingRouter` and `ForwardingServer` use a `ForwardingTransport` interface — the default is `HttpForwardingTransport` (POST over HTTP), but gRPC, WebSocket, or Unix socket implementations can be dropped in.

**4. LifecycleAware contract.** Every stateful primitive implements `LifecycleAware`: `start(): Promise<void>`, `stop(): Promise<void>`, `isStarted(): boolean`. Both `start()` and `stop()` are idempotent. Construction is side-effect-free.

**5. Metrics are optional.** Every primitive that emits metrics accepts `metrics?: MetricsRegistry` in its config. When absent, the metrics path is a null-check and adds no overhead. Metrics use Prometheus-style dot-separated names with label maps: `resource.claim.count{result="success"}`, `lock.hold.gauge`, etc.

## Composition examples

### Minimal: local registry + cluster sync + router

```typescript
import { EntityRegistryFactory, EntityRegistrySyncAdapter, ResourceRouter } from 'distributed-core';

const registry = EntityRegistryFactory.createMemory('node-A');
await registry.start();

const sync = new EntityRegistrySyncAdapter(registry, pubsub, 'node-A', {
  topic: 'entities',
});
await sync.start();

const router = new ResourceRouter('node-A', registry, clusterManager);
await router.start();

const handle = await router.claim('resource-1');
// All nodes with a sync adapter on the same topic will see resource-1 → node-A
```

### Add a lock and cluster leader election

```typescript
import { DistributedLock, ClusterLeaderElection } from 'distributed-core';

// DistributedLock uses the same registry — cluster-aware via the sync adapter above
const lock = new DistributedLock(registry, 'node-A', { defaultTtlMs: 15_000 });

const election = new ClusterLeaderElection('worker-group', 'node-A', lock, router);
await election.start();

election.on('elected', () => { /* this node is now leader */ });
election.on('deposed', () => { /* leadership lost or renounced */ });

// Any node can query the current leader's routing info
const leaderRoute = await election.getLeaderRoute();
```

### Add failure cleanup and auto-reclaim

```typescript
import {
  FailureDetectorBridge,
  AutoReclaimPolicy,
  ConnectionRegistry,
} from 'distributed-core';

const connRegistry = new ConnectionRegistry(registry, 'node-A');
await connRegistry.start();

// When failure detector fires 'node-failed', bridge triggers cleanup
const bridge = new FailureDetectorBridge(failureDetector, {
  router,
  connectionRegistry: connRegistry,
});
await bridge.start();

// Orphaned resources are re-claimed by a surviving node after jitter
const reclaim = new AutoReclaimPolicy(router);
reclaim.start();
```

For a full working multi-node example see `examples/cluster-collab/`.

## Lifecycle rules

- Construction is side-effect-free. Primitives bind event listeners and allocate state only in `start()`.
- `start()` is idempotent: calling it twice is safe and has no effect after the first call.
- `stop()` reverses all of `start()`: removes listeners, cancels timers, stops owned sub-primitives.
- When a primitive wraps another (e.g., `ClusterLeaderElection` wraps `LeaderElection`; `DistributedSession` wraps `ResourceRouter` when `ownsRouter: true`), the outer wrapper's `start()`/`stop()` transitively manages the inner.
- `DistributedSession` has an `ownsRouter` config flag (default `true`). Set it to `false` when the router is shared with other primitives so lifecycle is managed externally.
- `ConnectionRegistry` and `ResourceRouter` both call `registry.start()`/`registry.stop()` internally — do not start the registry separately if you are using these wrappers.

## Partition behavior (honest assessment)

**`EntityRegistrySyncAdapter`**: Best-effort delivery. During a partition each side accumulates updates locally. After reconnection, `applyRemoteUpdate()` handles incoming updates with last-write-wins semantics. Consistency is eventual; there is no reconciliation protocol beyond replaying missed events.

**`DistributedLock`**: Local-only (backed by `EntityRegistry`). With `EntityRegistrySyncAdapter` wired, lock visibility is as strong as the PubSub delivery guarantee. Without it, two nodes can hold the same lock simultaneously.

**`QuorumDistributedLock`**: Majority-ACK, not consensus. A lock is granted when `floor(N/2)+1` nodes respond with `LOCK_GRANT`. During a network partition where each side has a stable membership view with a local majority, both sides can independently grant the same lock. This is a documented non-goal for the current version — callers that need stronger guarantees should layer fencing tokens. See `CLUSTER-READINESS-PLAN.md` for the explicit non-goal statement.

**`ClusterLeaderElection`**: Wraps `DistributedLock` with a renewable lease and publishes leadership via `ResourceRouter`. During a partition, both sides can elect a leader. The same fencing-token caveat applies. `getLeaderRoute()` returns the address of the leader visible on this node's side of the partition.

**`SharedStateManager` / `DistributedSession`**: State sync is pubsub-delivered. Follower nodes apply updates as they arrive; the authoritative (owning) node holds the canonical state. Partition causes followers to stale; healing resumes the update stream from the next update forward. There is no re-sync of missed updates currently.

## Fencing tokens (lock & leader-election contract)

Every `LockHandle` returned by `DistributedLock.acquire()`, `DistributedLock.extend()`, and `QuorumDistributedLock.tryAcquire()` carries a `fencingToken: bigint`. The contract is: **`fencingToken` is monotonically increasing for the life of a given `lockId`. Implementations may reset the counter only on explicit registry truncation.** Concretely, `DistributedLock` persists the per-lockId counter into the underlying `EntityRegistry` via a sidecar entity (`__fence__:<lockId>`) so monotonicity survives lock release/re-acquire, TTL expiry, and process restarts that share the registry; `QuorumDistributedLock` derives its token by taking `max + 1n` over all `seenToken` values reported by the majority of grants, so cross-node monotonicity holds within a stable cluster (a full process restart of every node simultaneously is the documented reset boundary). `ClusterLeaderElection` exposes the leader's current fencing token as `currentEpoch(): bigint` and offers an optional `guard<T>(fn: (epoch) => Promise<T>): Promise<T>` helper that re-reads the lock at the boundary and throws `StaleLeaderError` if the token changed during execution. Integrators include the token in any side-effect they want guarded; a downstream acceptance gate compares the held token to the highest seen token per resource and rejects writes whose token is lower (Kleppmann fencing-token pattern). Note that `guard()` does **not** cancel `fn` mid-flight — for long-running side-effects, embed the epoch directly in the write and rely on the gate.

## Graceful leave

When a node calls `await node.stop()` (the path triggered by `NodeHandle.stop()`, `Ctrl+C`, or a SIGTERM that is forwarded to `node.stop()`) the cluster does **not** wait for failure-detector suspicion to expire. The departure is announced over gossip first, so peers see a clean state transition before the node's transport closes.

**Empirical sequence** (verified by `test/integration/graceful-leave.test.ts`):

1. `Node.stop()` calls `cluster.leave(5000)` before tearing anything else down.
2. `ClusterLifecycle.leave()` (`src/cluster/lifecycle/ClusterLifecycle.ts`) marks the local node as `LEAVING`, increments its `version`, and immediately broadcasts the update via `sendImmediateGossip()`.
3. Peers apply the gossip via `MembershipTable.updateNode()`. The leaving node's entry transitions `ALIVE → LEAVING` on every peer within one gossip interval (default `gossipInterval = 1000 ms`). In practice the `member:updated` event fires within a few hundred milliseconds.
4. `lifecycle.leave()` then sleeps for `lifecycleConfig.maxShutdownWait` (default `5000 ms`) before calling `lifecycle.stop()`, which stops gossip, the failure detector, and the transport. This wait gives the gossip burst time to propagate before connectivity drops.
5. After `node.stop()` returns, the leaving node's entry remains in each peer's membership map with status `LEAVING` (or `DEAD` once peer-side cleanup races complete). The entry is **not** removed automatically — `MembershipTable.pruneDeadNodes(maxAge)` is the only path that deletes it, and it is not called on graceful leave.

**Verdict.** A clean shutdown is announced, not inferred. Peers learn about the departure from the leaving node's own `LEAVING` gossip well before the failure detector's suspicion timeout (`failureTimeout = 3000 ms`, `deadTimeout = 6000 ms`) would fire. Suspicion-timeout-based discovery only happens when a node disappears without calling `stop()` — for example a `kill -9`, a network partition, or a host crash.

**Behaviour summary.**

| Departure mode             | What peers see                                                                         | Time to non-`ALIVE` on peers     |
|----------------------------|----------------------------------------------------------------------------------------|----------------------------------|
| `await node.stop()` / SIGTERM forwarded to `stop()` | `ALIVE → LEAVING` via gossip, then `DEAD` after teardown                                   | One gossip interval (~1 s)       |
| `kill -9` / crash / partition | No `LEAVING` gossip; peers stay `ALIVE` until the failure detector reacts                  | `failureTimeout` (3 s) → `SUSPECT`, then `deadTimeout` (6 s) → `DEAD` |

**Configuration.** Both phases of the graceful path are configurable via the `lifecycle` block on `NodeConfig` (passed through to `ClusterManager`):

- `maxShutdownWait` (default `5000 ms`) — how long `lifecycle.leave()` waits between announcing `LEAVING` and tearing down the transport. Reducing it lowers shutdown latency at the cost of giving gossip less time to propagate.
- `enableGracefulShutdown` (default `true`) — set to `false` to skip the post-announce wait entirely.
- `shutdownTimeout` / `drainTimeout` — bounds for advanced shutdown paths (`drainNode()`); not on the default `stop()` path.

The failure-detector thresholds (`heartbeatInterval`, `failureTimeout`, `deadTimeout`) are configurable through `BootstrapConfig.failureDetector` and apply to the *non-graceful* departure path only.

## Where next

- `docs/CLUSTER-READINESS-PLAN.md` — the original design audit and build plan, including deferred work (WAL compaction for entity registries, full integration test harness, API consistency pass, adaptive quorum).
- `CHANGELOG.md` — recent changes, including the `LifecycleAware` interface and `CoreError` hierarchy added in the most recent pass.

## Partition behaviour

Specifically: what happens when the cluster splits down the middle, both halves run `AutoReclaimPolicy`, and the partition then heals. This is the question DC-4.4 was opened to answer concretely. The verdict here is empirical, asserted by `test/integration/partition-safety.test.ts`.

**TL;DR.** With the `InMemoryEntityRegistry` and `WriteAheadLogEntityRegistry` paths, a partition + AutoReclaim + heal sequence ends in **persistent divergence**: each side keeps the owner it picked during the partition. Heal alone does **not** pick a winner — there is no anti-entropy pass, no version-vector tiebreak, no last-write-wins. Reconciliation is the consumer's responsibility (one side must `release()` then re-`claim()` to publish a DELETE + CREATE that the other side will honour). `CrdtEntityRegistry` is a separate story — its `applyRemoteUpdate` is conflict-free and converges on heal; the verdict below is for the two non-CRDT registries that the published examples and `AutoReclaimPolicy` typically wire against.

### What the cluster guarantees

- **Single-owner consistency under stable membership.** With no partition and a stable alive set, exactly one node owns each resource. `proposeEntity` rejects re-claims locally (`src/cluster/entity/InMemoryEntityRegistry.ts:39-41`); cross-node `applyRemoteUpdate` for `'CREATE'` is idempotent (`src/cluster/entity/InMemoryEntityRegistry.ts:158-170`); `transfer` carries a strictly increasing version that gates `'TRANSFER'` updates (`src/cluster/entity/InMemoryEntityRegistry.ts:197-209`).
- **Eventual delivery on heal for new updates.** Once `EntityRegistrySyncAdapter` is reconnected (the simulator's `heal()` model — see `test/integration/helpers/ClusterSimulator.ts:282-285`), every NEW publish reaches every subscriber. Past publishes that were dropped during the partition are NOT replayed.
- **DELETE always wins.** `applyRemoteUpdate` for `'DELETE'` has no version guard and no "exists" guard (`src/cluster/entity/InMemoryEntityRegistry.ts:188-195`). A `release()` post-heal will land everywhere unconditionally — this is the supported manual-remediation primitive.

### What the cluster does NOT guarantee

- **No double-ownership during the partition.** `AutoReclaimPolicy._handleOrphaned` (`src/routing/AutoReclaimPolicy.ts:77-96`) fires on each side independently when the failure-detector / sync layer reports the across-partition node as gone. With `LocalPlacement` both halves' surviving nodes will each pick themselves as the new owner; with `HashPlacement` the deterministic answer differs per side because the candidate list differs. Either way, the partition produces two locally-believed owners. `router.isLocal(rid)` returns `true` on both sides simultaneously.
- **No automatic reconciliation on heal.** The CREATE that each side publishes during reclaim carries `version: 1` (`src/cluster/entity/InMemoryEntityRegistry.ts:46` — `proposeEntity` always assigns 1). Even if the cross-half CREATE arrives after heal, `applyRemoteUpdate` for `'CREATE'` is guarded by `if (!this.entities.has(entityId))` (`src/cluster/entity/InMemoryEntityRegistry.ts:159`) and silently no-ops because the entity already exists locally. The behaviour is **first-write-locally-wins-permanently**, not last-write-wins.
- **No version-vector tiebreak.** There is no per-resource Lamport clock or vector clock that would let the registry pick a winner on heal. `EntityRecord.version` is per-resource-and-per-mutation; concurrent CREATEs across a partition tie at version 1 with no tiebreak channel.
- **No anti-entropy on heal.** `EntityRegistrySyncAdapter.start()` (`src/cluster/entity/EntityRegistrySyncAdapter.ts:86-95`) subscribes to the topic and forwards future events. It does not call `getUpdatesAfter()` or replay missed events when reachability is restored. Delta-sync exists at the `MembershipTable` layer but does not extend to entity ownership.

### Which knob decides the outcome

There is no knob today that picks a winner automatically — that is the honest answer. The available levers, in order from "intended" to "escape hatch":

1. **`PlacementStrategy` choice on both halves' `AutoReclaimPolicy`.** Using `HashPlacement` (`src/routing/PlacementStrategy.ts:24-37`) makes the partition-time decision deterministic *given a candidate list*, which scopes the divergence: each half picks one node, not "every node on its side". It does not avoid double-ownership across halves.
2. **Manual remediation via `release()` + `claim()`.** Once the partition is healed and the divergence is detected (via a downstream check, an external coordinator, or operator intervention), the chosen authoritative side calls `router.release(rid)` and then `router.claim(rid)`. The DELETE bypasses the "exists" guard and lands on every node; the subsequent CREATE then converges. The second test case in `test/integration/partition-safety.test.ts` exercises this exact flow.
3. **Switch to `CrdtEntityRegistry`.** The CRDT path treats `applyRemoteUpdate` as a join over a conflict-free type and converges on heal without operator action. This is a different durability/transport story (covered in the CRDT registry's own docs) and is the only in-tree primitive that gives "automatic eventual consistency on heal" for entity ownership.
4. **`QuorumDistributedLock` + fencing tokens at the application layer.** Documented in the "Fencing tokens" section above. The lock is still "majority-ACK, not consensus" so during a partition both sides with a local majority can still grant; the fencing token gives the downstream write gate enough information to reject the loser. This sits *above* the registry — it does not change the partition-safety verdict for ownership, only for downstream side-effects guarded by the token.

### Empirical sequence (verified by `test/integration/partition-safety.test.ts`)

1. Four nodes A, B, C, D. A claims `room-1`; convergence reached, all four registries say owner=A.
2. Partition into {A, B} | {C, D}. The simulator emits `member-left` across the cut (`test/integration/helpers/ClusterSimulator.ts:262-279`); each `ResourceRouter._handleNodeLeft` (`src/routing/ResourceRouter.ts:282-290`) emits `resource:orphaned` for any entity owned by an across-partition node.
3. AutoReclaim fires on the {C, D} side. The selected node DELETEs locally (`src/routing/AutoReclaimPolicy.ts:112-119`), then `proposeEntity`s a fresh CREATE with itself as owner. The CREATE publishes to the {C, D} side of the bus only.
4. State during partition: A's registry says owner=A; C's registry says owner=C; both `router.isLocal(rid)` calls return `true`.
5. Heal. Bus reachability restored. No automatic republish. `applyRemoteUpdate('CREATE', { version: 1 })` from each side is dropped on arrival because the receiving side already has `room-1`. State is sticky: A still says A, C still says C.
6. Manual `a.router.release(RID)` then `a.router.claim(RID)` re-establishes a single owner (A) cluster-wide.

### Practical consequence for consumers

If your application cannot tolerate two nodes simultaneously believing they own the same resource — which is what `router.isLocal` returning `true` on both sides means — you must layer one of:

- a fencing-token gate at the side-effect boundary (the Kleppmann pattern documented in the "Fencing tokens" section),
- an external coordinator (e.g. a single-writer consensus store) that AutoReclaimPolicy consults before claiming,
- a CRDT-backed registry plus a deterministic resolver in your application code that handles the post-heal state when both sides report ownership.

`AutoReclaimPolicy` on its own is "best-effort failover under partial failure". It is not a partition-tolerant ownership protocol and does not pretend to be.
