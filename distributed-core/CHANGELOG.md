# Changelog

## Unreleased

### Removed — k8s-cleanup wave (v0.14.x → v0.15.0)

The following paths were deleted as part of the ControlPlane REST API removal.
Kubernetes-native replacements are listed alongside each path.

| Removed path | Reason | Replacement |
|---|---|---|
| `src/controlplane/ControlPlaneServer.ts` | Custom REST API server duplicates Kubernetes API server | K8s API server + Helm charts |
| `src/controlplane/ControlPlaneConfig.ts` | Config for the removed server | `helm/distributed-core-operator/values.yaml` |
| `src/controlplane/api/ApiRouter.ts` | Express router for the custom REST API | K8s API server routes |
| `src/controlplane/api/middleware/auth.ts` | Bearer-token auth middleware | K8s ServiceAccount token + RBAC impersonation |
| `src/controlplane/api/middleware/cors.ts` | CORS headers for the custom API | K8s ingress / nginx same-origin proxy |
| `src/controlplane/api/routes/` (14 files) | Route handlers for the custom REST API | `kubectl` / K8s client library |
| `src/controlplane/api/validation.ts` | Request body validation for the custom API | K8s admission webhooks (future) |
| `src/controlplane/auth/TokenManager.ts` | Signed token issuance | K8s ServiceAccount tokens |
| `src/controlplane/ui/serveStatic.ts` | Static file serving for the dashboard | `helm/distributed-core-dashboard` (separate image) |
| `src/controlplane/ui/static/` (5 files) | Pre-built dashboard assets bundled in the library | `dashboard/` (built separately, deployed as image) |
| `src/cli/commands/dashboard.ts` | CLI command to start the embedded dashboard | `helm install dcore-dashboard` + `kubectl port-forward` |
| `src/controlplane/WebSocketBroadcaster.ts` | WebSocket push from the custom server | K8s `watch` streams (client-side) |
| `src/controlplane/MetricsAggregator.ts` | In-process metrics aggregation | Prometheus + recording rules |
| `src/controlplane/MetricsTimeSeriesStore.ts` | In-memory time-series store | Prometheus TSDB |
| `src/controlplane/ManagedServiceOrchestrator.ts` | Redis/SQS/lock lifecycle management | K8s StatefulSets + Helm |
| `src/controlplane/ProcessManager.ts` | Child-process lifecycle | K8s Pod lifecycle |
| `src/controlplane/DependencyManager.ts` | Service dependency graph | Helm `resource_deps` / K8s init containers |
| `src/controlplane/SidecarAgent.ts` | In-process sidecar agent | K8s sidecar container pattern |
| `src/cli/commands/agent-sidecar.ts` | CLI command for the sidecar agent | K8s sidecar container |
| `test/e2e/controlplane/ControlPlaneLifecycle.e2e.test.ts` | E2E test for the removed server | (no replacement; K8s e2e via envtest) |
| `test/ui/test-server.js` | UI test server for the removed dashboard | `helm test` + Cypress (future) |
| `test/unit/controlplane/` (7 files) | Unit tests for removed components | (no replacement needed) |

**Migration:** see `docs/install/migration-from-0.1.md` for the full
values.yaml key mapping and install instructions.

---

## 0.14.1 — BatchedQueue autoSweep for SQS visibility timeout semantics

