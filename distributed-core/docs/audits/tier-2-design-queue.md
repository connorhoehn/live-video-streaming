# Tier-2 Design Queue

> ## Status (2026-05-01)
>
> **Mostly closed.** Items #1-#4 in §"Items" all shipped:
> - #1 `cluster.scope('domain')` helper — `src/cluster/ClusterScope.ts`
>   (expanded at v0.6.7 / `afa8096`).
> - #2 `DistributedLock` runtime canary — `hasSyncAdapter()` wired in
>   `EntityRegistry` types and the three impls (`InMemory`, `Crdt`,
>   `WriteAheadLog`); canary timer in `DistributedLock.start()`.
> - #3 `node.applications.register(module)` — `ApplicationRegistry.register`
>   shipped + `NodeHandle.registerModule` follow-on.
> - #4 Consumer-facing types pass — `src/applications/pipeline/public-types.ts`
>   (`PipelineRunSnapshot`, `PublicBusEvent`, `PendingApprovalRow`).
>
> v0.7.0 queue items #5-#10 are also shipped per CHANGELOG (Raft
> metrics, structured Raft events, mTLS, PeerMessaging at-least-once,
> error re-exports, GRPCAdapter removal).
>
> **Live items:** none — entire queue worked through.
> **Reader:** this doc remains as a design-queue reference for the
> "how to add to this queue" pattern in §"How to add to this queue."

Status: **refined** — each item now has a concrete implementation plan
based on codebase research (2026-04-28). Ready to build when slot opens.

Date opened: 2026-04-26
Last refined: 2026-04-28
Trigger: live-video + social-api Phase-4 consumer reports, both active.

---

## Completed items

### Phase 10 hardening — done in v0.6.4

| Item | Delivered | Notes |
|------|-----------|-------|
| Network partition tests | v0.6.4 | `partition-basic` (7 tests) + `partition-correctness` (5 tests); `InMemoryAdapter` extended with `addPartition`/`removePartition`/`clearPartitions`/`addDelay`/`clearDelays`; `RaftClusterHarness` extended with `partition()`/`healPartitions()` |
| Linearizability checker | v0.6.4 | `test/util/linearizability.ts` — `HistoryRecorder` + WGL-style `checkLinearizability()`; 7 unit tests + 4 integration tests |
| Chaos tests | v0.6.4 | `ChaosOrchestrator` harness; `chaos-kill-restart` (5 tests), `chaos-partition-heal` (6 tests), `chaos-snapshot-recovery` (5 tests) |
| Raft benchmarks | v0.6.4 | `benchmarks/raft/` — throughput, election latency, reads, snapshots; p50/p90/p99 reporting |

---

## Items

### 1. `cluster.scope('domain')` helper

**Resolves:** API-FRICTION #1 (registry proliferation, [2c]) +
API-FRICTION #6 (raw primitives leak into call sites, [1c-but-converges]).

**Research finding (2026-04-28):** Prefix-based scoping works for all
components. Every subsystem (DistributedLock, ClusterLeaderElection,
ResourceRouter, EntityRegistrySyncAdapter) operates on string IDs with
no format assumptions. A thin facade that prefixes all IDs with
`${domain}:` before delegating to shared instances is sufficient.

**Implementation plan:**

Create `src/cluster/ClusterScope.ts`:

```typescript
export class ClusterScope {
  constructor(
    private readonly domain: string,
    private readonly cluster: Cluster,
  ) {}

  /** Prefix-scoped resource claim. */
  async claim(resourceId: string): Promise<ResourceHandle> {
    return this.cluster.router.claim(this.prefixed(resourceId));
  }

  async release(resourceId: string): Promise<void> {
    return this.cluster.router.release(this.prefixed(resourceId));
  }

  route(resourceId: string): RouteTarget {
    return this.cluster.router.route(this.prefixed(resourceId));
  }

  /** Prefix-scoped lock. */
  lock(): DistributedLock {
    // Returns the shared lock instance — callers still pass lockIds,
    // but ClusterScope wraps acquire/release to prefix them.
    return this._scopedLock;
  }

  /** Prefix-scoped election (cached per groupId). */
  election(groupId: string): ClusterLeaderElection {
    const scoped = `${this.domain}:${groupId}`;
    return this.cluster.election(scoped);
  }

  private prefixed(id: string): string {
    return `${this.domain}:${id}`;
  }
}
```

