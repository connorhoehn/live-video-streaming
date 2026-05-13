# API Friction Observations

Real-use feedback from two consumers:
- `examples/live-video/` (composes 11 primitives — multi-node concurrency surface)
- `social-api` Phase-4 pipeline wire-up (single-node embedded — bridge-shaped surface)

Captured here so the signal isn't lost.

These are not bugs. The library works. They are ergonomic observations
that would inform a future API polish pass.

**Status legend:** `[1c]` one consumer = idiosyncratic, hold; `[2c]` two consumers
= real abstraction, design now; `[shipped]` fix landed, entry kept for history.

## How to read this

Each entry has: **Observation**, **Workaround used**, **Root cause**,
**Suggested fix** (with API sketch), and **Priority** (High / Medium / Low).

Priorities are calibrated to consumer shipping pain, not problem
interestingness. None of these block usage.

---

## 1. Registry proliferation when composing primitives [High] [2c]

**Second-consumer signal (social-api Phase 3 plan, 2026-04-26).** Phase 3 needs
4 distinct election groups (metrics aggregator, thumbnail GC, recording
re-indexer, cleanup scheduler) — naive composition is 4× registries + 4× sync
adapters per pod. They've already drafted a `cluster.scope('domain')` request
in their migration plan. See Tier-2 design queue.



**Observation.** Composing `ConnectionRegistry` + `DistributedLock` +
`ClusterLeaderElection` on one node required four separate `EntityRegistry`
instances. Each primitive calls `registry.stop()` in its own teardown; sharing
one causes the first teardown to destroy the registry that all others are
still using.

**Workaround used.** One `createMemory(nodeId)` per primitive. Works, but
multiplies setup boilerplate and makes integration tests harder to read.

**Root cause.** `EntityRegistry.stop()` terminates the store unconditionally.
There is no shared-ownership primitive.

**Suggested fix.** Reference-counted leases:

```typescript
const shared = createMemory(nodeId);
const r1 = shared.lease();  // increments refcount
const r2 = shared.lease();
await r1.release();          // decrements; stop fires only when refcount hits 0
```

Alternatively, `registry.child()` — a scoped view whose `stop()` is a no-op
on the parent. Either collapses four allocations to one.

**Priority: High.** Four registries per node is the normal shape when composing
primitives, not an edge case. Scales poorly as the count grows.

---

## 2. Cross-node lock visibility requires hidden coupling [High] [2c]

**Second-consumer signal (social-api, 2026-04-26).** They documented this
hazard upfront in their own risk chapter before touching the library — i.e.
the failure mode (every node returns `true` on `tryAcquire`, no observable
error, downstream chaos) is so silent that even a careful integrator predicted
it from reading source. Suggested **runtime canary**: `DistributedLock`
warns at construction-time if no `EntityRegistrySyncAdapter` is wired against
its registry within N ms. Type-level prevention is hard; a runtime warn would
catch the dev-loop omission.



**Observation.** `DistributedLock` uses `proposeEntity` on its registry. For
cluster-visible locking the registry must have an `EntityRegistrySyncAdapter`
wired to a PubSub topic. Without it every node independently wins its own
election on its own private registry. The symptom (all three nodes elect
themselves leader) does not point toward the missing adapter; the connection
between "cross-node visibility" and "sync adapter required" is invisible in the
type signatures.

**Workaround used.** Wire a second `EntityRegistrySyncAdapter` on a dedicated
topic to the lock's registry. Works once you know to do it; discovery requires
observing impossible behavior then reading source.

**Root cause.** `DistributedLock` accepts a plain `EntityRegistry` regardless
of whether cross-node sync is wired. See `docs/CLUSTER-READINESS-PLAN.md` —
the adapter was kept generic and external by design; the cost is invisible
wiring requirements.

**Suggested fix.** Make the requirement structural — either a marker interface
or a factory:

```typescript
// Option A: marker interface narrows the constructor
interface ClusterScopedRegistry extends EntityRegistry { readonly syncTopic: string; }
class DistributedLock { constructor(registry: ClusterScopedRegistry, ...); }

// Option B: factory wires both at once
const { registry, syncAdapter } = createClusteredRegistry({ pubsub, nodeId, topic });
```

**Priority: High.** Silent correctness failure (every node wins) is the worst
discovery path. Workaround is a one-liner once known.

---

## 3. ClusterLeaderElection assumes exclusive router ownership [shipped]

**Resolution (2026-04-26).** Live-video flagged that their phase-3 4-election
design would tear down the shared router on the first election's `stop()`.
Code inspection confirmed: `ResourceRouter.start()` is idempotent, but
`ClusterLeaderElection.stop()` unconditionally called `router.stop()` —
breaking siblings only at clean-shutdown (not in dev-loop happy paths). Worse
than a hard blocker: a clean-shutdown-only bug that surfaces months later in
prod as "election state leaks across deploys."