Consumer pull signal: message-queue agent building SQS-equivalent service
(handoff #103).

### Added

- `InMemoryBatchedQueueOptions.autoSweep`: configure automatic lease expiry
  sweeping. When `autoSweep.enabled = true`, BatchedQueue starts an interval
  timer that moves expired leases (where `leaseExpiresAtMs < now`) back to
  the pending queue. Matches SQS visibility timeout semantics.
- `InMemoryBatchedQueue.sweepExpiredLeases(nowMs?)`: manual sweep method.
  Returns count of swept leases. Increments `attemptCount` on each swept
  envelope (matches SQS `ApproximateReceiveCount`).
- `InMemoryBatchedQueue.destroy()`: stops auto-sweep timer if running.

### Migration notes

No breaking changes. Consumers building SQS-style queue systems can now
configure:

```typescript
const queue = new InMemoryBatchedQueue({
  autoSweep: { enabled: true, intervalMs: 1000 },
});
```

Messages leased with `leaseBatch` will automatically return to the pending
queue when their lease expires, without requiring manual `nackBatch` calls.

## Unreleased (deprecation deadlines)

### Deprecation deadlines

All `@deprecated` symbols now carry an explicit removal target of
**v0.16.0**. This affects:

- `PubSubConfig` type alias (use `ClusterPubSubConfig`)
- `DistributedLock` positional constructor (use config-object form)
- `CrdtRegistryOptions` interface (use `CrdtRegistryConfig`)
- `RaftStateMachine` re-export (use `EntityStateMachine`)
- `NodeOptions` / `ClusterOptions` / `AgentOptions` interfaces (use `NodeConfig` / `ClusterFactoryConfig` / `AgentConfig`)
- `StoreSnapshotOptions` interface (use `StoreSnapshotConfig`)
- `ClaimOptions` interface (use `ClaimConfig`)
- `Node.isRunning()` method (use `isStarted()`)
- `PipelineRun` interface (use `PipelineRunSnapshot`)
- Dot-separated pipeline event names (use colon-separated equivalents)
- Phase 5 placeholder events (`pipeline:run:paused`, `pipeline:run:resumed`, etc.)
- `registerSessionHandlers` / `registerAuthHandlers` / `registerDiagnosticsHandlers` (use `Router` directly)
- `SessionMessageType` / `AuthMessageType` / `DiagnosticsMessageType` types

Consumers should migrate off these symbols before v0.16.0.

## 0.14.0 — public-surface narrowing (F1-F6)

Ships the public-API narrowing announced in v0.13.x. All six wildcard
re-exports identified in
`docs/audits/2026-04-30-consumer-facing-types-pass.md` are replaced with
explicit named export lists. ~50+ internal types are no longer reachable
from the package root. Existing consumer imports (gateway) are
unaffected — cross-checked against `websocket-gateway/social-api/src/`.

### Breaking changes

Symbols removed from the package root (`import { X } from 'distributed-core'`):
| Audit ID | Surface | Symbols removed from root |
|---|---|---|
| F1 | `transport/` | `MessageBatcher`, `RetryManager`, `CircuitBreaker`, `MessageAuth` and any other internal transport types previously leaked via `export *`. Named adapters (`InMemoryAdapter`, `WebSocketAdapter`, `TCPAdapter`, etc.) and `Transport` base class remain. |
| F2 | `persistence/` | Internal class internals previously leaked via `export * from './persistence/StateStore'`, `./WriteAheadLog`, `./BroadcastBuffer`. The three classes (`StateStore`, `WriteAheadLog`, `BroadcastBuffer`) remain; deeper internal interfaces do not. |
| F3 | `messaging/` | `Router`, `RoutedMessage`, `MessageHandler`, `createRouter`, `registerSessionHandlers`, `registerAuthHandlers`, `registerDiagnosticsHandlers`, `SessionMessageType`, `AuthMessageType`, `DiagnosticsMessageType`. These were gateway-app internals, already `@deprecated` in v0.13.x. `EventBus`, `BusEvent`, `PeerMessaging` and all peer types remain. |
| F4 | `applications/pipeline/` | `PipelineRun` (use `PipelineRunSnapshot`), `PipelineRunResult`, `PipelineExecutor`, `PipelineExecutorOptions`, `ApprovalAuthorizer`, `PipelineRunResource`. Already `@deprecated` in v0.13.x. Pipeline definition types, `PipelineModule`, `LLMClient`, `FixtureLLMClient` remain. Pipeline's `ValidationResult` is re-exported as `PipelineValidationResult` to avoid collision with the schema registry's `ValidationResult`. |
| F5 | `gateway/` | No symbols removed — all gateway sub-module exports are intentionally public. The wildcard is replaced with a named list to prevent future internal additions from auto-leaking. |
| F6 | `coordinators/` | `FrameworkRangeHandler` and `FrameworkClusterMessage` aliases removed. The canonical un-prefixed names `RangeHandler` and `ClusterMessage` are now the only exports. |

### Migration guide

- If you imported `PipelineRun`, switch to `PipelineRunSnapshot`.
- If you imported `registerSessionHandlers` / `registerAuthHandlers` /
  `registerDiagnosticsHandlers`, use `Router` directly and register your
  own handlers.
- If you imported `FrameworkRangeHandler` or `FrameworkClusterMessage`,
  use `RangeHandler` or `ClusterMessage` (the `Framework` prefix is
  gone).
- If you imported pipeline's `ValidationResult`, use
  `PipelineValidationResult` at the package root, or import from
  `'distributed-core/applications/pipeline'`.
- All other consumer-facing imports are unchanged.

## 0.12.0 — lib-expansion-3: T6 Consumer Groups (unpark + composition)

Closes the deferred T6 consumer-groups item from v0.11.0. Ships the four
T6 sub-primitives (a-d) as a coherent unit. Builds Kafka-shaped fan-out
on top of v0.11.0's existing offset / metric primitives — when a consumer
needs N workers, M partitions, stable ownership, and rebalance-on-
join/leave/timeout, this is the wire-up.

**Scope: purely additive.** No breaking changes from v0.11.0. Existing
consumers keep working with zero adoption cost; the new primitives are
opt-in.

### What's new

| ID | Module | Purpose |
|---|---|---|
| T6a | `Assignor` interface + `RangeAssignor` + `RoundRobinAssignor` | Pure deterministic `(members, partitions) → Map<member, partitions>`. Sorts inputs internally so every replica computes byte-identical assignments — required for Raft-replica determinism. `StickyAssignor` deferred until a consumer asks. |
| T6b | `ConsumerGroupStateMachine` + four `ConsumerGroupCommand` shapes | Replicated group state on Raft: `cg-join` / `cg-leave` / `cg-heartbeat` / `cg-rebalance`. Fencing-token derivation: `generation = entry.index` of the rebalance command (strictly monotonic across applied commands; survives "leave + rejoin under same id within one term"). Eviction reads `nowMs` from the command, never the wall clock. |
| T6c | `ConsumerGroup` async contract + `InMemoryConsumerGroup` reference impl | Async public-facing coordinator. `join` / `leave` / `heartbeat` / `current` / `getAssignment` / `on('rebalance')`. Wraps the T6b sync state machine in an event-emitting facade — same shape consumers code against whether the underlying SM is in-memory or replicated over a real RaftNode. |
| T6d | T7 `OffsetStore` + T12 `ConsumerGroupMetrics` wired into `InMemoryConsumerGroup` | New options: `offsetStore?` and `metrics?`. When `offsetStore` is supplied, `JoinResult.committedOffsets` carries `ReadonlyMap<partitionId, CommittedOffset \| null>` so joiners can resume from where the prior owner committed. When `metrics` is supplied, the group emits `dc_consumer_group_members{groupId}`, `dc_consumer_group_rebalance_count_total{groupId}`, and `dc_consumer_group_committed_offset{groupId, partitionId}` on the lifecycle. Both are opt-in — passing neither preserves the v0.11.0 behavior. |

### Composition pattern

`docs/patterns/job-queue.md` adds an "Optional: T6 ConsumerGroup" section
that walks the canonical wire-up:

```
ConsumerGroup ← Assignor + OffsetStore + Metrics
```

Plus a worked end-to-end example (member crash → eviction → rebalance →
new owner resumes from committed offsets, with metrics reflecting the
lifecycle).

### Public-API surface added

From `distributed-core/src/messaging/queue/`:

- `Assignor`, `RangeAssignor`, `RoundRobinAssignor`, `MemberId`, `AssignmentPartitionId`
- `ConsumerGroupStateMachine`, `ConsumerGroupCommand` (+ four sub-shapes), `ConsumerGroupApplyResult`, `ConsumerGroupSnapshot`, `ConsumerGroupMemberSnapshot`
- `ConsumerGroup`, `InMemoryConsumerGroup`, `InMemoryConsumerGroupOptions`
- `MemberJoinSpec`, `JoinResult` (with new optional `committedOffsets` field), `HeartbeatResult`, `CurrentMembership`, `ConsumerGroupRebalanceEvent`

All re-exported from package root + `./messaging` subpath.

### Tests

- +20 unit tests on `ConsumerGroup` (12 pre-existing T6c, +8 T6d wire-up).
- 2 new integration tests under `test/integration/messaging/consumer-group/composition.integration.test.ts` exercising the full crash-recover-rebalance-resume lifecycle and per-member partition isolation.
- Full unit suite green: 4269 tests / 294 suites (vs 4210 / 291 in v0.11.0). tsc clean.

### Deferred items (no change)

- **T16 Job result store (`KVStore<JobId, Result>`)** — still parked.
- **`StickyAssignor`** — preserve-prior-assignment variant deferred (no consumer is asking for partition affinity yet).

### Migration / adoption

Zero forced migration — additive. Existing `InMemoryConsumerGroup` users
continue to work without supplying `offsetStore` or `metrics`. To opt
into T6d:

1. Add `offsetStore: yourOffsetStore` to `InMemoryConsumerGroupOptions`. Read `JoinResult.committedOffsets` to seek your consumer cursor before reading.
2. Add `metrics: new ConsumerGroupMetrics({ registry, groupId })` to wire `dc_consumer_group_*` into your `MetricsRegistry`.
3. (Multi-node) implement the `ConsumerGroup` interface over your own RaftNode; reuse `ConsumerGroupStateMachine` for apply.

### Commits

T6a `2bd43ed`, T6b `ebe535b`, T6c `f03c28c`, T6d (this release).

## 0.11.0 — lib-expansion-3: SQS/Kafka consumer toolkit (15 new primitives)

Builds on the v0.10.0 gateway facade plumbing with a coherent toolkit for
consumers building queue-shaped state machines: producers, push-style consumers,
operator visibility, graceful shutdown, scheduled delivery, multi-tenant quotas,
and replay. All primitives are in `src/messaging/queue/` (plus T1 envelope at
`src/messaging/envelope/`). Re-exported from package root + `./messaging`
subpath.

**Scope: purely additive.** No breaking changes from v0.10.0. Existing consumers
keep working with zero adoption cost; opt-in primitive-by-primitive.

### What's new

| ID | Module | Purpose |
|---|---|---|
| T1 | `Envelope<T>` + `wrap` / `incrementAttempt` / `withAttributes` | Standard message envelope (id, body, attributes, attemptCount, groupId, dedupKey, delayUntilMs). ULID-shaped default id. |
| T2 | `IdempotentProducer` + `DedupStore` (`InMemoryDedupStore`) | SQS-FIFO-style window dedup. Atomic putIfAbsent. Default 5-min window. Rolls back reservation on enqueue throw. |
| T3 | `BatchedQueue<T,L>` + `InMemoryBatchedQueue` + `batchEnqueueViaSink` helper | Per-item batched enqueue / lease / complete / nack with index-aligned BatchEnqueueResult. `asSubscribableQueue()` adapter to T8. |
| T4 | `DelayedStore<T>` + `DelayedSweeper` | Scheduled delivery via `env.delayUntilMs`. Sorted by (delayUntilMs, seq). Mirrors v0.9 TTLSweeper behavior — idempotent start/stop, batchSize cap, unref'd timer. |
| T5 | `Notifier` + `blockingReceive` helper | Long-polling primitive — eliminates the busy-loop Raft proposal pattern for idle workers. Spurious-wake-tolerant. |
| T7 | `OffsetStore` + `InMemoryOffsetStore` | Per-(groupId, partitionId) committed offsets. Kafka `__consumer_offsets` analog. Reset to number / 'earliest' / 'latest' (via resolver). |
| T8 | `Subscriber<T,L>` + `InMemorySubscriber` | Push-style consumer over `SubscribableQueue<T,L>` adapter. Worker pool, auto-ack semantics, opt-in visibility heartbeat, AbortSignal on stop, drain-with-timeout. |
| T9 | `DeadLetterQueue<T>` + `InMemoryDeadLetterQueue` | DLQ inspection + redrive + purge. Bounded attempt-history per entry. Regex-based failure-kind filter. Wires into v0.9 U2's `dlqHandler` callback. |
| T10 | `Pausable` + `InMemoryPauseControl` | Operational kill-switch. Pause-with-TTL via `untilMs?` for incident auto-recovery. Snapshot/restore for Raft replication. |
| T11 | `InflightTracker` + `drain(opts)` helper | Graceful shutdown. Sync state container + Promise-based `waitForEmpty`. `drain` composes Pausable + InflightTracker. See `docs/patterns/k8s-prestop-drain.md`. |
| T12 | `QueueMetrics` + `ConsumerGroupMetrics` | Standard `dc_queue_*` + `dc_consumer_group_*` metrics wired into `MetricsRegistry`. `recordFromQueueSummary` auto-populates from a T13 QueueSummary. |
| T13 | `QueueInspector<T>` + `InMemoryQueueInspector` + helpers | Operator introspection: paginate / peek / stuckLeases / summary / failureSummary. Body redaction hook. Pure helpers (`paginatePending`, `findStuckLeases`, `summarizeQueue`, `aggregateFailures`, `redactPage`) compose with structural `LeaseLike<T>` / `DLQEntryLike<T>`. |
| T14 | `QuotaManager` + `InMemoryQuotaManager` | Per-identity token-bucket throttling. Optional produce-rate / consume-rate / storage-bytes limits. No shared-pool semantics — over-quota tenant doesn't block others. |
| T15 | `QueueAdmin` + `InMemoryQueueAdmin` | Declarative queue lifecycle (create / list / describe / alter / delete) with optional `QueueLifecycle` hooks. Drain-on-delete via consumer-supplied callback (composes T11). |
| T17 | `Replayer<T>` + `InMemoryReplayLog` | Replay-from-offset / time-travel reads. OffsetSpec accepts number, `{ atMs }`, 'earliest', 'latest'. Half-open [from, to) range. Concurrency >1 chunked dispatch. |

### Phase 50 (Pipeline Error Visibility & Health) trio

The three high-leverage primitives for operator visibility, all independent of T8/T11:

- **T13 `InMemoryQueueInspector`** — "show me what's stuck and why."
- **T9 `InMemoryDeadLetterQueue`** — failure inspection + selective redrive.
- **T12 `QueueMetrics` + `ConsumerGroupMetrics`** — `dc_queue_*` / `dc_consumer_group_*` metrics into your existing `MetricsRegistry`.

T13 + T9 require `Envelope<T>` adoption only at primitive boundaries (~15 LOC adapter — see `docs/patterns/job-queue.md`). T12 has no T1 dep; wire first.

### Deferred items

Two tasks intentionally not shipped — see `docs/patterns/job-queue.md` for full
unpark trigger documentation.

- **T6 Consumer groups + rebalance protocol** (deferred per orchestrator option-A; ~600 LOC with open architectural questions). Re-prioritize → P1 when a real consumer pulls.
- **T16 Job result store (`KVStore<JobId, Result>`)** (parking confirmed by websocket-gateway). Re-prioritize → P1 on any of the four documented triggers (≥2 nodes / pipeline-blocks-API / hard crash-isolation / explicit roadmap item).

### Documentation

- `docs/patterns/job-queue.md` refreshed to walk through the 15 toolkit primitives. Existing v0.10.0 core flow preserved.
- `docs/patterns/k8s-prestop-drain.md` (new) — focused recipe for k8s preStop integration with T8 / T11.

### Tests

- 4210 unit tests across 291 suites (vs 3873 in v0.10.0). All green. tsc clean.
- Integration test `test/unit/messaging/queue/BatchedQueue.unit.test.ts` exercises the canonical `InMemoryBatchedQueue.asSubscribableQueue() → InMemorySubscriber` end-to-end composition.

### Migration / adoption

Zero forced migration — the wave is purely additive. Recommended adoption order
for consumers using the existing job-queue pattern:

1. **T12 metrics** first (no T1 dep).
2. **T13 + T1** at primitive boundary (the `~15 LOC asEnvelope` adapter).
3. **T9 + T1** at the U2 dlqHandler boundary.
4. **T8 Subscriber** when ready to migrate workers from pull to push semantics.
5. **T10 / T11 / drain recipe** when k8s deploys land.

### Commits

`0f9b2aa..f842e96` (15 ship commits) plus `0b9eb15` (preStop recipe) and
`69f1910` (job-queue.md refresh).

### Note on package version drift

This release bumps `package.json` from `0.6.0` to `0.11.0`. The
`package.json` version had drifted behind the tag scheme through several
prior releases (v0.7.x / v0.8.0 / v0.9.0 / v0.10.0 commits exist on
`main` but the package version was not bumped). v0.11.0 catches up.
This is a one-time correction — no semantics change for consumers
already pinning to git SHAs.

---

## 0.9.0-rc — F2b: RPC multiplexing + wire-format `groupId`

### Added

- Optional `groupId?: string` on every Raft RPC request/response shape:
  `RequestVoteRequest/Response`, `PreVoteRequest/Response`,
  `AppendEntriesRequest/Response`, `InstallSnapshotRequest/Response`,
  `ClientWriteRequest/Response`, `ClientReadRequest/Response`. New peers
  always send the field; missing `groupId` on the wire defaults to
  `'default'` on the receiver — see `DEFAULT_RAFT_GROUP_ID` in
  `src/cluster/raft/rpc-types.ts`.
- `RaftRpcRouter.registerGroup(groupId, handlers)` and
  `RaftRpcRouter.unregisterGroup(groupId)`. Inbound Raft RPCs are
  demultiplexed by `request.groupId` to the matching per-group handler
  bundle. Unregistered groups produce
  `RaftRpcUnregisteredGroupError`, which is propagated through
  PeerMessaging's request/response machinery rather than silently dropped.
- `resolveGroupId()` helper for normalizing inbound payloads.

### Changed

- `LIBRARY_WIRE_VERSION` bumped from `1` to `2`. The change is **additive**
  — v=1 senders are still accepted and handled by the `'default'` group.
  `SUPPORTED_WIRE_VERSIONS` is now `[1, 2]`.
- `RaftRpcRouter.onRequestVote/onPreVote/onAppendEntries/onInstallSnapshot/onClientWrite/onClientRead`
  are now thin shims that merge their handler into the `'default'`
  per-group bundle. Existing single-Raft consumers
  (`RaftEntityRegistry → RaftNode → RaftRpcRouter`) work unchanged.

### Compatibility

- Mixed-version cluster: a v=1 peer that omits `groupId` is handled by the
  `'default'` group on a v=2 receiver. A v=2 sender that always emits
  `groupId` is read by a v=1 receiver as an extra-but-ignored field
  (TypeScript structural; the runtime guards already ignore unknown keys).
- Single-Raft consumers (`RaftEntityRegistry`) require zero changes.

## 0.6.4 — Phase 10: partition tests, linearizability checker, chaos suites, Raft benchmarks

Completes the Raft Phase 10 hardening work from `docs/ROADMAP-v0.4.md`.
No functional changes to library code — all additions are test infrastructure,
test suites, and benchmark files.

### Added — partition simulation infrastructure

Extended `InMemoryAdapter` with static partition/delay controls:

- `InMemoryAdapter.addPartition(a, b)` — drops all messages between peers `a` and `b`
- `InMemoryAdapter.removePartition(a, b)` — heals a specific peer pair partition
- `InMemoryAdapter.clearPartitions()` — heals all active partitions
- `InMemoryAdapter.addDelay(from, to, ms)` — injects artificial latency on a delivery path
- `InMemoryAdapter.clearDelays()` — removes all injected delays

Extended `RaftClusterHarness` with cluster-level helpers:

- `harness.partition(isolated[])` — isolates a subset of nodes from the rest
- `harness.healPartitions()` — delegates to `clearPartitions()`
- `harness.addDelay(from, to, ms)` / `harness.clearDelays()` — pass-through to adapter

**Partition test suites** (`test/integration/cluster/raft/`):

- `partition-basic.integration.test.ts` — 7 tests: minority cannot form quorum,
  majority retains leader after isolation, stale leader becomes follower on heal,
  data safety (minority never commits above pre-partition entries), committed entries
  survive partition+heal cycle, consecutive disjoint partitions
- `partition-correctness.integration.test.ts` — 5 tests: full network isolation + heal,
  asymmetric partition (A→B blocked, B→A allowed), delayed messages don't cause
  split-brain, partition during ongoing replication, multi-round partition oscillation

Total: **12 partition integration tests**

### Added — linearizability checker

- `test/util/linearizability.ts` — `HistoryRecorder` class and `checkLinearizability(ops[])` verifier
  - `HistoryRecorder` captures concurrent read/write operations with invocation and
    response timestamps for post-hoc analysis
  - `checkLinearizability()` implements a WGL-style verifier: for each key, constructs
    all possible interleavings of overlapping operations and confirms at least one
    sequential ordering is consistent with observed return values
  - Operation shapes: `{ type: 'write', key, value, invokedAt, respondedAt }` and
    `{ type: 'read', key, value, invokedAt, respondedAt, ok }` — failed ops (`ok: false`)
    are excluded from the linearization check

- `test/unit/util/linearizability.unit.test.ts` — 7 unit tests:
  empty history, single put, get-after-put (passes), stale-read violation (caught),
  concurrent overlapping ops, failed-op exclusion, multi-key independence

- `test/integration/cluster/raft/linearizable-history.integration.test.ts` — 4 tests:
  5 concurrent writers to distinct keys, 3 concurrent writers to shared key,
  linearizability preserved through leader failover, 10-client stress test
  (50 ops each on a 5-node cluster)

Total: **11 linearizability tests** (7 unit + 4 integration)

### Added — chaos test infrastructure

- `test/harnesses/chaos-orchestrator.ts` — `ChaosOrchestrator` class:
  - Configurable `killRateHz`, `restartRateHz`, `partitionRateHz`, `healRateHz`
  - `maxKilled` cap — prevents total cluster loss
  - `protectLeader: boolean` flag — optionally shields the current leader from kills
  - Async event loop scheduling random kill/restart/partition/heal events against
    any `RaftClusterHarness` instance
  - `start()` / `stop()` lifecycle with clean teardown

**Chaos test suites** (`test/integration/cluster/raft/`):

- `chaos-kill-restart.integration.test.ts` — 5 tests: 50 sequential writes under
  random kills maintain no duplicate commits, repeated kill/restart cycles complete,
  minority kills preserve quorum at all times, full restart durability (all data
  survives), cluster re-elects after majority restart

- `chaos-partition-heal.integration.test.ts` — 6 tests: minority catches up fully
  after heal, repeated partition/heal cycles (10 rounds), concurrent writes on both
  sides of partition (majority wins, minority discards), partition oscillation stress,
  5-node minority isolation with catch-up, full isolation + forced re-election + heal

- `chaos-snapshot-recovery.integration.test.ts` — 5 tests: InstallSnapshot delivered
  to lagging follower, snapshot survives leader failover, multiple snapshots (only
  latest applied on restart), concurrent writes during snapshot creation, kill leader
  during in-progress snapshot (no data loss)

Total: **16 chaos integration tests**

### Added — Raft benchmarks

`benchmarks/raft/raft-harness.ts` — async benchmark harness:
- Wraps `RaftClusterHarness` with timing helpers
- Reports p50/p90/p99 latencies in milliseconds
- Warm-up rounds excluded from reported statistics

**Write throughput** (`benchmarks/raft/throughput.bench.ts`):
- Sequential write throughput (3-node cluster, 500 ops)
- Concurrent ×5 write throughput (3-node cluster, 500 ops total)
- Concurrent ×10 write throughput (3-node cluster, 500 ops total)
- 5-node vs 3-node throughput comparison

**Election latency** (`benchmarks/raft/election.bench.ts`):
- 3-node election latency (20 rounds, leader kill + re-elect)
- 5-node election latency (20 rounds)

**Read benchmarks** (`benchmarks/raft/reads.bench.ts`):
- Local state machine reads (no RPC round-trip)
- Linearizable reads via ReadIndexProtocol (heartbeat confirmation)
- Follower stale reads (staleReadsAllowed: true)
- 100-key parallel read throughput

**Snapshot benchmarks** (`benchmarks/raft/snapshot.bench.ts`):
- Write throughput with snapshots enabled vs disabled
- Snapshot creation time (100, 500, 1000 entry log)
- InstallSnapshot delivery latency (lagging follower scenario)

### Verification

- `npx tsc --noEmit` — clean
- `partition-basic.integration.test.ts` — 7 tests
- `partition-correctness.integration.test.ts` — 5 tests
- `linearizability.unit.test.ts` — 7 tests
- `linearizable-history.integration.test.ts` — 4 tests
- `chaos-kill-restart.integration.test.ts` — 5 tests
- `chaos-partition-heal.integration.test.ts` — 6 tests
- `chaos-snapshot-recovery.integration.test.ts` — 5 tests
- Total new tests: **39** (7 unit + 32 integration)

---

## 0.6.0

Raft consensus — strong consistency for distributed-core. Applications can
now choose between eventual consistency (CRDT, existing) and strong
consistency (Raft, new) behind the same `EntityRegistry` interface.

```typescript
// Eventual (existing)
Cluster.create({ registry: { type: 'crdt' } });
// Strong (new)
Cluster.create({ registry: { type: 'raft', raftConfig: { dataDir: './data' } } });
```

Everything downstream — DistributedLock, ResourceRouter, ClusterScope — works
unchanged regardless of the consistency model.

### Added — Raft consensus engine (Phases 0–9)

Full production-grade Raft implementation built entirely on existing
primitives (WAL, PeerMessaging, EventEmitter3) — no external dependencies.

**Core consensus (3,836 LOC, 22 source files):**

- `RaftNode` — core consensus engine with role state machine
  (follower → candidate → leader), term management, noop on election
- `ElectionManager` — randomized election timeout, pre-vote extension
  (Raft thesis §9.6), RequestVote campaign with election restriction (§5.4.1)
- `ReplicationManager` — per-peer nextIndex/matchIndex, batch AppendEntries,
  fast log backtracking via conflictIndex/conflictTerm, commit advancement
- `ClientSessionTable` — idempotent write dedup via sessionId + sequenceNumber
- `RaftLog` — persistent log over JSON-lines WAL (`<dataDir>/raft.wal`),
  in-memory term index for O(1) lookups, bounded LRU cache, atomic truncation
- `RaftStateMachine` — applies committed entries to entity map, emits
  `entity:created/updated/deleted/transferred` events
- `RaftPersistentStateStore` — durable `currentTerm`/`votedFor` via
  WALSnapshotVersionStore (persisted before every RPC response)
- `RaftRpcRouter` — maps all Raft RPCs onto PeerMessaging with tiered timeouts
  (200ms heartbeat, 500ms election, 30s snapshot, 5s client)
- `RaftSnapshotManager` — threshold-based snapshots, InstallSnapshot for slow
  followers, log compaction after snapshot
- `ReadIndexProtocol` — linearizable reads via heartbeat confirmation +
  lease-based optimization with clock drift safety margin
- `RaftMembershipManager` — joint consensus (Raft §6) for safe add/remove of
  nodes, dual-quorum commitment during transitions
- `RaftEntityRegistry` — implements all 23 EntityRegistry methods, follower
  write forwarding to leader, `hasSyncAdapter()` returns `true`

**Types, errors, and constants:**
- `RaftNodeRole`, `RaftLogEntry`, `RaftCommand`, `RaftConfig`, `RaftTimerConfig`,
  `RaftClusterConfig`, `RaftSnapshot`, `ClientSession`, `PendingProposal`
- `NotLeaderError`, `LeadershipLostError`, `RaftTimeoutError`,
  `RaftSnapshotError`, `DuplicateRequestError`
- `RAFT_TOPICS` — 6 PeerMessaging topic constants
- 12 runtime type guards for all RPC payloads

**Tests (6,075 LOC, 12 test files, 314 new tests):**
- Types + type guards (57 tests)
- RaftLog + RaftLogCache (28 tests)
- RaftStateMachine (test coverage via RaftEntityRegistry tests)
- RaftPersistentStateStore (persistence, crash recovery)
- RaftRpcRouter (37 tests — all 6 outbound, all 6 inbound, timeouts)
- ElectionManager (30 tests — timer, campaigns, pre-vote, vote granting)
- ReplicationManager (24 tests — peer replication, fast backtrack, commit, follower handling)
- RaftSnapshotManager (13 tests — threshold, roundtrip, compaction)
- ReadIndexProtocol (10 tests — success/failure, lease, clock drift)
- RaftMembershipManager (17 tests — joint consensus, quorum, add/remove)
- RaftEntityRegistry (36 tests — all interface methods, forwarding, dedup, fencing)

### Changed — Cluster facade

- `RegistryConfig` now accepts `{ type: 'raft'; raftConfig: RaftConfig }`
- `Cluster.create()` with Raft wires PeerMessaging, RaftLog, RaftNode, etc.
  via dynamic import — skips SyncAdapter/Bootstrapper (Raft has its own replication)
- Start order for Raft mode: transport → pubsub → peerMessaging → registry →
  clusterManager → router → lock → autoReclaim
- `EntityRegistryFactory.createRaft()` static for direct construction

### Exports (src/index.ts)

- `RaftEntityRegistry`
- Types: `RaftConfig`, `RaftTimerConfig`, `RaftNodeRole`, `RaftLogEntry`,
  `RaftCommand`, `RaftClusterConfig`, `RaftSnapshot`
- Errors: `NotLeaderError`, `LeadershipLostError`, `RaftTimeoutError`,
  `RaftSnapshotError`

## 0.5.7

Tier-2 design queue: four API-friction fixes driven by consumer feedback.

### Added — `cluster.scope('domain')` helper (#1)

New `ClusterScope` class provides a namespaced view over a shared `Cluster`.
Calling `cluster.scope('rooms')` returns a cached proxy that automatically
prefixes all lock, resource, and election IDs with `rooms:`, eliminating ID
collisions without requiring separate registries or sync adapters per domain.

- `src/cluster/ClusterScope.ts` — scope proxy (claim, release, route, election)
- `src/cluster/ScopedLock.ts` — lock proxy (tryAcquire, acquire, release, getCurrentFencingToken)
- `Cluster.scope(domain)` — cached factory, same domain returns same instance
- 14 unit tests

### Added — DistributedLock sync adapter canary (#2)

`DistributedLock.start()` now schedules a one-shot 5-second canary that warns
if no `EntityRegistrySyncAdapter` has applied a remote update. Without a sync
adapter, every node independently wins its own elections — the warning surfaces
this common misconfiguration.

- `EntityRegistry.hasSyncAdapter?()` — optional method, backward-compatible
- Implemented in `InMemoryEntityRegistry`, `CrdtEntityRegistry`, `WriteAheadLogEntityRegistry`
- Warn-only (never throws), fires once per lifecycle, timer `.unref()`-ed
- 5 unit tests

### Added — `ApplicationRegistry.register()` auto-context helper (#3)

New `register(module, configOverrides?)` method on `ApplicationRegistry` that
auto-wires the `ApplicationModuleContext` from the registry's internal state.
Eliminates the 6-field hand-construction that both consumer teams flagged.

- Merges caller-supplied `Partial<ApplicationModuleConfig>` with module config
- Full lifecycle: initialize → track → start
- 10 unit tests

### Added — consumer-facing types pass (#4)

New public types that hide distribution-internal fields from API consumers:

- `PipelineRunSnapshot` — `Omit<PipelineRun, 'ownerNodeId' | 'currentStepIds'>`
- `PublicBusEvent<T>` — consumer-facing event shape (type, payload, timestamp)
- `PendingApprovalRow` — approval row for UI/API surfaces
- Exported from `distributed-core` and `distributed-core/applications/pipeline`
- 7 unit tests

### Verification

- `npx tsc --noEmit` clean.
- 194 unit suites (2662 tests, 13 skipped) green.
- 0 lint errors (158 warnings).
- `npm run build` (tsc + ESM bundle) clean.

---

## 0.5.6

Integration roadmap P1-P5: documentation, graceful-leave semantics, application module guidance.

### Added — graceful-leave semantics (DC-1.2)

Audited and documented the full `node.stop()` event sequence as observed by surviving peers:

1. `member:updated` with `status=LEAVING` fires within one gossip interval
2. `member:left` fires after `deadTimeout` (~6s) when the failure detector marks the node DEAD

New integration test at `test/integration/graceful-leave.test.ts` (2 tests) pins the behavior.

### Added — Prometheus documentation (DC-2.1, DC-2.2, DC-2.3)

New "Metrics and Prometheus" section in `docs/INTEGRATION.md`:
- **Label conventions** — recommends `service`, `node_id`, `cluster_id`; shows `defaultLabels` and `child()` scoping
- **Histogram semantics** — documents ring-buffer design (1000 slots), FIFO eviction, when p99 is reliable, PrometheusExporter bucket boundaries with override
- **`path` option** — documents the `PrometheusHttpExporter` path configuration (defaults to `/metrics`)

### Added — WAL documentation (DC-3.1, DC-3.4)

New "Write-Ahead Log (WAL)" section in `docs/INTEGRATION.md`:
- **File layout** — recommended `<dataDir>/wal/<nodeId>.log` structure, segment rotation naming, `WALConfig` options table
- **fsync semantics** — write-temp/fsync/rename durability contract, what a successful `publish()` guarantees, recommendations for high-durability deployments

### Added — application module documentation (DC-6.1, DC-6.2, DC-6.3)

New "Application modules" section in `docs/INTEGRATION.md`:
- **Custom ApplicationModule template** (DC-6.1) — lifecycle hook table referencing `examples/chat/src/ChatApplicationModule.ts`
- **Wire-format versioning** (DC-6.2) — documents the limitation and recommends payload-level versioning
- **Cross-module event routing** (DC-6.3) — recommends `<module-name>.<event-name>` topic prefix convention

### Confirmed — ChaosInjector features already shipped (DC-5.2, DC-5.3)

- **DC-5.2** (cleanup-on-exit): `installSignalHandlers` config, SIGINT/SIGTERM handlers in `start()`/`stop()`
- **DC-5.3** (chaos budget): `maxConcurrentFaults`, `maxFaultsPerMinute` with `RateLimiter`, `fault-dropped` event

Both features and their test suites were already present in the codebase.

### Verification

- `npx tsc --noEmit` clean.
- 190 unit suites (2626 tests, 13 skipped) green.
- 0 lint errors (158 warnings).
- `npm run build` (tsc + ESM bundle) clean.
- Integration: `graceful-leave.test.ts` (2 tests) green.

---

## 0.5.5

Codebase hygiene: geographic module extraction, type safety, dead code cleanup.

### Fixed — geographic module stranded in test files (Critical)

Implementation code (`calculateDistance`, `findClosestNode`, `parseCoordinates`, `GeographicGossip`, `RegionSelector`) was mixed into test files and unreachable by production code. Extracted into proper `src/geographic/` module with barrel exports.

- `src/geographic/distance.ts` — Haversine distance, coordinate parsing, closest-node search
- `src/geographic/GeographicGossip.ts` — geographic gossip target selection, message compression, frequency calculation
- `src/geographic/RegionSelector.ts` — region/zone/tier/proximity-based node selection
- All exported from package root

### Fixed — non-null assertions

Replaced ~15 `!` non-null assertions with proper null guards in:
- `ConnectionManager.ts`, `ConnectionPool.ts` — map lookups with fallback create
- `ForwardingServer.ts`, `HttpsForwardingServer.ts` — local variable capture pattern
- `MessageBatcher.ts` — queue lookup with null check

### Fixed — unused imports and variables

Removed 32 unused imports/variables across 16 files. Updated `.eslintrc.js` to ignore `_`-prefixed parameters (standard TypeScript convention).

### Improved — type safety

- `KeyManager.signClusterPayload` now generic: `<T extends object>(payload: T): T & SignedClusterPayload`
- `KeyManager.verifyClusterPayload` accepts typed payload instead of `any`
- `EventCallback<T>`, `IWriteAheadLog`, `IBroadcastBuffer` changed from `any` to `unknown`
- Populated empty `src/monitoring/index.ts` barrel file

### Improved — documentation

- Resolved all `TODO`/`FIXME` comments in `src/` (0 remaining)
- Enhanced JSDoc on `ClusterHandle`, `AgentHandle`

### Verification

- `npx tsc --noEmit` clean.
- 190 unit suites (2626 tests, 13 skipped) green.
- 0 lint errors (158 warnings, down from 196).
- `npm run build` (tsc + ESM bundle) clean.

---

## 0.5.4

Identity features (JWK export, key rotation), entity type registration, and HTTPAdapter TLS.

### Added — JWK export (FR-4)

`KeyManager` now exports keys in JWK (JSON Web Key, RFC 7517) format:

```typescript
const km = new KeyManager({ algorithm: 'ec', curve: 'secp256k1' });
const jwk = km.exportPublicKeyAsJWK();  // { kty: 'EC', crv: 'secp256k1', x, y }
const privJwk = km.exportPrivateKeyAsJWK();  // includes 'd' component
```

- `exportPublicKeyAsJWK()` — returns `crypto.JsonWebKey` with public components only.
- `exportPrivateKeyAsJWK()` — includes private components (`d`, `p`, `q`, etc.).
- Works for both RSA and EC keys. Round-trips cleanly back to PEM via `crypto.createPublicKey`.

### Added — key rotation (FR-5)

New `RotatingKeyManager` wraps `KeyManager` with key versioning and a grace period:

```typescript
const rkm = new RotatingKeyManager({ algorithm: 'ec', gracePeriodMs: 300_000 });
const sig = rkm.sign('hello');
rkm.rotate();  // new key pair; old key valid for verification during grace period
rkm.verify('hello', sig.signature);  // still passes
```

- `rotate()` — retires current key, generates fresh key pair, retains old keys.
- `verify()` / `verifyClusterPayload()` — checks current key, then falls back to previous keys within grace window.
- `getVerificationKeys()` — returns all currently valid public keys.
- `maxRetainedKeys` (default: 3) and `gracePeriodMs` (default: 5 min) are configurable.
- Exported from package root: `RotatingKeyManager`, `RotatingKeyManagerConfig`.

### Added — entity type registration (FR-7)

New `EntityTypeRegistry` for schema validation of entity metadata by prefix:

```typescript
const registry = new EntityTypeRegistry();
registry.register({
  prefix: 'user:',
  requiredFields: ['name', 'email'],
  validator: (meta) => meta.email.includes('@') || 'Invalid email',
});
registry.validate('user:123', { name: 'Alice', email: 'alice@co' });  // { valid: true }
registry.validate('user:456', { name: 'Bob' });  // { valid: false, error: 'Missing required field "email"' }
```

- `register(definition)` / `unregister(prefix)` — manage type definitions.
- `validate(entityId, metadata)` — checks required fields + custom validator. Permissive by default (unregistered prefixes pass).
- `getTypeForEntity(entityId)` — prefix-match lookup.
- No external dependencies — bring your own validator function.
- Exported from package root: `EntityTypeRegistry`, `EntityTypeDefinition`, `EntityTypeValidator`.

### Added — HTTPAdapter TLS

Completes mTLS support across all network transports:

- `HTTPAdapterConfig.tlsOptions?: TlsConfig` — passes cert/key/ca to `https.createServer()` with `requestCert: true`.
- Client-side: `https.Agent` gets cert credentials for mutual authentication.
- `createTransport('http', ...)` now passes `tls` config through to HTTPAdapter.
- Presence of `tlsOptions` automatically implies `useHttps: true`.

### Deferred — gw.* migration

Confirmed out-of-scope for distributed-core. The peer-addressed delivery infrastructure shipped in v0.4.3. The actual topic migration (`gw.room.event`, `gw.presence.update`, `gw.channel.invite`) lives in the `websocket-gateway` consumer.

### Verification

- `npx tsc --noEmit` clean.
- 190 unit suites (2624 tests, 13 skipped) green.
- 0 lint errors (196 pre-existing warnings).
- `npm run build` (tsc + ESM bundle) clean.
- New test suites: `key-manager-jwk.unit.test.ts` (6), `rotating-key-manager.unit.test.ts` (12), `entity-type-registry.unit.test.ts` (13), `HttpAdapter.tls.unit.test.ts` (7).

---

## 0.5.3

mTLS for WebSocket and TCP transports, example READMEs.

### Added — mTLS transport encryption

TLS configuration for WebSocket (`wss://`) and TCP transports:

```typescript
const handle = await createNode({
  transport: 'websocket',
  port: 8443,
  tls: {
    cert: fs.readFileSync('node.crt'),
    key: fs.readFileSync('node.key'),
    ca: fs.readFileSync('ca.crt'),
  },
});
```

- New `TlsConfig` interface exported from package root.
- `NodeOptions.tls` — passed through `createNode()` / `createTransport()` to adapters.
- **WebSocketAdapter**: creates HTTPS server when `tlsOptions` set; clients use `wss://` with mutual cert verification.
- **TCPAdapter**: uses `tls.createServer()` / `tls.connect()` when `tlsOptions` set; `requestCert: true` for mutual verification.
- `rejectUnauthorized` defaults to `true` — strict mTLS by default.
- HTTP and InMemory adapters unchanged (HTTP already has `useHttps` flag; InMemory is in-process).

### Added — example READMEs

README.md files for all 5 structured examples: api-server, kv-database, queue-worker, management-agent, chat. Each includes how-to-run instructions and a primitives table.

### Verification

- `npx tsc --noEmit` clean.
- 186 unit suites (2599 tests, 13 skipped) green.
- 0 lint errors.
- `npm run build` (tsc + ESM bundle) clean.
- New: `WebSocketAdapter.tls.unit.test.ts` (7 tests), `TCPAdapter.tls.unit.test.ts` (6 tests).

---

## 0.5.2

Per-transport native backpressure and per-peer-per-topic FIFO ordering for PeerMessaging.

### Added — transport-level backpressure

- `Transport.supportsPeerBackpressure()` and `Transport.getOutboundBufferSize(target)` — optional methods on the base `Transport` class with default no-op implementations.
- `WebSocketAdapter` overrides both: reports `ws.bufferedAmount` per peer.
- `TCPAdapter` overrides both: reports `socket.writableLength` per peer.
- `HTTPAdapter` and `InMemoryAdapter` use defaults (no native backpressure).
- `PeerMessaging._enqueueAndSend` now consults transport buffer size alongside the in-memory queue. Triggers `PeerBackpressureError` (fail-fast) or drop-oldest when `maxTransportBufferBytes` (default 1 MiB) is exceeded.
- New config: `maxTransportBufferBytes` on `PeerMessagingConfig`.
- Backpressure events and metrics tagged with `source: 'transport'` for observability.

### Added — per-peer-per-topic FIFO ordering

Opt-in `fifo: true` on `sendToPeer()` and `requestPeer()`:

```typescript
await node.sendToPeer(peerId, 'work.assign', payload, { fifo: true });
```

- Serializes sends per (peerId, topic) pair — only one in-flight at a time.
- FIFO holds the slot for the entire send operation including all at-least-once retry attempts.
- Different topics to the same peer and same topic to different peers remain concurrent.
- New config: `defaultFifo` on `PeerMessagingConfig` (default: false).
- `stop()` releases all FIFO waiters cleanly.

### Verification

- `npx tsc --noEmit` clean.
- 184 unit suites (2586 tests, 13 skipped) green.
- 0 lint errors.
- `npm run build` (tsc + ESM bundle) clean.
- New: `PeerMessaging.backpressure.unit.test.ts` (8 tests), `PeerMessaging.fifo.unit.test.ts` (9 tests).

---

## 0.5.1

At-least-once delivery for PeerMessaging and GRPCAdapter removal.

### Added — at-least-once delivery

Opt-in `deliverySemantics: 'at-least-once'` on `sendToPeer()`:

```typescript
await node.sendToPeer(peerId, 'work.assign', payload, {
  deliverySemantics: 'at-least-once',
  retries: 3,
});
```

- New `'ack'` envelope kind: receiver auto-acks after handler dispatch.
- Sender retries with exponential backoff (500ms base) until ack or retries exhausted.
- Receiver-side dedup via `MessageCache` — same `envelope.id` fires handler only once, but always acks.
- Deadline check: expired envelopes dropped by receiver.
- Throws `PeerSendTimeoutError` after all retries exhausted.
- New config: `defaultDeliverySemantics`, `defaultRetries`, `dedupTtlMs` on `PeerMessagingConfig`.
- New metrics: `peer.send.retry.count{topic,outcome}`, `peer.message.dedup.count{topic}`, `peer.message.expired.count{topic}`.
- Default remains `at-most-once` — zero behavior change for existing callers.

### Removed — GRPCAdapter

- Deleted `src/transport/adapters/GRPCAdapter.ts` (deprecated since v0.4.0).
- Removed `'grpc'` from transport type unions, CLI help text, and validation.
- Dropped `@grpc/grpc-js` dependency.

### Verification

- `npx tsc --noEmit` clean.
- 182 unit suites (2569 tests) green.
- 0 lint errors.
- `npm run build` (tsc + ESM bundle) clean.
- New: `PeerMessaging.at-least-once.unit.test.ts` (9 tests).

---

## 0.5.0

Feature release: TTL-aware EntityRegistry, prefix queries, standalone EventBus, chat extraction, PrometheusHttpExporter export. Addresses FR-1, FR-2, FR-3, and FR-6 from the identity-server integration response.

### Added — TTL-aware EntityRegistry (FR-1)

- `EntityWriteOptions.ttlMs` on `proposeEntity()` and `updateEntity()` — sets an absolute `expiresAt` timestamp on the entity record.
- `getEntity()` performs lazy expiry: returns `null` for expired entries without background sweeps.
- `getAllKnownEntities()`, `getLocalEntities()`, `getEntitiesByNode()`, `getEntityHost()` all exclude expired entries.
- CRDT `compact()` evicts expired entries alongside tombstones.
- WAL compaction strips expired entries, solving unbounded WAL growth for short-lived data (e.g., OIDC tokens).
- `expiresAt` propagates through `applyRemoteUpdate()` for cross-node TTL consistency.
- Implemented across all three registries: InMemory, CRDT, WAL.

### Added — EntityRegistry prefix query (FR-6)

- `getEntitiesByPrefix(prefix: string): EntityRecord[]` on all three registry implementations.
- O(n) scan over the internal Map — no secondary index needed at current scale.
- Enables entity ID conventions like `user:{pool}:{id}` with prefix-based lookups.

### Added — Standalone local EventBus factory (FR-2)

- `EventBusFactory.createLocal<T>(localNodeId, config)` creates an EventBus backed by an in-memory PubSub stub.
- No cluster, transport, or Node subsystem required. Startup drops from ~50ms + 7 subsystem allocations to <5ms + 1 stub.
- Optional WAL support via `walFilePath` config.
- Exported from package root via `src/messaging/index.ts`.

### Added — PrometheusHttpExporter export (FR-3)

- `PrometheusHttpExporter` now exported from the main barrel (`src/index.ts`). Previously required deep import.

### Removed — Chat extraction cleanup

- Deleted `src/cluster/topology/ClusterTopologyManager.ts` (1,025 lines of chat-specific room topology).
- Moved 10 chat test files (e2e tests, fixtures, harnesses, unit tests) to `examples/chat/test/`.
- Created `test/fixtures/TestRangeHandler.ts` as a generic replacement for ChatHandler in framework/observability tests.
- Updated `test/integration/observability/enhanced-observability.integration.test.ts` and `test/system/framework/framework.test.ts` to use generic TestRangeHandler.

### Verification

- `npx tsc --noEmit` clean.
- 181 unit suites (2560 tests) green.
- 0 lint errors.
- `npm run build` (tsc + ESM bundle) clean.
- New test files: `EntityRegistry.ttl.unit.test.ts` (26 tests), `EntityRegistry.prefix.unit.test.ts` (12 tests), `EventBusFactory.unit.test.ts` (5 tests).

---

## 0.4.4

PeerMessaging observability + housekeeping. Ships MetricsRegistry wiring for `PeerMessaging`, barrel re-exports, and e2e test fixes deferred from v0.4.3.

### Added — PeerMessaging metrics

Optional `metrics?: MetricsRegistry` on `PeerMessagingConfig`. When provided, instruments:

| Metric | Type | Labels |
|--------|------|--------|
| `peer.message.sent.count` | counter | `{topic}` |
| `peer.message.received.count` | counter | `{topic}` |
| `peer.request.count` | counter | `{topic, outcome}` |
| `peer.request.duration_ms` | histogram | `{topic}` |
| `peer.backpressure.count` | counter | `{mode}` |
| `peer.envelope.decode.error.count` | counter | — |
| `peer.handler.error.count` | counter | `{topic}` |

When no registry is passed, all instrumentation is a zero-overhead no-op (null-safe optional chaining).

### Added — PeerMessaging re-exports

- New barrel file `src/messaging/peer/index.ts`.
- `PeerMessaging` class and all peer types (`PeerEnvelope`, `PeerMessagingConfig`, `SendOptions`, `RequestOptions`, `Unsubscribe`, etc.) now importable from the package root via `export * from './messaging'` chain.

### Fixed — MessageBatcher e2e tests

- `test/e2e/transport/transport-layer-e2e-simple.test.ts`: replaced removed `destroy()` with `stop()`, added `start()` call.
- `test/e2e/transport/websocket-comprehensive-e2e.test.ts`: same fix.

### Verification

- `npx tsc --noEmit` clean.
- 179 unit suites (2520 tests) green.
- 0 lint errors.
- `npm run build` (tsc + ESM bundle) clean.
- New: `test/unit/messaging/peer/PeerMessaging.metrics.unit.test.ts` (12 tests).

---

## 0.4.3

Peer-addressed delivery — closes RFC `docs/specs/v0.4-peer-addressed-delivery.md`. Unblocks websocket-gateway Wave 4c.

### Added — `PeerMessaging`

New class at `src/messaging/peer/PeerMessaging.ts`:
- `sendToPeer(peerId, topic, payload, opts?)` — fire-and-forget delivery riding inside `MessageType.CUSTOM`.
- `requestPeer(peerId, topic, payload, opts?)` — request/response with correlation-id matching and configurable timeout.
- `onPeerMessage(topic, handler)` / `onPeerRequest(topic, handler)` — receive-side topic dispatch; returns `Unsubscribe`.
- Per-peer outbound queue (default `maxQueueSize: 1000`). `'fail-fast'` (default) or `'drop-oldest'` overflow modes. `'block'` mode is forbidden per RFC.

### Added — error model

Seven new `CoreError` subclasses in `src/common/errors.ts`: `PeerNotFoundError`, `PeerNotAliveError`, `PeerSendTimeoutError`, `PeerRequestTimeoutError`, `PeerBackpressureError`, `PeerHandlerError`, `PeerDisconnectedError`. Not yet re-exported from `src/index.ts`.

### Added — node integration

- `Node.peer: PeerMessaging` + convenience methods `sendToPeer / requestPeer / onPeerMessage / onPeerRequest`. Lifecycle managed by `Node.start()` / `Node.stop()`.
- `NodeHandle.peer` accessor exposes the same surface via the frontdoor.
- `NodeConfig.peerDelivery?: PeerMessagingConfig` for tuning queue caps and default timeout.

### Added — routing helpers

- `ResourceRouter.setPeerMessaging(peer)` — wire a `PeerMessaging` instance (called by `Node` automatically).
- `ResourceRouter.sendToOwner(resourceId, topic, payload, opts?)` — resolves owning node via the consistent hash ring and dispatches via `PeerMessaging.sendToPeer`. Throws `LocalResourceError` (local owner) or `UnroutableResourceError` (ring empty / `PeerMessaging` not wired).
- `ResourceRouter.handleOrForward(resourceId, topic, payload, localHandler, opts?)` — runs local handler if owner, else forwards.

### Membership integration

- `SUSPECT` peers: best-effort delivery.
- `LEAVING` peers: refuse by default; `{ allowLeaving: true }` opt-out.
- `DEAD` peers: fail-fast with `PeerNotAliveError`.
- Mid-flight departure rejects pending `requestPeer` promises with `PeerDisconnectedError`.

### Out of scope (deferred to v0.4.4+)

At-least-once retry/dedup, per-transport native backpressure, mTLS, `MetricsRegistry` wiring, `gw.*` migration from PubSub-by-convention, benchmark suites.

### Verification

- `npx tsc --noEmit` clean.
- 162 unit suites (2388 tests) green.
- New: `test/unit/messaging/peer/PeerMessaging.unit.test.ts`, `test/integration/cluster/peer-addressed-in-memory.integration.test.ts`, `test/integration/cluster/peer-routing-helpers.integration.test.ts`.

---

## 0.4.2

Wire-format versioning — closes RFC `docs/specs/v0.4-wire-format-versioning.md`. Additive: every library-owned wire envelope grows an optional `v?: number` field. No envelope is renamed; no field is removed. v0.3.x payloads (missing `v`) are treated as `v: 1` by all receivers — mixed-version clusters work.

### Added

- **`WireFormatVersionError`** (`src/common/errors.ts`) — `CoreError` subclass (`code: 'wire-format-version'`) with fields `{ shape, expected, received }`. Not yet re-exported from `src/index.ts`; import from `distributed-core/src/common/errors` directly.
- **`LIBRARY_WIRE_VERSION = 1`** and **`SUPPORTED_WIRE_VERSIONS = [1]`** in `src/common/wireFormat.ts`. Helpers: `resolveWireVersion`, `isWireVersionSupported`, `assertWireVersion`.
- **`v?: number`** field on `Message` (`src/types.ts`), `EntityUpdate` + `WALEntry` (`src/persistence/wal/types.ts`), `BusEvent<T>` (`src/messaging/EventBus.ts`).
- **`docs/WIRE-VERSIONS.md`** — operator-facing table of all versioned wire shapes. Required reading before rolling deploys.

### Receiver validation

- **`EntityRegistrySyncAdapter`** rejects out-of-window `EntityUpdate` envelopes: emits `'sync:error'` with `WireFormatVersionError`, increments `wire_format.unsupported_version.count{shape: 'EntityUpdate'}`.
- **`EventBus`** rejects out-of-window `BusEvent` envelopes; `replayStream` drops out-of-window WAL entries.
- **Transport adapters** (`InMemoryAdapter`, `TCPAdapter`, `UDPAdapter`, `WebSocketAdapter`) gate inbound `Message` envelopes via `Transport.acceptWireVersion()`. Out-of-window envelopes emit `'message-rejected'`.

### Sender stamping

All sender paths stamp `v: LIBRARY_WIRE_VERSION` on outbound envelopes.

### New metrics

- `wire_format.unsupported_version.count{shape}` — fired once per rejected envelope. `shape` ∈ `'Message' | 'EntityUpdate' | 'BusEvent' | 'WALEntry'`.
- `eventbus.wal.replay.dropped{reason}` — fired by `EventBus.replayStream` for out-of-window WAL entries.

### Verification

- `npx tsc --noEmit` clean.
- New: `test/unit/wire-format/version-rejection.unit.test.ts`, `test/integration/cluster/wire-format-mixed-version.integration.test.ts`.

---

## 0.4.1

Real network transport for `Cluster.create()` — closes RFC `docs/specs/v0.4-cluster-network-transport.md` Option (a).

### Added

- **`ClusterConfig.transport?: ClusterTransportConfig`** — optional field on `Cluster.create()` config. When omitted, behavior is unchanged: single-process `InMemoryAdapter`. When set to `{ type: 'tcp' | 'websocket' | 'http', address?, port?, seedNodes? }`, `Cluster.create()` resolves the gossip transport via `createTransport()` — the same factory used by `createNode()`.
- **`ClusterTransportConfig`** interface. Reachable as `ClusterConfig['transport']` until the package-boundary re-export lands.

### Notes

- `transport` (gossip fabric) is independent of `pubsub` (application-level fan-out). A common production config: `transport: { type: 'tcp' }` + `pubsub: { type: 'redis' }`.
- For `in-memory`, `seedNodes` strings are treated as opaque node-id strings. For network adapters they are `host:port` strings forwarded to `BootstrapConfig.processSeedNodes`.

### Verification

- 162 unit suites (2388 tests) green.
- New: `test/integration/cluster/cluster-tcp-membership.integration.test.ts`, `test/integration/cluster/cluster-websocket-membership.integration.test.ts`.
- `npx tsc --noEmit` clean.

---

## 0.4.0

First minor of the v0.4.x line. Per `docs/ROADMAP-v0.4.md` this release is intentionally scoped to **cleanup + correctness + the M4/M11 deferral reversal** — no new features. New transport / wire-versioning / peer-addressed delivery features are staged for v0.4.1 / v0.4.2 / v0.4.3 (RFCs in `docs/specs/v0.4-*.md`).

Migration guide: `docs/migration/v0.4.0.md`.

### Removed (deprecated since v0.3.4 / v0.3.5)

- `ClusterConfig.transport` (renamed to `pubsub` in v0.3.4 with deprecated alias).
- `TransportConfig` type alias (replaced by `PubSubConfig`).
- Routing `TimeoutError` const + type alias (replaced by `ForwardingTimeoutError` in v0.3.5).
- `MessageBatcher.destroy()` (replaced by `stop()` in v0.3.5).
- `KeyManager.decrypt()` legacy `'salt'` literal fallback path. Pre-v0.3.4 encrypted payloads now throw `MalformedEncryptedPayloadError` (new `CoreError` subclass, code `'malformed-encrypted-payload'`). Re-encrypt pre-v0.3.4 data before upgrading.

### Fixed (adapter bugs surfaced by the v0.4-cluster-network-transport RFC)

- **`TCPAdapter.start()`** no longer emits a spurious `DeprecationWarning` on every boot.
- **`TCPAdapter`** rebinds `nodeId.port` after listening on ephemeral port 0 — matches `WebSocketAdapter` behaviour. `getLocalNodeInfo().port` now reports the OS-assigned port.
- **`WebSocketAdapter.send()`** no longer corrupts non-gossip `Message` envelopes by casting them to `GossipMessage`. PING / PONG / arbitrary `Message.type` now route through a non-gossip path.
- **`GRPCAdapter`** marked `@deprecated v0.4.0; removed v0.5.0` — known parsing/storage mismatch in `getConnectedNodes()`, limited consumer adoption. Use TCPAdapter or WebSocketAdapter instead.

### Added — observability (M4 deferral reversal)

- **`ConfigManager`** now accepts optional `metrics?: MetricsRegistry`. Counters: `config.set.count{key}`, `config.delete.count{key}`, `config.read.count{key}`, `config.validation.failure.count{key}`.
- **`ServiceRegistry`** now accepts optional `metrics?: MetricsRegistry`. Counters: `service.endpoint.register.count{service}`, `service.endpoint.unregister.count{service}`, `service.endpoint.select.count{service, strategy}`, `service.endpoint.unknown.count{service}`.

### Added — orchestration (M11)

- **`RebalanceManager.start({ seedOwnership?: boolean })`** — when `true`, the manager walks the wired source (preferring `ResourceRegistry.getAllResources()`, falling back to `ResourceRouter.getKnownEntities()`) at start-time to populate `ownerCache` from existing state. Default `false` preserves v0.3.x behaviour. Closes the websocket-gateway `previousOwnerId` workaround for router-only setups.

### Added — pipeline registry wiring (closes v0.3.9 carry-forward)

- **`PipelineModule.onStart()`** registers the `'pipeline-run'` resource type with `this.context.resourceRegistry` (guarded — no-op for stub registries).
- **`PipelineModule.createResource()`** calls `resourceRegistry.createResource({...})` for every new run; **`finaliseRun()`** calls `resourceRegistry.removeResource(runId)` on terminal state. The DC-4 orphan-handler registry path now works in production. The v0.3.9 fallback (scanning `activeExecutors` + `completedRuns`) becomes defence-in-depth — no longer load-bearing.

### Verification

- 176 unit suites (2456 tests), 13 skipped.
- 43 integration suites (286 tests).
- `npx tsc --noEmit` clean.
- 0 lint errors.

### Companion work (rebased into this release line)

- `5c1eadf` — `dcore` daemon readiness: PID file, `/health` + `/ready` HTTP endpoints, structured logging (text/JSON, file output, runtime level change), `sd_notify READY=1`, configurable drain + shutdown timeouts, `--metrics-port` flag wires `PrometheusHttpExporter`, `SIGHUP` config reload, `--version` flag, gRPC adapter wired end-to-end (was silently downgraded to TCP), 82 new CLI tests. All landed via the parallel CI-binary work track.

## 0.3.9

Hotfix on top of v0.3.8.

### Fixed

- **DC-4 orphan-handler fallback** — v0.3.8's DC-4 rewrote `PipelineModule.handleOrphanedNodeRuns()` to query `resourceRegistry.getResourcesByNode()`, but `PipelineModule.createResource()` doesn't yet register runs in the resource registry (a v0.4.0 wiring task). Result: in deployments and tests where the registry isn't externally populated, the orphan handler returned zero results and `pipeline:run:orphaned` / `pipeline:run:reassigned` events never fired. **Fix:** the handler now walks `activeExecutors` + `completedRuns` as a fallback when the registry has no `pipeline-run` resources for the departed node, restoring the v0.3.7 orphan emission behaviour for both paths. `test/integration/pipeline/pipelineModule.integration.test.ts` scenario 10 (which was breaking CI's `test-integration` job on v0.3.8) is now passing again.