On `Cluster`:
```typescript
private readonly _scopes = new Map<string, ClusterScope>();

scope(domain: string): ClusterScope {
  let s = this._scopes.get(domain);
  if (!s) {
    s = new ClusterScope(domain, this);
    this._scopes.set(domain, s);
  }
  return s;
}
```

**Key decisions:**
- `scope()` returns a **cached, sealed view** — no `.router` / `.registry` fields
- Lifecycle owned by parent `Cluster` — no new registry/sync adapter allocated
- Multiple `scope()` calls with same domain return same instance
- Lock wrapping needs a `ScopedLock` proxy that prefixes lockIds in `tryAcquire`/`acquire`/`release`
- EntityRegistrySyncAdapter: shared single topic, scopes distinguished by prefixed entityIds

**Files to create/modify:**
- `src/cluster/ClusterScope.ts` (new, ~80 lines)
- `src/cluster/ScopedLock.ts` (new, ~40 lines — proxy that prefixes lockIds)
- `src/cluster/Cluster.ts` — add `scope()` method + cache
- `src/index.ts` — export `ClusterScope`
- `test/unit/cluster/cluster-scope.unit.test.ts` (new, ~12 tests)

**Effort:** 2 days.

---

### 2. Runtime canary: `DistributedLock` warns on missing sync adapter

**Resolves:** API-FRICTION #2 (cross-node lock visibility, [2c]).

**Research finding (2026-04-28):** `DistributedLock` takes an
`EntityRegistry` but has no way to detect whether an
`EntityRegistrySyncAdapter` is wired. The registry itself doesn't track
whether a sync adapter exists.

**Implementation plan:**

Add an optional `hasSyncAdapter(): boolean` method to `EntityRegistry` interface:

```typescript
// In EntityRegistry interface (src/cluster/entity/types.ts)
/** Returns true if a sync adapter has applied at least one remote update. */
hasSyncAdapter?(): boolean;
```

Implement in `InMemoryEntityRegistry` / `CrdtEntityRegistry` / `WriteAheadLogEntityRegistry`:
- Track a `_receivedRemoteUpdate` flag, set to `true` on first `applyRemoteUpdate()` call
- `hasSyncAdapter()` returns `this._receivedRemoteUpdate`

In `DistributedLock.start()`, schedule a one-shot timer:

```typescript
async start(): Promise<void> {
  this._started = true;
  // Canary: warn after 5s if no remote updates have been received,
  // indicating the registry has no sync adapter wired.
  if (typeof this.registry.hasSyncAdapter === 'function') {
    setTimeout(() => {
      if (this._started && !this.registry.hasSyncAdapter!()) {
        defaultLogger.warn(
          '[DistributedLock] No EntityRegistrySyncAdapter detected after 5s. ' +
          'Cross-node lock visibility requires a sync adapter — without one, ' +
          'every node will independently win its own elections.',
        );
      }
    }, 5000);
  }
}
```

**Key decisions:**
- Warn-only, never throw
- Fires once per `start()` lifecycle, not per process
- 5s delay: long enough for intentional wiring-after-construction
- Optional method on interface: backward-compatible with custom registries
- Always on (no NODE_ENV check) — the noise is the signal

**Files to modify:**
- `src/cluster/entity/types.ts` — add optional `hasSyncAdapter?()` to `EntityRegistry`
- `src/cluster/entity/InMemoryEntityRegistry.ts` — implement flag + method
- `src/cluster/entity/CrdtEntityRegistry.ts` — same
- `src/cluster/entity/WriteAheadLogEntityRegistry.ts` — same
- `src/cluster/locks/DistributedLock.ts` — add canary timer in `start()`
- `test/unit/cluster/locks/distributed-lock-canary.unit.test.ts` (new, ~5 tests)