**Fix:** `ClusterLeaderElectionConfig.ownsRouter?: boolean` (default `true`,
backward-compat); `Cluster.election()` forces `ownsRouter: false` so
facade-managed elections share the router safely. Per-election release of
`election:${groupId}` still runs in both modes. Mirrors `DistributedSession`.
Tests in `ClusterLeaderElection.test.ts → ownsRouter flag`.

Original observation kept below for context.

---

### Original observation

**Observation.** `ClusterLeaderElection.start()` calls `router.start()`
internally, treating the passed `ResourceRouter` as exclusively owned. The
constructor accepts any `ResourceRouter` with no indication of ownership
transfer. Passing the main application router causes double-start and
double-stop.

**Workaround used.** A dedicated `electionRegistry` + `electionRouter` used
only by `ClusterLeaderElection`. Avoids the conflict but leaves the node
maintaining two separate routers.

**Root cause.** `ClusterLeaderElection` calls lifecycle methods on the router
it receives but does not communicate this. `DistributedSession` already has an
`ownsRouter` config field; `ClusterLeaderElection` does not follow the same
pattern.

**Suggested fix.** Mirror the convention from `DistributedSession`:

```typescript
config: ClusterLeaderElectionConfig & { ownsRouter?: boolean }
// default true for backward compat; false = caller manages lifecycle
```

**Priority: Medium.** Dedicated router is low-cost. Footgun is loud
(double-start fails immediately) rather than silent.

---

## 4. No initial-state hint on session.join [Low] [1c]

**No second-consumer signal.** Social-api doesn't use `DistributedSession`
(recording metadata stays in Redis lists; ownership lives in the router).
Holds at idiosyncratic until a third consumer surfaces.



**Observation.** `DistributedSession.join(sessionId)` calls
`adapter.createState()` with no arguments. Setting `roomId` in `RoomState`
required an immediate `session.hydrate(roomId, {...})` after `join()` — a
two-step join where the ID was known at join time.

**Workaround used.** `join` then `hydrate`. No observable problem because
all downstream wiring happens after `join` returns.

**Root cause.** `SharedStateAdapter.createState()` takes no arguments, so
there is no channel for session identity to flow into initial state.

**Suggested fix.**

```typescript
// Adapter form (keeps state construction in one place):
interface SharedStateAdapter<S, U> { createState(sessionId?: string): S; }

// Or call-site form (no adapter change needed):
session.join(sessionId, initialStateHint?: Partial<S>);
```

**Priority: Low.** Only matters if `createState` has side effects requiring
the id (e.g., a store load). It did not in this case.

---

## 5. Auto-reclaim does not re-acquire associated locks [shipped]

**Resolution (2026-04-26).** Both consumers would have written the same
listener and forgotten the same step the doc warned about — second-consumer
confirmation made it abstraction-worthy.