### Verification

- 173 unit suites (2395 tests) green.
- 43 integration suites (286 tests) green — including the previously-failing pipeline scenario 10.
- `npx tsc --noEmit` clean.

### Carry-forward note

Production registry wiring (`PipelineModule.createResource()` → `resourceRegistry.createResource(...)` and the matching cleanup on terminal state) lands in v0.4.0 alongside the M11 `RebalanceManager.start({ seedOwnership })` work. Once registry wiring is in, the fallback path becomes a no-op (the registry path returns first) — the fallback stays as a defence-in-depth for consumers running with a no-op registry stub.

## 0.3.8

Pipeline-module lifecycle + durability cluster from the websocket-gateway rollup. Closes the remaining 5 items (DC-2/3/4/5/8); the rollup is now fully closed (14/14). **No breaking changes.**

### Fixed (HIGH — state machine)

- **DC-2** — `RunStatus` transitions are now wired in the executor. Runs start at `'pending'` (between `createResource()` and the first step), promote to `'running'` after the start event fires, flip to `'awaiting_approval'` while `pendingApprovals` is non-empty, and revert to `'running'` when the last approval is recorded. `getRun(runId).status` now correctly distinguishes "actively executing" from "blocked on a human." Concurrent fork-branch approvals handled (the revert is gated by `pendingApprovals.size === 0`). (`src/applications/pipeline/PipelineExecutor.ts`, `types.ts`)
- **DC-3** — `pipeline:run:checkpoint` event with payload `{ runId, context, currentStepIds, sequenceNumber, at }` is emitted after every step completion (gated by `checkpointEveryN`, default 1; `<= 0` disables). Dual-emits the deprecated dot-form. The event flows through `EventBus.publish` so it lands in the WAL — `PipelineModule.getRunFromCheckpoint(runId)` scans `eventBus.replay()` and returns the highest-`sequenceNumber` payload (or `null` when no WAL or no match). Closes the rehydration gap from the lifecycle audit. `PipelineModule.createResource()` now forwards `checkpointEveryN` from module config to executor opts. (`src/applications/pipeline/PipelineExecutor.ts`, `PipelineModule.ts`, `types.ts`)
- **DC-4** — `handleOrphanedNodeRuns()` now queries the resource registry instead of the local `completedRuns` map. Calls `context.resourceRegistry.getResourcesByNode(departedNodeId)`, filters by `resourceType === 'pipeline-run'`, and picks the new owner deterministically via FNV-1a `stableHash(resourceId) % aliveNodeIds.length` over sorted alive members. The `pipeline:run:reassigned` event's `to` field now carries the real new owner instead of the departed-node placeholder. (`src/applications/pipeline/PipelineModule.ts`)