**Effort:** 1 day.

---

### 3. `node.applications.register(module)` auto-context helper

**Resolves:** API-FRICTION #6-wiring (6-field `ApplicationModuleContext`
hand-construction, both consumers said "we'd consume it the moment it lands").

**Research finding (2026-04-28):** `NodeHandle` cannot derive all 6
`ApplicationModuleContext` fields in its current form. Missing accessors:
- `ResourceRegistry` — no getter on NodeHandle or ClusterManager
- `ResourceTopologyManager` — no getter
- `ApplicationRegistry` — external entity, not a Node property
- `logger` — only available via `defaultLogger`

`ApplicationRegistry.createModuleContext()` (private) already knows how
to build the context from its internal state.

**Implementation plan:**

Option A (minimal — expose `register` on `ApplicationRegistry`):

```typescript
// ApplicationRegistry already has all fields. Make createModuleContext public
// and add a convenience register():
async register(module: ApplicationModule, moduleConfig?: ApplicationModuleConfig): Promise<void> {
  const context = this.createModuleContext(moduleConfig ?? module.getConfig());
  await module.initialize(context);
  this.modules.set(module.getName(), module);
  await module.start();
}
```

Option B (ergonomic — expose on `NodeHandle`):

Add getters to `NodeHandle`:
```typescript
getResourceRegistry(): ResourceRegistry { return this.node.resourceRegistry; }
getTopologyManager(): ResourceTopologyManager { return this.node.topologyManager; }
getApplicationRegistry(): ApplicationRegistry { return this.node.applicationRegistry; }
```

Then add:
```typescript
async registerModule(module: ApplicationModule, config?: Record<string, any>): Promise<void> {
  const registry = this.getApplicationRegistry();
  await registry.register(module, config);
}
```

**Recommendation:** Option A first (1 day), Option B as follow-up (0.5 day).
Option A is backward-additive. Direct `module.initialize(ctx)` keeps working.

**Key decisions:**
- `register()` calls `initialize()` + `start()` — full lifecycle
- Module config merged with global config (existing behavior)
- Logger defaults to `defaultLogger` (existing behavior)

**Files to modify:**
- `src/applications/ApplicationRegistry.ts` — make `createModuleContext` public, add `register()`
- `src/frontdoor/NodeHandle.ts` — add `getResourceRegistry()`, `getTopologyManager()`, `getApplicationRegistry()`, `registerModule()` (Option B)
- `src/common/Node.ts` — expose `resourceRegistry`, `topologyManager`, `applicationRegistry` if not already
- `test/unit/applications/application-registry-register.unit.test.ts` (new, ~6 tests)

**Effort:** 1.5 days (Option A + B combined).

---

### 4. Consumer-facing types pass

**Resolves:** API-FRICTION #8 (PendingApprovalRow.approvers leaks frontend
type) + API-FRICTION #9 (BusEvent<T> / PipelineRun don't structurally
subtype consumer shapes). Both [1c] (social-api Phase-4), but they share
the same root cause.

**Research finding (2026-04-28):** Three types leak internal details:

1. **`PipelineRun`** — `ownerNodeId` (ResourceRouter detail) and
   `currentStepIds` (runtime frontier) are visible. Consumer needs:
   `id`, `pipelineId`, `status`, `triggeredBy`, `startedAt`,
   `completedAt`, `durationMs`, `steps`, `context`, `error`.

2. **`BusEvent<T>`** — `sourceNodeId` (publisher identity) and `version`
   (monotonic counter) are routing internals. Consumer needs: `type`,
   `payload`, `timestamp`.

3. **`Approver`** type already exists with correct shape (`{ type: 'user' | 'role'; value: string }`). No `PendingApprovalRow` type exists — needs creation.