**Fix:** `AutoReclaimPolicyConfig.onReclaim?: (resourceId, handle) => Promise<void>`.
Hook is awaited between `router.claim()` and `reclaim:succeeded`, so listeners
only see "succeeded" after locks/external state are re-held. Three contract
clauses (per live-video's review):

1. **Ordering.** Hook runs after registry claim, before `reclaim:succeeded`.
2. **Throw semantics.** Hook throw → roll back (release the just-claimed
   resource) → consume one attempt → retry within `maxClaimAttempts` budget,
   else emit `reclaim:failed` with the wrapped error. Prevents the
   silent-zombie state (owned-locally, no listener notified).
3. **Async.** Returns `Promise<void>`, awaited.

Tests in `AutoReclaimPolicy.test.ts → onReclaim hook` cover all three.

Original observation kept below for context.

---

### Original observation

**Observation.** After `node-B` failure, `AutoReclaimPolicy` re-establishes
routing and session state for reclaimed rooms but does not re-acquire any
`DistributedLock` associated with those rooms on the failed node. The
transcoder lock must be explicitly re-acquired by the caller. The
`reclaim:succeeded` event provides the `resourceId` needed to do this, but
the pattern is non-obvious.

**Workaround used.**

```typescript
autoReclaim.on('reclaim:succeeded', async (handle) => {
  await transcoderLock.acquire(handle.resourceId);
});
```

**Root cause.** Architecturally correct — room ownership and transcoder
exclusion are orthogonal concerns; `AutoReclaimPolicy` has no knowledge of
which locks a caller associated with a resource. The gap is documentation, not
design.

**Suggested fix.** Either document the `reclaim:succeeded` + lock re-acquisition
pattern in `AutoReclaimPolicy` JSDoc (zero code change), or add an optional hook:

```typescript
new AutoReclaimPolicy(router, {
  onReclaim: async (resourceId) => { await transcoderLock.acquire(resourceId); },
});
```

**Priority: Medium.** Workaround is clean. Risk: callers who add a lock later
may omit the reclaim handler — a silent failure until the next node failure.

---

## 6. Raw primitives leak into application call sites [Medium] [1c]

**Observation (social-api, 2026-04-26).** `cluster.router.claim(arn)` exposes
the router method directly to every application call site. To avoid spreading
distributed-core types across the codebase, social-api wrote
`src/cluster/coordination.js` — a ~150-line facade of pass-throughs
(`claimChannel`, `routeChannel`, etc.).

**Workaround used.** The hand-written facade ships with their migration.

**Root cause.** The `Cluster` facade exposes raw primitives (`cluster.router`,
`cluster.lock`, `cluster.election`) without any per-domain scoping helper.
Consumers compose around them.

**Suggested fix.** `cluster.scope('domain')` returning a sealed object with
`{ claim, release, route, lock, election }` already namespaced to the domain.
**Sealed** is load-bearing: consumers must not be able to reach
`scope('channels').router.transfer()` and bypass the namespace, or the
encapsulation evaporates. Otherwise consumers keep their facades for the
encapsulation alone.

**Priority: Medium.** Converges with #1; both fixes are the same design.
See Tier-2 design queue.

---

## 7. Defensive imports against missing peer deps during rolling deploys [Low] [1c]

**Observation (social-api, 2026-04-26).** A stale Docker image once shipped
without `prom-client`; runtime startup crashed. Their fix wraps `require()`
in try/catch + no-op stubs (TD-1). When they install distributed-core they'll
do the same — startup must not crash if the dep is briefly absent during a
rolling deploy.

**Workaround used.** Try/catch around the require; stub object on miss.

**Root cause.** The library is a hard `require`. There's no documented
recipe for "consume distributed-core, but degrade gracefully if it's missing
during a deploy boundary."

**Suggested fix.** Either `Cluster.createIfAvailable()` returning `null` when
the package isn't loadable, OR a documented dynamic-import recipe in the
README. Probably the recipe — adding a code surface for a deploy-only
concern feels heavy.

**Priority: Low.** One-consumer concern; recipe-shaped fix is documentation.

---

## 8. PendingApprovalRow.approvers leaks a frontend type [Low] [1c]

**Observation (social-api Phase-4, 2026-04-26).** Our
`PipelineModule.getPendingApprovals()` returns rows whose `approvers` field
is typed `ApprovalNodeData['approvers']` — and `ApprovalNodeData` is a
frontend-only concept that has no business in a service-side data API.
Social-api had to flatten via `as unknown as PendingApprovalRow[]` and define
their own shape.

**Workaround used.** Mirror the runtime fields in a local interface; cast
through `unknown`.

**Root cause.** Our type imports a downstream-shaped type instead of defining
the canonical shape internally.

**Suggested fix.** Define `Approver` as a service-shape type in
distributed-core (`{ userId: string; teamId?: string; role?: string }`), or
relax `approvers` to a documented schema-only shape. Backward-additive: a
new exported `Approver` interface plus widening of the existing field type.

**Priority: Low.** Castable today, surface fix when consumer-facing types
get a pass (Tier-2).

---

## 9. Pipeline types don't structurally subtype consumer-facing shapes [Low] [1c]

**Observation (social-api Phase-4, 2026-04-26).** Two casts needed in their
bridge wiring:
- `BusEvent<T>` (ours, generic-typed payload) ↔ their local `BusEvent`
  (index-signature shape) — `as unknown as BusEvent[]` in `getHistory()`.
- `module.getRun()` returns `PipelineRun` whose runtime fields match their
  `PipelineRunSnapshot`, but the types don't structurally subtype. Required
  a `toRunSnapshot(unknown): PipelineRunSnapshot | null` runtime check that
  doubles as typecheck-bridge.

**Workaround used.** Two `as unknown as` casts. Both documented, neither
painful.

**Root cause.** Our pipeline types are *internal representation* shapes, not
*consumer-facing* shapes. They expose generic parameters, optional fields,
and union types that downstream consumers want flattened.

**Suggested fix.** Consumer-facing types pass: define a stable
`PipelineRunSnapshot` and `BusEvent` shape in the public API surface,
distinct from the richer internal `PipelineRun` / `BusEvent<T>`.
Backward-additive (new exported types alongside existing ones).

**Priority: Low.** Two casts is two more than zero, but mechanical and
documented. Bundle into Tier-2 consumer-facing types pass.

---

## What we're NOT doing about these

- Not breaking existing APIs now. `social-api` and the gateway bridge are
  wiring Phase 4 against the current shape. Polish waits for more consumer
  signal.
- Not designing a generic "primitive composition kit" yet. Wait for at least
  one more consumer (`social-api` Phase 4). Two consumers hitting the same
  friction = real abstraction; one consumer = idiosyncratic.

## How to add to this list

When you build on distributed-core and hit friction:
1. Workaround it locally so you can ship.
2. Open a PR adding an entry here with the five fields above.
3. Do not fix the API in the same PR — that is a separate decision.

Two consumers reporting the same friction = signal worth designing around.
One consumer = idiosyncratic.