### Added (MEDIUM — run lifecycle)

- **DC-5** — `PipelineModule.awaitRun(runId): Promise<PipelineRunResult>` lets consumers await run completion synchronously instead of being forced onto the EventBus. Resolves on terminal status (`completed`), rejects with the run's error on `failed`, resolves with the cancelled snapshot on `cancelled`. Throws `EntityNotFoundError` for unknown runIds. Already-terminal runs resolve/reject immediately from a cached `terminalRunResults` map. New `PipelineRunResult` type alias for `PipelineRun`. The additive method preserves backwards-compat with existing `createResource()` consumers — no signature change. (`src/applications/pipeline/PipelineModule.ts`, `PipelineExecutor.ts`, `types.ts`)
- **DC-8** — `PipelineModule.onStop()` now waits up to `onStopGraceMs` (default 5000ms) for in-flight runs to terminate before tearing down the EventBus. Implemented via `Promise.race([Promise.all(taggedAwaiters), sleep(graceMs)])`; per-awaiter settled-flag tracking ensures the warn-on-stuck log line surfaces only the runs still in-flight at the deadline. Cancellation events now reliably reach the WAL before the bus stops. (`src/applications/pipeline/PipelineModule.ts`)

### Tests added

- `src/applications/pipeline/__tests__/run-status-transitions.test.ts` — DC-2 state-machine assertions.
- `src/applications/pipeline/__tests__/checkpoint-event.test.ts` — DC-3 emission cadence + `getRunFromCheckpoint` round-trip.
- `src/applications/pipeline/__tests__/orphan-router-query.test.ts` — DC-4 reassignment via registry + stable hash.
- `src/applications/pipeline/__tests__/awaitRun.test.ts` — DC-5: completion-resolve, failure-reject, cached-terminal, unknown-runId throws, concurrent awaiters.
- `src/applications/pipeline/__tests__/onStop-grace.test.ts` — DC-8: cancel-event delivery before bus teardown, grace-window timeout warning, prompt-stop with no in-flight runs.