**Implementation plan:**

Create `src/applications/pipeline/public-types.ts`:

```typescript
/** Consumer-facing pipeline run — omits distribution-internal fields. */
export type PipelineRunSnapshot = Omit<PipelineRun, 'ownerNodeId' | 'currentStepIds'>;

/** Consumer-facing event shape — omits routing-internal fields. */
export interface PublicBusEvent<T = unknown> {
  type: string;
  payload: T;
  timestamp: number;
}

/** Pending approval row for UI/API consumers. */
export interface PendingApprovalRow {
  runId: string;
  stepId: string;
  approvers: Approver[];
  requiredCount: number;
  recordedApprovals: ApprovalRecord[];
  requestedAt: string;
  timeoutAt?: string;
}
```

**Key decisions:**
- Backward-additive — existing types unchanged, new types alongside
- `PipelineRunSnapshot` is an `Omit<>` so it stays in sync with `PipelineRun`
- `PublicBusEvent` is a new interface (not Omit) for cleaner consumer DX
- Ships as a single labeled pass, not piecemeal
- Export from `src/index.ts` and `distributed-core/applications/pipeline` subpath

**Files to create/modify:**
- `src/applications/pipeline/public-types.ts` (new, ~30 lines)
- `src/applications/pipeline/index.ts` — re-export public types
- `src/messaging/EventBus.ts` — export `PublicBusEvent` alongside `BusEvent`
- `src/index.ts` — export new types

**Effort:** 1 day.

---

## Sequencing (updated 2026-04-28)

Revised order based on research findings:

1. **#3 `node.applications.register()`** — 1.5 days. Smallest, both consumers asked. Unblocks immediate wiring noise reduction.
2. **#2 Runtime canary** — 1 day. Small, standalone. No dependency on #1.
3. **#4 Consumer-facing types pass** — 1 day. Independent. Adds public-facing types alongside internals.
4. **#1 `cluster.scope()` design** — 2 days. Biggest. Research confirmed prefix-based approach works. Build after #2 lands (the canary design informs whether scoped locks need special handling).

**Total: ~5.5 days.** All items are independent and can be parallelized.

---

---

## v0.7.0 queue items

### 5. MetricsRegistry wiring for Raft

**Priority:** P0 (required before production)

**Scope:** Wire `MetricsRegistry` counters and gauges into `RaftNode`,
`ReplicationManager`, `ElectionManager`, `RaftSnapshotManager`, and `RaftLog`.
`MetricsRegistry` infrastructure already exists at `src/metrics/`.

**Key metrics:** `raft.proposals.submitted/committed/rejected`,
`raft.elections.started/won`, `raft.heartbeats.sent`,
`raft.replication.lag_entries` (per follower), `raft.snapshots.created/installed`,
`raft.log.compaction_bytes`.

**Implementation:** Add optional `metricsRegistry?: MetricsRegistry` to
`RaftConfig`. Pass through constructor chain to all sub-components. Default
to a no-op registry if absent (zero overhead for non-observability users).

**Files:** `src/cluster/raft/types.ts`, `src/cluster/raft/node/RaftNode.ts`,
`src/cluster/raft/node/ReplicationManager.ts`,
`src/cluster/raft/node/ElectionManager.ts`,
`src/cluster/raft/snapshot/RaftSnapshotManager.ts`,
`src/cluster/raft/log/RaftLog.ts`.

**Effort:** 2 days.

---

### 6. Structured event emission from RaftNode

**Priority:** P0 (required before production)

**Scope:** `RaftNode` currently emits nothing to external consumers. Add
typed lifecycle events via the existing EventEmitter3 base:
`raft:leader-elected`, `raft:leader-stepped-down`, `raft:proposal-committed`,
`raft:snapshot-created`, `raft:term-changed`, `raft:membership-changed`.

**Implementation:** Add event name constants to a new
`src/cluster/raft/event-types.ts`. Emit from `becomeLeader()`,
`becomeFollower()`, `applyCommitted()`, `takeSnapshot()`,
`handleMembershipChange()`. Expose via `RaftEntityRegistry` so `Cluster`
consumers can subscribe without importing internals.