### Verification

- 168 unit suites (2388 tests) green.
- 43 integration suites (286 tests) green.
- `npx tsc --noEmit` clean against pipeline files (an unrelated dangling `TransportConfig` re-export in `src/index.ts` from in-flight v0.4.0 work was excluded from this commit and lands in v0.4.0).

### Rollup closure

This release closes DC-2, DC-3, DC-4, DC-5, DC-8 — the lifecycle/durability cluster from `/Users/dev/Projects/websocket-gateway/.planning/handoff/ROLLUP.md`. Combined with v0.3.7 (DC-1, DC-6, DC-7, DC-9, DC-10, DC-11, DC-12, DC-13, DC-14, DC-15), all **14 of 14** rollup items are now closed.

## 0.3.7

Pipeline-module fixes from the websocket-gateway rollup (`/Users/dev/Projects/websocket-gateway/.planning/handoff/ROLLUP.md`): the four HIGH approval-semantics findings + six MEDIUM/LOW polish items. **No breaking changes.**

### Fixed (HIGH — approval semantics)

- **DC-1** — `resolveApproval` now de-duplicates per-`(userId, decision)` for a given `(runId, stepId)`. A second `approve` from the same user is a no-op for the requirement counter and emits `pipeline:approval:recorded` with `reason: 'duplicate'` instead of pushing another record. Closes the bug where one user could satisfy `requiredCount=N` by clicking Approve N times.
- **DC-6** — `comment` field is now propagated from the in-memory `PendingApproval` record into the `pipeline:approval:recorded` event payload (canonical and dot-form). Was previously dropped at emit time.
- **DC-7** — `resolveApproval` is now race-safe via per-step Promise locks. Concurrent `approve` calls for the same `(runId, stepId)` chain through a `Map<stepId, Promise<void>>` so two callers can't both push records and both fire `approval:recorded`.
- **DC-11** — Optional `authorizeApproval?: ApprovalAuthorizer` hook on `PipelineModuleConfig` (and `PipelineExecutorOptions`). When set, fires before any state mutation in `resolveApproval`; rejection throws the new `UnauthorizedApprovalError` (extends `CoreError`, code `'unauthorized-approval'`). When unset, current behaviour preserved.

### Changed (Medium — type tightening)

- **DC-9** — `pipeline:run:paused`, `pipeline:run:resumed`, `pipeline:run:resume-from-step`, and `pipeline:run:retry` are kept in `PipelineEventMap` but each is now annotated `@deprecated Phase 5 — no producer in the current executor`. Consumers can stop dead-code-handling these events; no `PipelineExecutor` site emits them today. Producers will land in v0.4.x alongside the Phase-5 pause/resume workflow.
- **DC-10** — `pipeline:run:retry` payload now includes `runId` (= `newRunId`) alongside the existing `newRunId` / `previousRunId` for clarity. This unblocks run-keyed wire fan-out for the future Phase-5 producer.

### Added (Low — type tightening)

- **DC-12** — `PipelineModule.isHistoryAvailable(): boolean` returns `false` when the module was constructed without `walFilePath` and `true` otherwise. Additive; `getHistory()` continues to return `[]` when WAL is not configured, and its JSDoc now documents the disambiguation contract.
- **DC-15** — `PendingApprovalRow` is now an explicit `export type` from `src/applications/pipeline/index.ts` (it was already surfaced via `export *`; the explicit form documents it as a stable public API).
- **DC-15 (cosmetic)** — `PipelineModule.getMetrics()` now returns an `asOf: string` ISO 8601 timestamp alongside the existing epoch-millis `timestamp`.

### Added (Low — observability)

- **DC-14** — First-token-latency observability for LLM streaming.
  - New event `pipeline:llm:stream:opened` with payload `{ runId, stepId, model, openedAt }` fires once per LLM step at `for await` entry, immediately before the first provider chunk is consumed. Dual-emits the deprecated dot-form `pipeline.llm.stream.opened` for the v0.3.x deprecation window.
  - `StepExecution.llm.firstTokenLatencyMs` (optional) is populated when at least one token was received before cancellation. Wall-clock ms between `stream:opened` and the first `pipeline:llm:token`.
  - `PipelineModule.getMetrics()` now returns `avgFirstTokenLatencyMs` aggregated across every LLM step seen by this node.

### Verified (audit only)

- **DC-13** — Bedrock mid-stream cancellation contract: distributed-core ships **only** the abstract `LLMClient` interface in `src/applications/pipeline/LLMClient.ts`. There is no concrete Bedrock / Anthropic / OpenAI client in this repo (intentional — keeps distributed-core free of vendor SDK dependencies). The `LLMClient.stream` JSDoc now explicitly documents that "`for await` loop must terminate on abort" is the executor-side contract, and that responsibility for tearing down the underlying transport (HTTPS socket, gRPC stream, etc.) on `AbortSignal` fire belongs to the concrete implementation in the consuming project. **No leak is reachable from distributed-core itself.**

### Tests added

- `src/applications/pipeline/__tests__/resolveApproval-semantics.test.ts` — 12 cases covering DC-1 / DC-6 / DC-7 / DC-11 closures.
- `src/applications/pipeline/__tests__/pipeline-event-map-cleanup.test.ts` — DC-9 / DC-10 type and emit-site assertions.
- `src/applications/pipeline/__tests__/getHistory-availability.test.ts` — DC-12 disambiguation.
- `src/applications/pipeline/__tests__/first-token-latency.test.ts` — DC-14 stream-opened emission + metrics aggregation.

### Deferred to v0.3.8

- DC-2 (surface `'pending'` / `'awaiting_approval'` at run level)
- DC-3 (checkpoint event capturing `PipelineRun.context`)
- DC-4 (`handleOrphanedNodeRuns` queries router instead of local map)
- DC-5 (await-able `executor.run()` promise from `PipelineModule.createResource`)
- DC-8 (grace period in `onStop()` before tearing down EventBus)

These are the lifecycle / durability cluster (per the rollup's "Suggested order of attention §4"). They touch a different region of `PipelineExecutor` / `PipelineModule` from the approval-semantics work and are bigger lift; staged for v0.3.8.

### Verification

- 163 unit suites (2367 tests, 13 skipped) green.
- 43 integration suites (286 tests) green.
- `npx tsc --noEmit` clean.
- 0 lint errors (186 pre-existing warnings unchanged).

### Tooling

- `UnauthorizedApprovalError` and `InvalidKeyError` now exported from the package root (`src/index.ts`).
- v0.4.x master roadmap published at `docs/ROADMAP-v0.4.md`, synthesizing 4 RFCs in `docs/specs/v0.4-*.md`.

### Changed (Medium — type tightening)

- **DC-9** — `pipeline:run:paused`, `pipeline:run:resumed`, `pipeline:run:resume-from-step`, and `pipeline:run:retry` are kept in `PipelineEventMap` but each is now annotated `@deprecated Phase 5 — no producer in the current executor`. Consumers can stop dead-code-handling these events; no `PipelineExecutor` site emits them today. Producers will land in v0.4.x alongside the Phase-5 pause/resume workflow. (`src/applications/pipeline/types.ts`)
- **DC-10** — `pipeline:run:retry` payload now includes `runId` (= `newRunId`) alongside the existing `newRunId` / `previousRunId` for clarity. This unblocks run-keyed wire fan-out for the future Phase-5 producer; the canonical and deprecated dot-form (`pipeline.run.retry`) payloads were updated together. (`src/applications/pipeline/types.ts`)

### Added (Low — type tightening)

- **DC-12** — `PipelineModule.isHistoryAvailable(): boolean` returns `false` when the module was constructed without `walFilePath` (so `getHistory()` cannot ever return a non-empty result) and `true` otherwise. Additive; `getHistory()` continues to return `[]` when WAL is not configured, and its JSDoc now documents the disambiguation contract. (`src/applications/pipeline/PipelineModule.ts`)
- **DC-15** — `PendingApprovalRow` is now an explicit `export type` from `src/applications/pipeline/index.ts` (it was already surfaced via `export *`; the explicit form documents it as a stable public API). Consumers should import from `'distributed-core/applications/pipeline'`. (`src/applications/pipeline/index.ts`)
- **DC-15 (cosmetic)** — `PipelineModule.getMetrics()` now returns an `asOf: string` ISO 8601 timestamp alongside the existing epoch-millis `timestamp`. (`src/applications/pipeline/PipelineModule.ts`)

### Added (Low — observability)

- **DC-14** — First-token-latency observability for LLM streaming.
  - New event `pipeline:llm:stream:opened` with payload `{ runId, stepId, model, openedAt }` fires once per LLM step at `for await` entry, immediately before the first provider chunk is consumed. Dual-emits the deprecated dot-form `pipeline.llm.stream.opened` for the v0.3.x deprecation window. (`src/applications/pipeline/PipelineExecutor.ts`, `src/applications/pipeline/types.ts`)
  - `StepExecution.llm.firstTokenLatencyMs` (optional) is populated when at least one token was received before cancellation. Wall-clock ms between `stream:opened` and the first `pipeline:llm:token`. (`src/applications/pipeline/types.ts`)
  - `PipelineModule.getMetrics()` now returns `avgFirstTokenLatencyMs` aggregated across every LLM step seen by this node. (`src/applications/pipeline/PipelineModule.ts`)

### Verified

- **DC-13 (audit only)** — Bedrock mid-stream cancellation contract: distributed-core ships **only** the abstract `LLMClient` interface in `src/applications/pipeline/LLMClient.ts`. There is no concrete Bedrock / Anthropic / OpenAI client in this repo (intentional — keeps distributed-core free of vendor SDK dependencies). The `LLMClient.stream` JSDoc now explicitly documents that "`for await` loop must terminate on abort" is the executor-side contract, and that responsibility for tearing down the underlying transport (HTTPS socket, gRPC stream, etc.) on `AbortSignal` fire belongs to the concrete implementation in the consuming project. **No leak is reachable from distributed-core itself.** If the consuming Bedrock client leaks a socket on abort, that surfaces in the consumer's audit (track there as DC-13a / similar); no v0.4.x follow-up is queued in this repo.

### Tests added

- `src/applications/pipeline/__tests__/pipeline-event-map-cleanup.test.ts` — DC-9: `pause`/`resume`/`resume-from-step`/`retry` keys exist in the type map but no `PipelineExecutor` flow emits them; DC-10: `pipeline:run:retry` payload type carries `runId` alongside `newRunId` / `previousRunId`.
- `src/applications/pipeline/__tests__/getHistory-availability.test.ts` — DC-12: `isHistoryAvailable()` returns `false` when no `walFilePath`, `true` otherwise; `getHistory()` returns `[]` either way when there's no matching event.
- `src/applications/pipeline/__tests__/first-token-latency.test.ts` — DC-14: `pipeline:llm:stream:opened` fires once per LLM step before `pipeline:llm:token`; `getMetrics()` reports `avgFirstTokenLatencyMs > 0` after a streaming run; `StepExecution.llm.firstTokenLatencyMs` populated.

### Verification

- `npx tsc --noEmit` clean.
- Existing pipeline contract / deprecation suites green.

## 0.3.6

Wave 3 of the post-v0.3.3 audit (`docs/audits/2026-04-27-v0.3.3.md`): partial pass at the Mediums. Picks up M1 (LifecycleAware), the most-disruptive piece of M2 (`DistributedLock` constructor-order inconsistency), M4 (`MetricsRegistry` threading on the four primitives that have natural metrics), M5 (`cluster.snapshot()`), M6 (IDs), M7 (`MessageCache` capacity bound + sweep), M9 (`HTTPAdapter` body size limit), M10 (`loadOrCreateNodeId` concurrent-startup coverage), L3 (single source of truth for timer defaults), and L4 (integration-test cleanup hygiene). Remaining API-consistency gaps deferred — see "Deferred to v0.4.x".

### Fixed (Medium — observability)

- **M4** — `MetricsRegistry` is now threadable through `RebalanceManager` (`src/cluster/topology/RebalanceManager.ts`), `AutoReclaimPolicy` (`src/routing/AutoReclaimPolicy.ts`), `EntityRegistrySyncAdapter` (`src/cluster/entity/EntityRegistrySyncAdapter.ts`), and `ClusterLeaderElection` (`src/cluster/locks/ClusterLeaderElection.ts`). Each accepts an optional `metrics?: MetricsRegistry` field on its config, mirrors the optional-registry pattern from `FailureDetector` (v0.3.1) and `ResourceRouter`, and emits:
  - `RebalanceManager` — `rebalance.triggered.count{reason}` (counter), `rebalance.duration_ms{reason}` (histogram).
  - `AutoReclaimPolicy` — `reclaim.attempt.count`, `reclaim.success.count`, `reclaim.failure.count`, `reclaim.skip.count{reason}` (reasons: `strategy-chose-other` | `already-claimed`).
  - `EntityRegistrySyncAdapter` — `sync.publish.count{phase}` (phases: `create` | `update` | `delete` | `transfer` | `apply`), `sync.error.count{phase}` (phases: `publish` | `apply`). Error counters fire even when `silentErrors: true`; metrics are observability and silencing them defeats the point.
  - `ClusterLeaderElection` — `leader_election.elected.count{group}`, `leader_election.deposed.count{group}`.

  **`ConfigManager` and `ServiceRegistry` are intentionally not threaded.** Both surfaces lack a load-bearing event that maps cleanly to a counter — `ConfigManager` is a passive read-through cache and `ServiceRegistry` is a small accessor on top of `ClusterManager`. Re-evaluate when those surfaces grow active behavior.

### Fixed (Medium — correctness / DoS)

- **M7** — `MessageCache` now has a hard `maxSize` cap (default `100_000`) and a periodic eviction sweep (default `30 s`, `unref()`'d). On `add()` overflow the oldest 10% of entries (Map insertion order) are evicted before insertion. The sweep timer can be disabled with `sweepIntervalMs: 0`. New `destroy()` method tears the timer down. Closes the producer-only memory leak: previously eviction only ran on `has()` / `size()`, so a path that never reads (e.g. fan-out senders) grew the cache forever.
- **M9** — `HTTPAdapter` now enforces a `maxBodyBytes` cap on inbound HTTP gossip (default `1 MiB`). Requests with a `Content-Length` header over the cap are rejected with HTTP `413` before the body is read; chunked uploads that exceed the cap mid-stream are also rejected with `413` and the connection is destroyed. Closes the unbounded-`JSON.parse(body)` DoS vector.
- **M10** — `loadOrCreateNodeId` now coalesces concurrent in-process callers via a per-path `Map<string, Promise<string>>`. A `Promise.all` of 5 fresh callers against the same path now generates exactly one id and writes the file exactly once (cross-process safety still relies on `atomicWriteFile`'s rename-after-fsync — last writer wins, but every caller observes the same on-disk value). Added `test/unit/identity/node-identity.unit.test.ts` regression.

### Fixed (Low)

- **L3** — Timer defaults consolidated to a single source of truth. `BootstrapConfig.defaults` (a frozen `BOOTSTRAP_DEFAULTS` const, also exported) holds the canonical values for `joinTimeout`, `gossipInterval`, `heartbeatInterval`, `deadTimeout`, and `enableActiveProbing`. The `Cluster` facade now reads from `BOOTSTRAP_DEFAULTS` rather than declaring its own `DEFAULT_FAILURE_DETECTION` literal. `BootstrapConfig.create()` and the constructor positional defaults likewise reference the new const. Closes the audit's "three sources of truth" finding for timer constants.
- **L4** — `test/integration/cluster/seed-node-failover.integration.test.ts` and `test/integration/cluster/rolling-restart.integration.test.ts` now call `InMemoryAdapter.clearRegistry()` in their `afterEach`. Stale node entries from one test were leaking into the next, producing nondeterministic membership counts.

### Fixed (Medium)

- **M1** — `Node`, `Cluster`, and `DistributedLock` now declare `implements LifecycleAware` (`src/common/Node.ts`, `src/cluster/Cluster.ts`, `src/cluster/locks/DistributedLock.ts`). `RangeCoordinator` was already converted in v0.3.5 (H4).
  - `Node` already had `start()` / `stop()`; added a public `isStarted(): boolean` (the existing `isRunning()` is now a `@deprecated v0.3.6` alias scheduled for v0.4.0 removal).
  - `DistributedLock` had **neither** `start()` / `stop()` nor `isStarted()`. Added all three; `start()` is bookkeeping-only (the lock has no resources of its own — it composes over an externally-owned registry), `stop()` clears any TTL timers and forgets locally-held handles.
- **M2** — `DistributedLock` accepts both positional and config-object construction (`src/cluster/locks/DistributedLock.ts`). The new form `new DistributedLock({ registry, localNodeId, ...config })` mirrors the option-shape of `Cluster.create()`. The legacy positional form `(registry, localNodeId, config?)` is retained for source compatibility through v0.3.x and logs `[DEPRECATED v0.3.6]` once per process on first use; it will be removed in v0.4.0. **`ConfigManager` and `ResourceRouter` are intentionally left alone** — see "Deferred" below.

### Added

- **M5** — `cluster.snapshot(): ClusterSnapshot` postmortem aggregator (`src/cluster/Cluster.ts`). Returns a flat, JSON-friendly POJO suitable for log lines, debug endpoints, and crash dumps. All sub-fields degrade gracefully (empty array / `null`) when the relevant primitive isn't wired into this `Cluster` instance — `snapshot()` never throws, even before `start()` or after `stop()`. The new `ClusterSnapshot` interface family lives in `src/cluster/types.ts`. Wiring matrix in v0.3.6: membership + ownership + locks + metrics populated; rebalance-manager and WAL coordinator wiring deferred.
- **M6** — IDs now generated via `crypto.randomUUID()` instead of `Math.random().substr(...)`. Affects internal correlation only; no public-API change.

### Deferred to v0.4.x

The audit's M2 finding lists three primitives with mismatched constructor argument order (`ResourceRouter`, `DistributedLock`, `ConfigManager`). Only `DistributedLock` is fixed in this release. The remaining inconsistencies are deferred to v0.4.x because:

- **`ResourceRouter(localNodeId, registry, cluster, config?)`** — adding a config-object overload here ripples through `Cluster.create()` and the `examples/` worked examples; better to do alongside M3 (Option/Config naming sweep).
- **`ConfigManager(registry, config)`** — only two positional args, lower confusion factor. Defer.
- **M3** — Option type naming (`*Config` vs `*Options` vs no suffix) — a coordinated rename across `src/index.ts` exports; needs its own release window.
- **M4 (partial)** — `ConfigManager` and `ServiceRegistry` left without a `metrics` field; neither surface has a natural counter today (passive read-through and small accessor respectively). Re-evaluate when active behavior is added.
- **M5 wiring** — `Cluster.snapshot().inflightRebalances` and `walPosition` populate when the facade gains a `RebalanceManager` and a `WALCoordinator` respectively. Currently always `[]` / `null`.

### Tests added

- `test/unit/cluster/cluster-snapshot.unit.test.ts` — covers the M5 aggregator: empty-state, post-start membership, ownership and lock entries, fence-sidecar exclusion, metrics threading, snapshot-after-stop safety, and the `LifecycleAware` declaration.
- `test/unit/cluster/locks/distributed-lock-config-overload.unit.test.ts` — covers the M2 config-object overload, the legacy form's once-per-process deprecation log, and the new `LifecycleAware` contract on `DistributedLock`.
- `test/unit/cluster/topology/rebalance-manager-metrics.unit.test.ts` — M4 metrics on `RebalanceManager`.
- `test/unit/routing/AutoReclaimPolicy.metrics.test.ts` — M4 metrics on `AutoReclaimPolicy` (success / skip / failure paths + no-registry no-op).
- `test/unit/cluster/entity/EntityRegistrySyncAdapter.metrics.test.ts` — M4 metrics on `EntityRegistrySyncAdapter` (publish / apply / error paths).
- `test/unit/cluster/locks/ClusterLeaderElection.metrics.test.ts` — M4 metrics on `ClusterLeaderElection` (elected / deposed counters per group).
- `test/unit/transport/MessageCache.test.ts` extended — M7 `maxSize` cap (oldest-10% eviction), `destroy()` idempotency, periodic-sweep behavior, `sweepIntervalMs: 0` opt-out.
- `test/unit/transport/HTTPAdapter.body-limit.unit.test.ts` — M9 `maxBodyBytes` rejection with HTTP 413, accept-under-cap, and 1 MiB default.
- `test/unit/identity/node-identity.unit.test.ts` extended — M10 concurrent-startup regression guard (`Promise.all` of 5 fresh calls against the same path → single id, single write).

### Verification

- `npx tsc --noEmit` clean.
- All `test/unit/cluster/` and `test/unit/common/` suites green.

## 0.3.5

Wave 2 of the post-v0.3.3 audit (`docs/audits/2026-04-27-v0.3.3.md`): 5 remaining Highs + 14 newly-implemented system tests + 2 new findings (H8a, H9a) surfaced during test work and queued for v0.3.6.

### Fixed (High)

- **H2** — `Connection.resetTimeout()` per-message idle timer now `unref()`'d (`src/connections/Connection.ts:181`). Heartbeat timer was already unref'd; this closes the 60-s shutdown-hang window when many connections are still draining.
- **H3** — `MessageBatcher` now `implements LifecycleAware` (`src/transport/MessageBatcher.ts`). `start()` / `stop()` / `isStarted()` are idempotent; `stop()` clears all flush timers, queues, and listeners. `destroy()` retained as a deprecated alias that warns once and forwards to `stop()`. Flush `setTimeout` now also `unref()`'d. The transports that construct `MessageBatcher` (3 e2e sites listed in the file header) need lifecycle wiring — tracked separately.
- **H4** — `RangeCoordinator` listener cleanup + timer hardening (`src/coordinators/RangeCoordinator.ts`). Bound-handler-as-field pattern (mirror of `ClusterTopologyManager`); rebalance interval now `unref()`'d; `setImmediate` tracked and cleared on `stop()`. Renamed internal boolean `isStarted` → `_isStarted` and added the public `isStarted(): boolean` so the class can declare `implements LifecycleAware`.

### Changed

- **H6** — Renamed routing `TimeoutError` → `ForwardingTimeoutError` (now extends `CoreError`, with stable `code: 'forwarding-timeout'` + public `ms` field). The old `TimeoutError` is kept as a `const` + `type` alias (`@deprecated v0.3.5`) and preserves reference equality, so `instanceof` checks against either name now correctly match the `CoreError` hierarchy.

### Tests added

- **H7** — `test/integration/cluster/rebalance-manager.integration.test.ts` (3 scenarios: auto-interval rebalance across 3 nodes, member-joined → `ownership:gained` end-to-end through `EntityRegistrySyncAdapter`, concurrent `rebalanceNow()` from two nodes).
- **H8** — `test/unit/persistence/wal/wal-corrupted-segment.unit.test.ts`. **Surfaced a new finding (H8a, queued for v0.3.6):** truncating a middle WAL segment mid-entry causes `readAll()` to silently drop the malformed entry plus everything after it in that segment. Only a `console.warn` fires; no throw, no event, no return-value signal. The error-surfacing assertion is `it.skip`'d with a `TODO H8a` reference; the documented-behaviour assertion passes.
- **H9** — `test/unit/persistence/wal-rotation.unit.test.ts` extended with `'handles concurrent appends across the rotation boundary'`. **Surfaced a new finding (H9a, queued for v0.3.6):** under `Promise.all`, all 50 concurrent appends observe `getSize()` before any flush, so the rotation size-gate doesn't trip. LSN integrity is preserved (unique + contiguous; readback returns all 50 entries), but the active segment grows past `maxFileSize`.
- **H10** — Triaged 29 `it.todo` stubs across `test/system/`. **14 implemented** (metrics formatting, encryption round-trip + key derivation + AEAD-tampering rejection, MessageCache TTL, RetryManager success/exhaustion, WAL replay, etc.). **15 deferred** as labelled `describe.skip(...)` blocks with `BLOCKED ON: <X>` rationale (chaos-injection harness, multi-node fixtures, process-restart fixtures, etc. — the kind of infrastructure whose absence is itself documented). **0 deleted.** Net result: zero `it.todo` remain in the system suite.

### Verification

- 150 unit suites (2297 tests, 14 skipped), 43 integration suites (286 tests) — all green.
- `npx tsc --noEmit` clean.
- Ownership-vacuum benchmark unchanged: 22-30 ms median.

### Queued for v0.3.6 (audit Wave 3)

- **H8a** WAL silent tail-drop on corrupted segment — needs error surfacing (return-value signal or `'corruption'` event).
- **H9a** Concurrent-append rotation race — needs append serialization or per-flush size re-check.
- Mediums M1-M10 from the audit (LifecycleAware + constructor-order + Option-naming consistency, MetricsRegistry threading, `cluster.snapshot()` postmortem aggregator, `Math.random()` IDs → `crypto.randomUUID()`, MessageCache add()-side eviction, `RebalancePolicy`/`RebalanceManager` private-state cast cleanup, HTTPAdapter body size limit, `loadOrCreateNodeId` concurrent-startup test).
- Lows L1 (kept), L3 (timer-default unification), L4 (`InMemoryAdapter.clearRegistry()` in remaining integration `afterEach`).

## 0.3.4

## 0.3.3

Hygiene release on top of v0.3.2.

### Fixed

- **`ResourceRouter` no longer emits `resource:orphaned` twice for the LEAVING → DEAD sequence.** The v0.3.2 fix added `_handleNodeLeft` invocation on the `member:updated` (LEAVING) transition; the existing `member-left` (DEAD) listener also called it. In production with AutoReclaim wired, the second invocation is a no-op because the registry's entries are already reclaimed. With AutoReclaim absent or slow, the same orphan event fired twice. The `member-left` listener now also respects the `_orphanedFor` guard.

### Added

- `test/unit/routing/ResourceRouter.member-status.unit.test.ts` — focused unit coverage for the v0.3.2 path-C fix logic. Caught the double-emit edge case above. 7 cases.

### Tooling

- TypeDoc reference regenerated for the `v0.3.2` / `v0.3.3` exports (`npm run docs:api` → `docs/api/`).

## 0.3.2

Unblocks `websocket-gateway` Wave 4. Closes the path-C gap pinned in v0.3.1.

### Fixed

- **`AutoReclaimPolicy` now fires during the graceful-stop `LEAVING` window** (path-C, option 2). `ResourceRouter` listens for `member:updated` and `member:joined` from `ClusterManager`. When a peer transitions ALIVE → non-ALIVE, the router fires `_handleNodeLeft` immediately rather than waiting for the failure detector to mark the peer DEAD. Empirical effect: the ownership-vacuum window after a planned `node.stop()` collapses from ~5-6 seconds to one gossip interval (~50 ms by default).
- Idempotent: a per-node guard ensures the LEAVING → DEAD sequence emits orphans only once. ALIVE → SUSPECT → ALIVE recovery clears the guard so a future genuine departure still fires.

### Verified

- `test/integration/auto-reclaim-graceful-stop.test.ts` — flipped from "pins gap" (v0.3.1) to "pins fix" (v0.3.2). Asserts `reclaim:attempted` fires on the survivor that wins HashPlacement, every node-B-owned room is reassigned within 2 s, no orphan rooms remain owned by the leaving node.
- 138 unit suites (2211 tests) + 42 integration suites (283 tests) — all green.

### websocket-gateway impact

Wave 4 (RebalanceManager + CRDT for room ownership) is now unblocked. Verify on your stack:

1. `ownership:gained` / `ownership:lost` fire as expected on the surviving nodes when a node-stop is observed.
2. Y.js loser-side handling (your scope per the partition decision).
3. Tombstone TTL for your `CrdtEntityRegistry` config (the recommended `7 * 24 * 3600 * 1000` is appropriate for chat/presence rooms).

## 0.3.1

Closes the websocket-gateway integration-spec gaps (DC-1.1 through DC-6.3 plus DC-2.4 surfaced mid-stream). Most additions are backwards compatible; the WAL change is a bug fix that replaces a hard-failure with rotation.

> **Note on numbering.** v0.3.0 was previously tagged for an unrelated Tier-1 release (`ownsRouter` flag + `onReclaim` hook). The integration-spec response and its end-to-end hotfixes ship together as 0.3.1.

### Documented

- **Path-C finding** — `AutoReclaimPolicy` does not fire during the graceful-stop `LEAVING` window. Pinned by `test/integration/auto-reclaim-graceful-stop.test.ts`. Root cause and three fix options documented in `docs/ROADMAP.md` §4a. Targeted for `v0.3.2`.

### Fixed

- **`CrdtEntityRegistry.applyRemoteUpdate` now emits `entity:*` events on remote merges.** Previously silent — `ResourceRegistry` → `RebalanceManager.ownership:lost/gained` never fired under CRDT. Adds `entity:created` / `entity:updated` / `entity:transferred` / `entity:deleted` to match `InMemoryEntityRegistry.applyRemoteUpdate`. Regression: `test/unit/cluster/entity/crdt-remote-events.unit.test.ts`.
- **`CrdtEntityRegistry` self-replay short-circuit.** With the entity-event fix above, `EntityRegistrySyncAdapter` would re-publish events triggered by its own applied updates, creating an infinite sync→apply→emit→sync loop that OOM'd in seconds. `applyRemoteUpdate` now no-ops when `existing.logicalTs === incoming.ts` AND author matches.
- **`RebalanceManager` ownership-event coverage.** Previously only listened to `resource:migrated`; missed AutoReclaim's claim-based path (`resource:created`). Now also listens for `resource:created` on `ResourceRegistry` and `resource:claimed` / `resource:transferred` / `resource:released` directly on the `ResourceRouter`.
- WAL no longer throws when the active segment exceeds `maxFileSize`. Existing consumers had a latent crash on long-running clusters (DC-3.3).
- `formatPrometheus` and the legacy `MetricsExporter` no longer emit `# HELP <name> undefined` for registry-derived metrics with no description (DC-2.4).

### Added

- **`RebalanceManager`** (`src/cluster/topology/RebalanceManager.ts`) — single named orchestrator that composes `ResourceTopologyManager`, `RebalancePolicy`, and `AutoReclaimPolicy` under one lifecycle. Triggers on membership change, an interval timer, and explicit `rebalanceNow()`. Emits `ownership:gained` / `ownership:lost` events derived from `resource:migrated` (closes DC-4.1, 4.3).
- **`loadOrCreateNodeId(filePath)`** (`src/identity/NodeIdentity.ts`) — read or generate-and-persist a stable node id. Surfaced via `NodeOptions.identityFile` in the front-door for safe rolling deploys (closes DC-1.3).
- **`WALSegmentManager`** (`src/persistence/wal/WALSegmentManager.ts`) — multi-segment WAL layout. Replaces the prior 100 MB hard-fail with rotation: when the active segment exceeds `maxFileSize`, it is renamed to `<basePath>.NNNN` and a fresh active segment is opened. Readers span all segments in LSN order (closes DC-3.3).
- `MetricsRegistry.counter(name, labels, description)` — optional third argument; `gauge()` and `histogram()` likewise. The description is surfaced as `# HELP` in Prometheus output. Missing descriptions render no `# HELP` line rather than `# HELP foo undefined` (closes DC-2.4).
- `MetricSample.help?: string` — optional field on the snapshot type carrying the description.
- `FailureDetector` accepts an optional `MetricsRegistry` and records `failure_detector.node_suspected.total`, `failure_detector.node_failed.total`, `failure_detector.phi.value` on transitions (closes DC-5.1).
- `EventBus` emits `eventbus.wal.replay.entries` and a `[eventbus] resumed from WAL: N entries in Tms` log line on bootstrap when WAL replay observes >0 entries (closes DC-3.2).
- `ChaosInjector` constructor accepts `installSignalHandlers?: boolean` (default `true`); on `start()` registers `SIGINT` / `SIGTERM` handlers that clear all faults before exit (closes DC-5.2).
- `ChaosInjector` config accepts `maxConcurrentFaults?: number` and `maxFaultsPerMinute?: number`. Over-budget faults are dropped and emit `'fault-dropped'` with `reason: 'concurrent-limit' | 'rate-limit'` (closes DC-5.3).
- `examples/cluster-multinode/` — runnable two-process example demonstrating `tcp` / `websocket` transport, `loadOrCreateNodeId`-backed identity, and graceful rejoin (closes DC-1.1).
- `test/integration/graceful-leave.test.ts` — verifies that `node.stop()` is announced (`ALIVE → LEAVING` within one gossip interval), not inferred via failure detection (closes DC-1.2).
- `docs/INTEGRATION.md` §8.1 / §8.2 / §8.3 / §8a / §8b — Prometheus label conventions, histogram semantics, custom `/metrics` paths, WAL file-layout, fsync semantics, cross-module event routing, wire-format versioning (closes DC-2.1, 2.2, 2.3, 3.1, 3.4, 6.2, 6.3).
- `docs/ARCHITECTURE.md` "Graceful leave" section.
- `docs/API.md`, `docs/INTEGRATION.md`, `docs/ROADMAP.md` — handwritten consumer documentation; TypeDoc reference now generated via `npm run docs:api`.
- Annotated `examples/chat/src/ChatApplicationModule.ts` as the third-party `ApplicationModule` template (closes DC-6.1).
- **`distributed-core/testing`** subpath export — `FixtureCluster`, `FixtureEventBus`, and re-exported `FixtureLLMClient`. Drop-in fixtures for jest / vitest / mocha; list under `devDependencies`. Both wrappers implement `LifecycleAware` so test teardown is `await fixture.stop()`.
- `examples/room-ownership/` — runnable 3-node demo of `RebalanceManager` + `HashPlacement` + ownership migration on node kill. Logs `ownership:gained` / `ownership:lost` for every transition.

### Documented (no behaviour change)

- **Partition behaviour** — `docs/ARCHITECTURE.md` now documents an honest verdict from the partition-safety integration test (`test/integration/partition-safety.test.ts`): after a partition + AutoReclaimPolicy + heal sequence, both halves keep the owner they picked during the split. The library does **not** auto-reconcile — `InMemoryEntityRegistry.applyRemoteUpdate` for `'CREATE'` is guarded by `if (!this.entities.has(entityId))` and silently drops cross-half messages. Reconciliation requires the consumer to call `router.release()` + `router.claim()` on the chosen authoritative side. Closes DC-4.4 honestly rather than papering over it.

### Tooling

- TypeDoc configured for the five subpath entrypoints; `npm run docs:api` renders to `docs/api/`.

## 0.3.4

Wave 1 of the post-v0.3.3 audit (`docs/audits/2026-04-27-v0.3.3.md`): all 5 Criticals + 2 highest-impact Highs.

### Security (Critical)

- **`KeyManager.encrypt()` now uses a per-encryption random salt** (`crypto.randomBytes(16)`), persisted alongside the ciphertext. The previous literal `'salt'` defeated password-stretching on `scryptSync`. `decrypt()` reads the salt from the payload; if absent (legacy data), falls back to the literal salt with a `[DEPRECATED v0.3.4]` log line. Closes audit C1.
- **`ConsistentHashRing` now hashes keys with SHA-256 instead of MD5** (FIPS 140 compliance). The new implementation truncates SHA-256 to the same 4-byte width — ring shape preserved within a single run, hash result cached per key. **Wire-protocol-breaking for mixed-version deployments using `HashPlacement`** — recommended rollout: drain → upgrade all nodes → resume. Closes audit C2.

### Fixed (Critical correctness)

- **`FailureDetector` listener cleanup in `stop()`.** Constructor previously added 3 listeners with inline arrows (`member-joined`, `member-left`, `transport.onMessage`) that `stop()` never removed. Restart-in-place leaked duplicate listeners every cycle. Now uses bound-handler-as-field pattern; verified by 5x start-stop cycle test. Closes audit C3.
- **`ClusterManager` listener cleanup in `stop()`.** Same pattern as C3 — 5 listeners (4 membership + 1 transport) leaked per restart. Now uses bound-handler-as-field; the membership listeners are still attached eagerly to preserve existing dual-emit-bridge behaviour, with an idempotent attach/detach helper. Closes audit C4.
- **`Cluster.create()` no longer silently uses `InMemoryAdapter` for transport when `transport: { type: 'redis' }` is configured.** The `Cluster` facade only configures cross-node PubSub fabric (gossip / failure detection always uses `InMemoryAdapter` in this facade — a real Redis transport is a v0.4.x work item). Closes audit C5; see "Changed — breaking-but-aliased" below.

### Fixed (High)

- **`LeaderElection._cycle()` race in `stop()`.** `tryAcquire` acquired before the post-stop `isRunning` check, so a stopped node could "become leader" and never release. Now re-checks `isRunning` after the await; late handles are released best-effort. Same pattern applied to the `extend()` path. Closes audit H1.
- **Silent error swallowing on cross-node sync paths.** `EntityRegistrySyncAdapter.publish` and `applyRemoteUpdate` previously used `.catch(() => {})` — a failing PubSub silently broke cross-node sync (split-brain with no log/event/metric). Now routes through `defaultLogger.error(...)` and emits `'sync:error'` with `{ phase, topic, error }`. Optional `silentErrors?: boolean` config (default `false`) for intentional suppression. Same pattern applied to `EntityRegistryBootstrapper` and `Cluster.ts` teardown errors. Closes audit H5.

### Added

- **L1 — `KeyManager` validates supplied PEMs at construction** via `crypto.createPrivateKey()` / `createPublicKey()`. Bad PEM throws a new `InvalidKeyError` (CoreError subclass with `keyKind: 'private' | 'public'`) eagerly rather than lazily on first `sign()`.
- **`benchmarks/ownershipVacuum.bench.ts`** — measures graceful-stop → `ownership:gained` latency over 10 runs. Fails CI if max > 1000 ms (consumer-suggested regression budget). Local baseline: min 22 ms, median 25 ms, max 30 ms.
- **CI tag-release-gate.** New job in `.github/workflows/ci.yml` triggers on `v*` tag pushes; verifies all 6 dist entrypoints + ESM bundle are generated, runs unit + integration tests. Catches the v0.3.2 stale-dist scenario reported by `websocket-gateway`.

### Changed — breaking-but-aliased

- **`ClusterConfig.transport` renamed to `ClusterConfig.pubsub`.** The old name was misleading: the `Cluster` facade only configures the cross-node PubSub fabric, not full transport — cluster gossip / membership / failure detection always run over an in-process `InMemoryAdapter`. The old `transport` field still works through v0.3.x via a deprecated alias and emits a `[DEPRECATED v0.3.4]` warning through the configured Logger; it will be removed in v0.4.0. If both `pubsub` and `transport` are provided, `pubsub` wins. The exported type `TransportConfig` is also aliased to the new `PubSubConfig`. Building a real Redis transport for membership is tracked separately for v0.4.x.

### Tooling

- `prepublishOnly` now runs `clean && build && npm test` (was just `clean && build`).
- CI workflow now triggers on `tags: [v*]` in addition to main pushes / PRs.
- Teardown ordering in `examples/room-ownership/run.ts` corrected with a load-bearing comment about why production code should `node.stop()` BEFORE tearing down the local ownership wiring (so `ownership:lost` fires on the local manager and consumers can flush presence state).
- API doc correction: `EntityRegistryFactory.create({ ..., crdtOptions: { ... } })`, not `options:`. Updated `docs/handoff/v0.3.1-response.md`.

### Deprecated

- Event names `member-joined`, `member-left`, `member-updated`,
  `membership-updated` are deprecated in favor of `member:joined`,
  `member:left`, `member:updated`, `membership:updated`. Both names
  fire simultaneously via a dual-emit bridge. Old names will be removed in
  a future release. Affected classes: `MembershipTable`, `ClusterManager`,
  `ChannelManager`, `PubSubManager`.
- Bare `started`, `stopped` events on `ClusterManager`, `ClusterLifecycle`
  (both `src/cluster/lifecycle/` and `src/cluster/core/lifecycle/`),
  `ObservabilityManager`, and `ClusterTopologyManager` are deprecated in
  favor of `lifecycle:started` and `lifecycle:stopped`. Same dual-emit
  strategy applies — old names continue to fire.
- The bare `error` event on `ClusterLifecycle`, `ObservabilityManager`, and
  `ClusterTopologyManager` is intentionally **not** dual-emitted. Node's
  `EventEmitter` treats unhandled `error` events specially (throws if no
  listener); adding a silent alias would suppress that safety mechanism.
  Those classes will adopt `lifecycle:error` in a future breaking release.

### Added

- `PipelineModule.getPendingApprovals(): PendingApprovalRow[]` — returns structured rows for every approval step currently awaiting a decision on this node. Each row includes `runId`, `stepId`, `pipelineId`, `approvers`, optional `message`, and `requestedAt` (ISO 8601). Synchronous; data is in-memory. Intended for the `PendingApprovalsPage` bridge call — cluster-wide aggregation is the bridge's responsibility.
- `PendingApprovalRow` type exported from `distributed-core` (via `src/applications/pipeline/PipelineModule.ts`).

### Added — primitives and modules

- `LifecycleAware` interface in `src/common/LifecycleAware.ts`. All primitives
  with explicit start/stop declare `implements LifecycleAware` and expose
  `isStarted(): boolean`. Calls to `start()` and `stop()` are idempotent.
  Now extended to legacy modules: `ClusterManager`, `GossipStrategy`,
  `FailureDetector`.
- `CoreError` base class in `src/common/errors.ts` with subclasses:
  `NotStartedError`, `AlreadyStartedError`, `ConflictError`, `TimeoutError`,
  `InvalidTransferTargetError`, `NotOwnedError`, `SessionNotLocalError`,
  `WalNotConfiguredError`, `RemoteOwnerError`, plus reparented
  `LocalResourceError` and `UnroutableResourceError`.
- `ConfigManager` + `ServiceRegistry` primitives (typed distributed config,
  service discovery with selection strategies).
- `EntityRegistrySyncAdapter` — generic cross-node sync for any
  `EntityRegistry` (replaces the per-primitive sync pattern).
- `AutoReclaimPolicy` — observer that re-claims orphaned resources via the
  configured `PlacementStrategy`.
- `ClusterLeaderElection` — leader identity made cluster-visible via
  `ResourceRouter`.
- `QuorumDistributedLock` — majority-ACK lock over PubSub.
- `DistributedSession` — owned session containers with idle eviction.
- `SharedStateManager` — refactored onto `DistributedSession`, removing
  ~92 lines of duplicate ownership/eviction code (breaking constructor change).
- `FailureDetectorBridge` — translates `node-failed` events into cleanup on
  `ResourceRouter`, `ConnectionRegistry`, and `DistributedLock`.
- `ConnectionRegistry` — TTL-heartbeat connection ownership; opt-in
  `allowReconnect` revives existing entries on duplicate registration.
- `ServiceRegistry` — pluggable per-endpoint health checks with
  `service:unhealthy` / `service:healthy` / `service:healthcheck-error` events.
- `EventBus` — typed events with WAL persistence, durable subscriptions
  with checkpoint resume, configurable auto-compaction
  (`autoCompactIntervalMs`).
- `ForwardingRouter` + `HttpForwardingTransport` + `ForwardingServer` —
  pluggable cross-node RPC over an HTTP wire protocol.
- `BackpressureController` — per-key queues with drop-oldest /
  drop-newest / reject strategies + optional `RateLimiter`.
- `RateLimiter` — token-bucket per key with lazy refill.
- `MetricsRegistry` — Counter, Gauge, Histogram (bounded ring buffer).
  Optional `namespace` prefix and `defaultLabels` at construction; `child()`
  returns a sub-registry sharing the parent's store.
- `MetricsRegistry` integration: every primitive accepts an optional
  `metrics?: MetricsRegistry` config field with `?.`-guarded emissions.
- `PrometheusExporter` — `formatPrometheus()` and `PrometheusHttpExporter`
  (LifecycleAware, Node `http`).
- `WALSnapshotVersionStore` — durable snapshot store with `compact()`.
- `WriteAheadLogEntityRegistry.compact()` — log compaction for entity registries.
- `RealCompactionExecutor` (`src/persistence/compaction/`). All four
  compaction strategies (Time-, Size-Tiered-, Leveled-, Vacuum-Based) now
  perform real filesystem compaction when input segments exist; fall back
  to computed-metrics simulation otherwise (preserving unit-test
  compatibility).
- `EntityRegistryBootstrapper` (`src/cluster/entity/`) — snapshot-bootstrap
  for joining nodes. Performs a PubSub request/response round-trip to fetch
  current entity state from a peer before the joining node begins serving
  traffic. Complements `EntityRegistrySyncAdapter` (which handles incremental
  updates only).
- `PubSubHeartbeatSource` (`src/cluster/failure/`) — self-contained heartbeat
  driver that publishes heartbeat ticks over a PubSub topic, feeding
  `FailureDetector` without requiring the caller to manage a timer loop. Closes
  the "caller-wired heartbeat" gap noted in the Deferred section.
- `HttpsForwardingTransport` + `HttpsForwardingServer` (`src/routing/`) — TLS
  variants of `HttpForwardingTransport` / `ForwardingServer`. Identical wire
  protocol (POST `{pathPrefix}/{resourceId}`); transport layer upgraded to
  HTTPS. `HttpsForwardingTransport` uses a shared `HttpsAgent` for connection
  pooling and mTLS / CA-pinning via `tlsOptions`. `HttpsForwardingServer` wraps
  Node's `https.createServer` with the same `tlsOptions`.
- `ForwardingServer` `metricsRegistry` config field — mounts a Prometheus scrape
  endpoint at `GET /metrics` (configurable via `metricsPath`) on the same port
  as the forwarding server. Closes the "pull-based /metrics route" gap noted in
  the Deferred section.
- `RateLimiter.maxBuckets` and `idleEvictMs` — bounded bucket map; triggers lazy
  probabilistic eviction (1% chance per check) when `maxBuckets` is exceeded.
  Idle buckets (full and untouched for `idleEvictMs` ms) are evicted. Defaults:
  10 000 buckets, 5-minute idle TTL.
- `atomicWriteFile` and `fsyncFile` (`src/persistence/atomicWrite.ts`) —
  temp-write → fsync → rename helper used by WAL, snapshot, checkpoint, and
  compaction paths to guarantee durability on crash. `fsyncFile` flushes an
  existing file before unlinking input segments in a compaction pipeline.
- `SignedPubSubManager` — optional message authentication wrapper using
  `KeyManager`. Drops or flags unverified messages.
- `PipelineModule` + `PipelineExecutor` — server-side port of MockExecutor
  for cluster-aware pipeline execution. `LLMClient` is an interface only —
  vendor SDK implementations live in the consuming project.
  Phase-4 bridge surface: `getRun(runId)`, `getHistory(runId, fromVersion?)`,
  `listActiveRuns()`, `runsAwaitingApproval` metric, and a placeholder
  `pipeline.run.reassigned` event.

### Added — infrastructure and tooling

- `examples/cluster-collab/` — end-to-end demo composing 9 primitives,
  with multi-node failure / auto-reclaim simulation.
- `README.md`, `docs/ARCHITECTURE.md`, `docs/CLUSTER-READINESS-PLAN.md`,
  `docs/PIPELINE-INTEGRATION.md`, `docs/EVENT-NAME-AUDIT.md`,
  `docs/DEPLOYMENT.md`.
- `Dockerfile` (multi-stage, verified-building), `.dockerignore`,
  `k8s/` manifests (namespace, configmap, headless service, statefulset
  with anti-affinity + init container + probes).
- `benchmarks/` directory — per-primitive throughput + p50/p90/p99
  harness, runnable via `npm run bench`.
- `.gitignore` — keeps `node_modules/`, `dist/`, `coverage/`, `.claude/`
  out of commits.
- Multi-node integration test harness in `test/integration/helpers/`
  with `ClusterSimulator` for partition / heal / kill scenarios.

### Fixed

- `InMemoryEntityRegistry.applyRemoteUpdate` emits `entity:created` /
  `entity:updated` / `entity:deleted` / `entity:transferred` events, matching
  local-mutation paths. Required for `ConfigManager`,
  `EntityRegistrySyncAdapter`, and other downstream primitives.
- Persistence e2e test `high-throughput-compaction` now passes. Root cause:
  `TimeBasedCompactionStrategy.executeCompaction()` was simulated — no real
  I/O. Replaced with `RealCompactionExecutor`-backed path.
- Lint errors (45 → 0) blocking CI.
- Stale `test-e2e-chat` CI job + npm script removed (directory moved to
  `examples/` earlier).
- `EventBus` version counter resets on restart caused WAL collisions —
  counter now restored from max persisted version.
- `WALSnapshotVersionStore.compact()` propagates non-ENOENT unlink errors
  instead of silently swallowing them.
- `MetricsRegistry.Histogram` uses a bounded ring buffer (default 1000
  observations) — was unbounded.
- `DistributedSession.start/stop` lifecycle: `ownsRouter` config makes
  router shutdown opt-in for shared-router scenarios.
- `BackpressureController.drain()` now retries until queues are empty
  (previously a single flushAll, missed re-queued items on errors).
- `ConnectionRegistry.unregister()` logs via `defaultLogger.warn` instead
  of silently swallowing registry errors.

### Deprecated

- Pipeline event names using dot separators (`pipeline.run.started`, etc.)
  are deprecated in favor of colon-separated forms (`pipeline:run:started`,
  etc.). 22 names affected (all events in `PipelineEventMap`). Dual-emit
  active: the executor publishes both the canonical colon form and the legacy
  dot form on every event. Old dot-form names will be removed in a future
  major release. See `docs/EVENT-NAME-AUDIT.md` and
  `test/unit/applications/pipeline/EventRenameDeprecation.test.ts`.

### Test coverage

111 unit suites / 1921 tests; 39 integration suites / 274 tests; 6 e2e
persistence suites / ~40 tests; 12 e2e cluster + transport suites.
(+16 tests from EventRenameDeprecation suite.)

### Deferred (work explicitly out of scope this cycle)

- Method renames, constructor parameter standardization, event-name
  normalization (member-* / bare started/stopped/error).
  Catalog and rename targets in `docs/EVENT-NAME-AUDIT.md`. Pipeline
  events already renamed; member-* events are a separate task.
- CoreError migration extended to legacy modules (only new primitives
  swept; pre-session code untouched).
- Full partition-tolerance for `QuorumDistributedLock` (explicit non-goal —
  would require Raft/Paxos).
- TLS for `HttpForwardingTransport` — caller's responsibility.
- ~~Pull-based `/metrics` route on `ForwardingServer`.~~ Done: `metricsRegistry`
  config field added to `ForwardingServer`.
- ~~`FailureDetector` heartbeat over PubSub (currently caller-wired).~~ Done:
  `PubSubHeartbeatSource` ships.
- ~~State-snapshot bootstrap for newly-joining nodes.~~ Done:
  `EntityRegistryBootstrapper` ships.