**Files:** `src/cluster/raft/event-types.ts` (new),
`src/cluster/raft/node/RaftNode.ts`,
`src/cluster/raft/RaftEntityRegistry.ts`, `src/index.ts`.

**Effort:** 1.5 days.

---

### 7. mTLS for Raft RPC transport

**Priority:** P0 (for internet-facing deployments)

**Scope:** Raft RPC rides on `PeerMessaging` with no transport-layer auth.
Add optional `tlsConfig: { keyManager: IKeyManager }` to `RaftConfig`.
When set, `RaftRpcRouter` signs outbound payloads and verifies inbound
payloads using `KeyManager.sign()` / `KeyManager.verify()`. The
`RotatingKeyManager` infrastructure is already in `src/identity/`.

**Files:** `src/cluster/raft/types.ts`, `src/cluster/raft/rpc/RaftRpcRouter.ts`,
`src/identity/KeyManager.ts` (read-only reference).

**Effort:** 2 days.

---

### 8. At-least-once delivery + backpressure for PeerMessaging (v0.4.3 deferral)

**Priority:** P1

**Scope:** Three items deferred from `docs/specs/v0.4-peer-addressed-delivery.md` §5:
1. Retry budget with dedup by message `id` field (at-least-once delivery)
2. `getOutboundQueueSize(): number` on `IClusterCommunication`
   (native backpressure signal)
3. `MetricsRegistry` wiring for `PeerMessaging`
   (`peer.messages.sent/delivered/dropped`, `peer.rtt_ms`)

**Files:** `src/messaging/peer/PeerMessaging.ts`,
`src/messaging/InMemoryAdapter.ts`, `src/cluster/communication/types.ts`.

**Effort:** 2 days.

---

### 9. `WireFormatVersionError` + peer error re-exports

**Priority:** P1 (low effort, high consumer value)

**Scope:** The following are built and used internally but not exported from
`src/index.ts`: `WireFormatVersionError`, `PeerNotFoundError`,
`PeerTimeoutError`, `PeerConnectionRefusedError`, `PeerAuthError`,
`PeerMessageTooLargeError`, `PeerProtocolError`, `PeerUnknownError`.

**Implementation:** Add 8 export lines to `src/index.ts`. Verify with
`npx tsc --noEmit`.

**Files:** `src/index.ts` only.

**Effort:** 0.5 days.

---

### 10. GRPCAdapter removal

**Priority:** P2

**Scope:** `GRPCAdapter` was deprecated in v0.4.0 (removal target: v0.5.0,
never executed). Delete the file, remove from `src/index.ts`, add breaking
change note to CHANGELOG.

**Files:** `src/messaging/GRPCAdapter.ts` (delete), `src/index.ts`,
`CHANGELOG.md`.

**Effort:** 0.5 days.

---

## Sequencing for v0.7.0

| Order | Item | Priority | Effort |
|-------|------|----------|--------|
| 1 | Fix Phase 10 test failures | P0 | 1–2 days |
| 2 | #5 MetricsRegistry for Raft | P0 | 2 days |
| 3 | #6 Structured Raft events | P0 | 1.5 days |
| 4 | #9 Error re-exports | P1 | 0.5 days |
| 5 | #7 mTLS for Raft RPC | P0 | 2 days |
| 6 | #8 PeerMessaging delivery enhancements | P1 | 2 days |
| 7 | #10 GRPCAdapter removal | P2 | 0.5 days |

**Total: ~10–11 days.** Items 2–4 can run in parallel once test failures are fixed.

---

## How to add to this queue

When an API-FRICTION entry hits second-consumer signal AND the fix is
"design pass, not patch," append it here with the four sections above:
sketch, constraints, validation surface, open questions. Keep it short —
this is a queue, not a design doc. The design doc gets written when the
slot opens.
