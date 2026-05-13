# Roadmap

> **K8s deployment guide:** [`docs/patterns/k8s-deployment.md`](patterns/k8s-deployment.md) — StatefulSet vs Deployment, announceAddress wiring, probe semantics, rolling-update strategy, graceful shutdown.

**Status:** All 21 gap items closed in v0.3.0 (DC-1.1 → DC-6.3 + DC-2.4); latest annotation refresh 2026-05-01.
**Original draft date:** 2026-04-27
**Source spec:** `/Users/dev/Projects/websocket-gateway/.planning/DISTRIBUTED-CORE-INTEGRATION-SPEC.md`

## Status summary (2026-05-01)

| Status | Count | Items |
|---|---|---|
| ✅ Shipped | 21 | DC-1.1, DC-1.2, DC-1.3, DC-2.1, DC-2.2, DC-2.3, DC-2.4, DC-3.1, DC-3.2, DC-3.3, DC-3.4, DC-4.1, DC-4.2, DC-4.3, DC-4.4, DC-5.1, DC-5.2, DC-5.3, DC-6.1, DC-6.2, DC-6.3 |
| 🟡 Partial | 0 | — |
| ❌ Deferred | 0 | — |

All 21 numbered gaps closed in `v0.3.0` (collective release, see §4) plus path-C resolution in `v0.3.2` (§4a). The §2 per-item details below preserve the original draft state and engineer-day estimates as historical record; each entry now carries a `**Status (2026-05-01):**` line citing where the actual fix landed.

The forward-looking work for distributed-core is no longer "close gateway-integration gaps" — see `docs/audits/2026-05-01-improvement-audit.md` and the v0.14+ surface narrowing committed in `CHANGELOG.md` for the current stretch.

---

## Platform context (added 2026-05-13 after 6-project audit)

distributed-core sits in the platform at a clear architectural position:

> **distributed-core is a TypeScript primitives library + a Kubernetes operator.
> It never becomes a runtime service.**

This is not a temporary posture — it's the steady state. The 2026-05-13 audit
established a target topology of seven long-running services (edge-gateway,
realtime-fanout, platform-api, pipeline-worker, message-queue, event-catalog
server, sfu-cluster). distributed-core is consumed by all of them as a library;
its `Cluster`, `RaftEntityRegistry`, `BatchedQueue`, `ConsumerGroup`,
`DistributedLock`, `ResourceRouter`, `CRDT` primitives, `MetricsRegistry`,
etc. are imported into each consumer's process. The k8s operator is a
control-plane role (CRD reconciliation, scaling, quorum maintenance); it does
not participate in user traffic.

Becoming a runtime service would recreate Consul / etcd / ZooKeeper —
explicitly rejected.

### Forward-looking work for distributed-core in this topology

1. **Consumer pin reconciliation (cross-repo coordination).** Today
   `websocket-gateway` pins `github:connorhoehn/distributed-core#v0.14.2`
   (tag); `platform-api`, `event-catalog`, `message-queue` all float on
   `#main` (currently v0.17.1). When v0.16.0 removes the 13 deprecated symbols
   tracked in CHANGELOG, gateway-side builds silently break on lockfile
   regeneration. Resolution: each release cuts a tag, consumers pin to the
   tag, and `create_handoff(to_agent="<consumer>", ...)` per the constitution
   informs each consumer of breaking removals. **Concrete action:** when
   cutting the next minor (v0.18.0 or v0.15.0 if the controlplane removal
   wave gets there first), check all four consumer `package.json`s and
   include them in the release handoff.

2. **Pipeline event surface stability.** `PipelineExecutor` emits ~28
   distinct events (colon-form `pipeline:run:started` + dual-emit dot-form
   `pipeline.run.started` via `CANONICAL_TO_DEPRECATED` at
   `src/applications/pipeline/PipelineExecutor.ts:85-112`). The dot-form
   aliases will eventually be removed (deprecation already declared).
   **Consumer impact:** websocket-gateway's `pipeline-bridge.js` maintains
   a hardcoded `DEPRECATED_DUAL_EMIT_ALIASES` set to suppress one half.
   Coordination point: when event-catalog's Phase E3 ships (additive
   `aliases?` field on `EventDeclaration`), gateway can drop its hardcoded
   suppression and read aliases from event-catalog. distributed-core itself
   doesn't import event-catalog, but its event surface becomes declarable on
   its behalf by `platform-api`. No action required here; just track the
   downstream adoption.

3. **K8s spin-off (R1–R10 carve-out).** Still in flight per the constitution.
   3 tasks blocked on operator decisions (hub#1673, hub#1672, hub#1736).
   This is the only "removal" track that overrides the additive-only
   principle.

4. **Library-side primitives for consumer multi-node adoption.** When M3
   (gateway split) fires its trigger in `websocket-gateway`, the gateway
   adopts `EntityRegistry` + `ResourceRouter` to replace its bespoke
   `NodeManager` + `MessageRouter` Redis routing. The primitives already
   exist; no new library work is needed. **Track:** if gateway hits a
   primitive gap during M3, that becomes a real pull signal — file a task.

5. **Library-side primitives for M2 (durable backbone).** `message-queue`
   already imports `BatchedQueue`, `ConsumerGroup`, `DistributedLock` from
   distributed-core. When M2 lands (platform-api flips ingest source-of-truth
   to message-queue), no new distributed-core work is needed. The
   `DistributedLock` primitive will replace `platform-api`'s bespoke
   DDB-lease at `services/outbox-drainer.ts:65-92`. **Track:** if a primitive
   gap appears, file a task.

### Stance on event-catalog adoption

distributed-core will not import `@connorhoehn/event-catalog`. The reasons:

- distributed-core is a library; importing event-catalog would force every
  consumer to install it transitively even if they don't use the affected
  primitives.
- Event surface stability is the consumer's concern (gateway, platform-api,
  etc. choose whether to declare distributed-core's events in event-catalog
  on its behalf).

**However**, distributed-core MAY adopt JSON Schema as the canonical
declaration format for `BusEvent` / `PipelineWireEvent` / `Envelope<T>`
shapes — that's a *type* concern, not a *registry* concern. Track via
docs/patterns/envelope.md.

### Stance on becoming a service

Rejected. The k8s operator is the only "long-running process" distributed-core
ships, and its role is control-plane (CRD reconciliation, scaling decisions,
quorum maintenance). It does not handle user traffic, store business state,
or expose an RPC surface beyond CRD operations. Any proposal to add a
"distributed-core API server" should be rejected at the constitution level.

---

This roadmap is `distributed-core`'s response to the 20 gap items (DC-1.1 through DC-6.3) raised by the websocket-gateway integration spec. For each gap it states:

- **Verified state** — what the code actually does today (audited 2026-04-27).
- **Action** — `Doc-only` / `Enhancement` / `Bug fix` / `New feature` / `Decision required`.
- **Owner** — `distributed-core` unless noted.
- **Effort** — engineer-day ballpark.

Two of the spec's claims were corrected by the audit:

- **DC-2.3** (Prometheus exporter mountable on arbitrary path) — already supported. `src/monitoring/metrics/PrometheusExporter.ts:228` exposes a `path?: string` option. Doc-only fix.
- **DC-6.1** (third-party `ApplicationModule` example) — partially closed. `examples/chat/src/ChatApplicationModule.ts` is a non-pipeline `ApplicationModule`. Track 6 needs richer commentary, not a new example from scratch.

One of the spec's claims is *worse* than reported:

- **DC-3.3** (WAL rotation) — WAL doesn't merely lack a rotation policy; it **throws an error when the file exceeds 100 MB** (`src/persistence/wal/WALWriter.ts:47-49`). This is a latent production bug, not just a missing feature. Promoted to a P0 fix.

---

## Phasing

```
P0 — Bug fixes that block safe production use
  ├─ DC-3.3  WAL hard-cap throws at 100 MB → must rotate or compact   [3–5 days]
  └─ DC-1.3  Stable cluster identity across restarts                  [2–3 days]

P1 — Tier-1 unblocks (Tracks 2 & 3, parallel with P0)
  ├─ DC-2.1  Label conventions doc                                    [0.5 day]
  ├─ DC-2.2  Histogram bucket semantics doc                           [0.5 day]
  ├─ DC-2.3  Document existing path option on PrometheusExporter      [0.25 day]
  ├─ DC-3.1  WAL file-layout convention doc                           [0.25 day]
  ├─ DC-3.2  WAL replay-on-startup metric + log                       [1 day]
  └─ DC-3.4  fsync-failure semantics doc + escalation                 [1 day]

P2 — Track 1 (multi-node) unblocks
  ├─ DC-1.1  createCluster multi-node worked example                  [1 day]
  └─ DC-1.2  Graceful-leave semantics — verify, document              [1–2 days]

P3 — Track 4 — RebalanceManager (DECIDED: path a, full orchestrator)
  └─ DC-4.1  Build RebalanceManager (absorbs 4.2, 4.3, 4.4)           [~15 days / 3 weeks]
     ├─ DC-4.2  worked example (folded into RebalanceManager example)
     ├─ DC-4.3  ownership-gained / ownership-lost (folded as manager events)
     └─ DC-4.4  partition behaviour (folded as integration test + docs)

P4 — Track 5 (failure observability)
  ├─ DC-5.1  FailureDetector → MetricsRegistry wiring                 [1 day]
  ├─ DC-5.2  ChaosInjector cleanup-on-exit                            [1 day]
  └─ DC-5.3  ChaosInjector chaos budget (rate limit)                  [1–2 days]

P5 — Track 6 (deferred; only after Tracks 1, 2, 3 production)
  ├─ DC-6.1  Annotate ChatApplicationModule as the template           [0.5 day]
  ├─ DC-6.2  Module wire-format versioning story                      [TBD]
  └─ DC-6.3  Cross-module event routing doc                           [0.5 day]
```

**Total P0–P2 + P4:** ~17 engineer-days.
**P3 (DC-4.1, path a):** ~15 engineer-days / ~3 weeks.
**Grand total:** ~32 engineer-days (~6.5 weeks of focused work).

---

## §1. The DC-4.1 decision

The spec frames this as: "either ship a `RebalanceManager` that turns `ResourceTopologyManager` into an orchestrator, or document `ResourceTopologyManager` as observer-only and publish a rebalance recipe."

**Verified state.** `ResourceTopologyManager.analyzeAndOptimize()` (`src/cluster/topology/ResourceTopologyManager.ts:487-491`) emits `topology:optimization-recommendations` and stops there — it does **not** invoke any transfer or migration. The actual orchestration is split between two existing components:

- `RebalancePolicy` (`src/routing/RebalancePolicy.ts:503-527`) — performs `router.transfer()` calls on rebalance triggers.
- `AutoReclaimPolicy` (`src/routing/AutoReclaimPolicy.ts:123`) — performs `router.claim()` for orphans.

So path **(b)** — "document the existing primitives, ship a recipe" — is closer to the current architecture than the spec realised. The orchestrator already exists; it's just not unified or named.

**Decision (2026-04-27): path (a) — full `RebalanceManager`.**

Sanctioned by the maintainer over the recommended hybrid because it gives the consumer a smaller integration footprint and a single, named orchestration surface.

1. **Build `RebalanceManager`** as a real orchestrator that owns the rebalance loop end to end. It composes `ResourceTopologyManager` (utilization signal), `RebalancePolicy` (transfer plans), and `AutoReclaimPolicy` (orphan reclaim) under one lifecycle. Triggers on membership-change events, on a timer, and on explicit `manager.rebalanceNow()` calls. (~5–7 days)

2. **Promote `ResourceTopologyManager` from observer to first-class input.** Its `topology:optimization-recommendations` event becomes a real input the `RebalanceManager` consumes (today nothing consumes it). (~1 day)

3. **Ownership transition events** (covers DC-4.3) emitted from the manager: `ownership:gained` / `ownership:lost` with previous-owner context. (~2 days, folded with DC-4.3.)

4. **Partition-safety story** (covers DC-4.4) baked into the manager: documented behaviour under split-brain, integration test that exercises a two-half partition + heal. (~3 days, folded with DC-4.4.)

5. **Worked example** under `examples/room-ownership/`. (~3 days)

6. **Documentation & migration** — `docs/API.md`, `docs/ARCHITECTURE.md`, `INTEGRATION.md`. Calls out the prior split (`RebalancePolicy` + `AutoReclaimPolicy`) as legacy primitives; `RebalanceManager` is the supported entry point. (~1 day)

**Total for DC-4.1 path (a): ~15 engineer-days (~3 weeks).** This absorbs DC-4.2, DC-4.3, and DC-4.4 — they ship as part of the manager, not separately. Consumer-side integration drops to a single `new RebalanceManager(...)` plus event subscription.

---

## §2. Per-gap detail

### DC-1.1 — Multi-node createCluster worked example
- **State.** `examples/cluster-collab` and `examples/live-video` use multi-primitive composition but only `in-memory` transport. No worked example with `tcp` / `websocket` and a real seed-node list.
- **Action.** Doc + new example under `examples/cluster-multinode/`. Two-process docker-compose snippet. Spell out env-var conventions (`CLUSTER_SEEDS`, `CLUSTER_TRANSPORT`).
- **Effort.** 1 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `examples/cluster-multinode/` is in the tree.

### DC-1.2 — Graceful-leave semantics
- **State.** Need to audit. `ClusterManager` has `leaveCluster()`; not clear what failure-detection sees on the surviving nodes (immediate removal vs. suspicion timeout).
- **Action.** Write a 2-node test that `SIGTERM`s one node and asserts membership convergence latency on the survivor. Document the result. If "node leaves immediately" is the actual behaviour, document that. If it's "node enters suspicion for N seconds first," document that and expose the timeout as a config knob.
- **Effort.** 1–2 days.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — pinned by `test/integration/graceful-leave.test.ts`; see also §4a path-C fix at v0.3.2 for the LEAVING-window orphan-vacuum collapse.

### DC-1.3 — Stable cluster identity across restarts (P0)
- **State.** `ClusterManager` takes `localNodeId` as a constructor parameter (`src/cluster/ClusterManager.ts:56`). There is **no internal persistence** of node identity — the caller must persist and re-provide the same id. If they don't, the cluster sees a new node every restart.
- **Action.** Two parts:
  1. Document the contract: "the caller is responsible for stable node identity across restarts; persist `node.id` to your durable config and pass it back in on next boot."
  2. Add a helper `loadOrCreateNodeId(filePath)` in `src/identity/` that handles the read-or-generate-and-persist pattern. Optional `NodeOptions.identityFile?: string` in frontdoor that calls this helper.
- **Effort.** 2–3 days.
- **Blocks.** Track 1 acceptance criterion (3) ("restarting the killed node rejoins under the same identity").
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `loadOrCreateNodeId` lives in `src/identity/NodeIdentity.ts`; `NodeOptions.identityFile` wired in the frontdoor.

### DC-2.1 — Multi-service Prometheus label conventions
- **State.** `MetricsRegistry` accepts arbitrary `MetricLabels`; no internal opinion about `service` / `node_id`.
- **Action.** Doc-only. Add a section to `docs/INTEGRATION.md` recommending `service`, `node_id`, `cluster_id` as the canonical labels and showing how to set them once at registry construction (`new MetricsRegistry({ defaultLabels: { service, node_id } })` if that constructor option exists; if not, this is a 0.5-day enhancement to add it).
- **Effort.** 0.5 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — see `docs/INTEGRATION.md` §8.1 (label conventions doc).

### DC-2.2 — Histogram bucket semantics
- **State.** Ring-buffer of 1000 observations per histogram, default bucket boundaries. Need to check whether the implementation is sliding-window or simple ring.
- **Action.** Doc. Read the Histogram source, write a "Histogram semantics" section explaining: ring vs. sliding, default bucket boundaries, when p99 is reliable vs. dominated by stale data, how to override buckets per histogram.
- **Effort.** 0.5 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — see `docs/INTEGRATION.md` §8.2 (histogram semantics doc).

### DC-2.3 — PrometheusExporter on arbitrary path
- **State.** **Already supported.** `src/monitoring/metrics/PrometheusExporter.ts:228` exposes `path?: string`, defaults to `/metrics` at line 258.
- **Action.** Doc only — call this out in `INTEGRATION.md`.
- **Effort.** 0.25 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `path?` option doc'd in `docs/INTEGRATION.md` §8.3; `formatPrometheus` integration test pinned at hub#96 (commit ca4c181).

### DC-2.4 — `# HELP undefined` in Prometheus output
- **Source.** Surfaced by websocket-gateway integration on 2026-04-27 — `MetricsRegistry.counter(name, labels)` accepts no description, and `MetricsExporter.ts:522` interpolates `firstMetric.help` directly, which is `undefined` for any registry-registered metric.
- **State.** Confirmed: `counter()` / `gauge()` / `histogram()` in `src/monitoring/metrics/MetricsRegistry.ts:189-235` take no `description` parameter; `StoredMetric` has no `help` field; `MetricSample` has no `help` field.
- **Action.** Add optional `description?: string` parameter to `counter()`, `gauge()`, `histogram()`. Persist on `StoredMetric`. Surface as optional `help` field on `MetricSample`. Update `formatPrometheus` to use it as the `# HELP` line. Fall back to a sensible default when missing (skip the HELP line rather than rendering `undefined`).
- **Effort.** 0.5 day. Picked up immediately rather than queued.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `MetricsRegistry.counter/gauge/histogram` carry the optional `description` arg; `# HELP` line is omitted when missing instead of rendered as `undefined`.

### DC-3.1 — WAL file-layout convention
- **State.** No published convention. Each consumer picks a path.
- **Action.** Doc-only. Recommend `<dataDir>/wal/<nodeId>.log`. `<dataDir>` defaults to `/var/lib/distributed-core` in Docker, `./data` for local dev.
- **Effort.** 0.25 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `docs/INTEGRATION.md` §8a (WAL file-layout).

### DC-3.2 — WAL replay-on-startup metric + log
- **State.** **Confirmed missing.** `src/messaging/EventBus.ts:131-145` restores version counter from WAL but emits no metric and no log.
- **Action.** Add `distributed_core_wal_replay_entries_total` counter + a `wal: replayed N entries from <path> in Xms` log line on bootstrap.
- **Effort.** 1 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `EventBus` emits `eventbus.wal.replay.entries` and `[eventbus] resumed from WAL: N entries in Tms` log on bootstrap.

### DC-3.3 — WAL rotation (P0, upgraded)
- **State.** **Worse than spec described.** `src/persistence/wal/WALWriter.ts:14` hardcodes `maxFileSize = 100 * 1024 * 1024` and `:47-49` *throws an error* when the file exceeds 100 MB. There is no rotation, no compaction at the WAL layer, no escape hatch. EventBus has its own compaction (`src/messaging/EventBus.ts:390-522`) but the underlying WAL will hard-fail before EventBus compaction necessarily kicks in. **Latent production bug.**
- **Action.** Three layers, in order:
  1. Make `maxFileSize` configurable via `WALConfig` (currently hardcoded). 0.5 day.
  2. Add segment rotation: when file exceeds `maxFileSize`, rotate to `<path>.NN`, open a fresh segment, reader knows how to follow segments. 2–3 days.
  3. Document rotation/compaction interaction with EventBus's own compaction. 0.5 day.
- **Effort.** 3–5 days.
- **Severity.** **P0.** Block any production rollout that uses WAL until this lands.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 (also covered by Wave 3 hardening at v0.3.6 / `0ae297b` for H8a/H9a) — `WALSegmentManager` ships multi-segment rotation; rotation gate at `src/persistence/wal/WALWriter.ts:87` calls `rotate()` instead of throwing.

### DC-3.4 — fsync-failure semantics
- **State.** Need to audit. `atomicWriteFile` and `fsyncFile` exist (`src/persistence/atomicWrite.ts:27`); unclear what propagation looks like through EventBus to publishers.
- **Action.** Audit + doc. If errors propagate, document the contract. If they're swallowed, that's an enhancement: bubble them via an `EventBus#on('persist-error')` event so consumers can react.
- **Effort.** 1 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `docs/INTEGRATION.md` §8b documents fsync-failure semantics.

### DC-4.1 — Topology orchestration
- **State.** Verified observer-only. See §1 above.
- **Action.** Hybrid recommendation in §1: doc the existing split, ship a `RebalanceCoordinator` thin wrapper, add an `examples/room-ownership/` example.
- **Effort.** ~6–7 days total. **Blocks Track 4.**
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `RebalanceManager` (path-(a) chosen) lives at `src/cluster/topology/RebalanceManager.ts`; `examples/room-ownership/` and `examples/room-ownership-raft/` are in the tree.

### DC-4.2 — ResourceRouter end-to-end example
- **State.** API exists, not demonstrated end-to-end ("user requests roomId X → router determines owner Y → forward").
- **Action.** Folded into the `examples/room-ownership/` example under DC-4.1. The example doubles as the doc.
- **Effort.** 0 marginal (covered by DC-4.1).
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — folded into `examples/room-ownership/` per the plan.

### DC-4.3 — ownership-gained / ownership-lost hooks
- **State.** `ResourceRegistry` (`src/cluster/resources/ResourceRegistry.ts:272-331`) emits `resource:created`, `resource:updated`, `resource:destroyed`, `resource:migrated` — **no explicit ownership-gained / ownership-lost.** Migration emits `resource:migrated` on both source and destination but the consumer has to disambiguate by comparing `previousOwnerId` to its own node id.
- **Action.** Add two derived events emitted on top of `resource:migrated`: `resource:ownership-gained` (when this node became the owner) and `resource:ownership-lost` (when this node was the owner and isn't anymore). Internal logic only — no API behaviour change. Existing event continues to fire.
- **Effort.** 2 days incl. tests.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `ownership:gained` / `ownership:lost` events emitted by `RebalanceManager` derived from `resource:migrated`.

### DC-4.4 — AutoReclaimPolicy under partition
- **State.** Documented in `docs/ARCHITECTURE.md` that consensus isn't full; split-brain is possible. Need to verify what `AutoReclaimPolicy` actually does when both halves of a partition each claim the same resource.
- **Action.** Two-half partition test using existing test infrastructure; document the verdict (likely: "both halves end up owning; on heal, last-write-wins by version vector"). Update `ARCHITECTURE.md`.
- **Effort.** 2 days.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `test/integration/partition-safety.test.ts` pins the verdict; `docs/ARCHITECTURE.md` "Partition behaviour" documents the honest contract (no auto-reconcile; consumer must `router.release()` + `router.claim()` on the chosen authoritative side).

### DC-5.1 — FailureDetector metrics
- **State.** **Confirmed missing.** `src/monitoring/FailureDetector.ts` emits events (`'node-suspected'` line 569, `'node-failed'` line 478) but never touches `MetricsRegistry`.
- **Action.** Optional `MetricsRegistry` constructor parameter; when provided, increment `dc_node_suspected_total`, `dc_node_failed_total`, observe `dc_phi_value` histogram. Backwards compatible.
- **Effort.** 1 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `FailureDetector` accepts an optional `MetricsRegistry` and records `failure_detector.node_suspected.total`, `failure_detector.node_failed.total`, `failure_detector.phi.value` on transitions.

### DC-5.2 — ChaosInjector cleanup-on-exit
- **State.** **Confirmed missing.** `src/diagnostics/ChaosInjector.ts` registers no signal handlers; faults leak on unplanned exit.
- **Action.** On `start()`, register `SIGINT` / `SIGTERM` handlers that call `clearAllFaults()`. On `stop()`, unregister them. Add an opt-out for callers that manage signals themselves (`{ installSignalHandlers: false }`).
- **Effort.** 1 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `ChaosInjector.installSignalHandlers` config (default `true`) installs SIGINT/SIGTERM handlers that clear all faults.

### DC-5.3 — Chaos budget (rate limit)
- **State.** No rate limit exists.
- **Action.** Add `maxConcurrentFaults` and `maxFaultsPerMinute` to `ChaosInjectorConfig`. Use the existing `RateLimiter` primitive internally.
- **Effort.** 1–2 days.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `ChaosInjectorConfig.maxConcurrentFaults` + `maxFaultsPerMinute` enforced via `RateLimiter`; over-budget faults emit `'fault-dropped'` with `reason: 'concurrent-limit' | 'rate-limit'`.

### DC-6.1 — Third-party ApplicationModule template
- **State.** **Spec was wrong.** `examples/chat/src/ChatApplicationModule.ts` already exists as a non-pipeline `ApplicationModule`.
- **Action.** Doc only — annotate it heavily with comments explaining each lifecycle hook, EventBus consumption pattern, ResourceRegistry registration, error handling, metrics. Cross-link from `INTEGRATION.md` and `API.md`.
- **Effort.** 0.5 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `examples/chat/src/ChatApplicationModule.ts` annotated as the third-party template.

### DC-6.2 — Module wire-format versioning
- **State.** No story.
- **Action.** Out of scope for now. Document the limitation: rolling deploys must keep wire formats compatible across versions; if a breaking change is needed, do a stop-the-world deploy.
- **Effort.** TBD if a real story is needed; 0.25 day for the doc.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `docs/INTEGRATION.md` documents the limitation and recommends payload-level versioning (no built-in upgrade story; rolling deploys must keep payloads compatible).

### DC-6.3 — Cross-module event routing
- **State.** Modules share an `EventBus` via `ApplicationModuleContext.pubsub`. They CAN cross-publish. No explicit topic-name convention.
- **Action.** Doc-only. Recommend `<module-name>.<event-name>` topic prefix.
- **Effort.** 0.5 day.
- **Status (2026-05-01):** ✅ shipped at v0.3.0 — `docs/INTEGRATION.md` recommends the `<module-name>.<event-name>` topic prefix.

---

## §3. Open questions (raised by the spec)

1. **Versioning.** websocket-gateway pulls `distributed-core` via path dependency. Pre-1.0 we should at minimum tag releases (`v0.2.x`, `v0.3.x`). Proposal: tag every change to the public surface with a CHANGELOG entry; consumers pin a tag in their `package.json`.
2. **Test fixtures.** `FixtureLLMClient` is consumed externally. We should publish a `distributed-core/testing` subpath export with `FixtureCluster`, `FixtureEventBus`, `FixtureLLMClient`. Estimated 2 days. Fold into P1 once Tracks 4 and 6 actually need it.
3. **CI drift detection.** Suggested: a daily CI job in websocket-gateway that runs `npm install` against the latest `distributed-core` `main` and runs the integration tests; alerts on failure.
4. **On-call.** Decision out of scope for this roadmap. Flag for ops sign-off before Track 4 lands.

---

## §4. What this roadmap commits to

**Pulled forward.** The original phasing assumed staggered minors (`v0.3.0` → `v0.4.0` → `v0.5.0`). In practice, parallelizing across multiple sub-agents collapsed the work into a single `v0.3.0`. Status as of 2026-04-27:

- ✅ **`v0.3.0` ships P0 + P1 + P2 + P3 + P4 together.** All 21 numbered gaps (DC-1.1 through DC-6.3, plus DC-2.4 surfaced mid-stream) closed in one release. See `CHANGELOG.md` for the full list.
- 🟡 **`distributed-core/testing` subpath** also lands in `v0.3.0` (closes Open Question #2 from the integration spec).
- ❌ **P5 (Track 6 — custom `SocialApplicationModule`) remains deferred** — re-evaluate after websocket-gateway runs `v0.3.0` in production for >30 days.

Items that ship as **documented limitations** rather than fixes:

- DC-4.4 partition behaviour — the library does not auto-reconcile after a partition heal. Documented in `docs/ARCHITECTURE.md` "Partition behaviour"; consumers must `router.release()` + `router.claim()` on the chosen authoritative side. This is honest about what the kernel does, not a regression.
- DC-6.2 module wire-format versioning — no built-in upgrade story; rolling deploys must keep payloads compatible.

Actual engineer-time for `v0.3.0`: **~32 days** of work compressed into ~1 day of clock time via parallelized sub-agents. Reviewer effort to land cleanly: ~1 day.

---

## §4a. Path-C finding — RESOLVED in v0.3.2

Discovered while building `examples/room-ownership/` for Track 4. **Was a real architectural gap, not a transport quirk.** Shipped fix is option 2 below.

### Root cause (verified)

- `MembershipTable.markDead()` and `removeMember()` are the only paths that emit `member-left`.
- Graceful `node.stop()` transitions the leaving node to status `LEAVING` and propagates that via gossip; on peers, this fires `member:updated` (not `member-left`).
- `ResourceRouter._handleNodeLeft` is wired to `cluster.on('member-left', …)`. It does not run during the `LEAVING` window.
- `AutoReclaimPolicy` listens for `resource:orphaned` from the router. Without `_handleNodeLeft`, no orphan events fire, no reclaim attempts run.
- The reclaim path eventually fires only after the failure detector marks the leaving node `DEAD` — which is gated by `failureTimeout` / `deadTimeout` (defaults ~3-6 s).

### Empirical impact

For ~5-6 seconds after a planned `node.stop()`, rooms owned by the leaving node are unreachable: no other node has reclaimed them, and the leaving node's transport is being torn down. This is a measurable ownership-vacuum window during rolling deploys.

### Pinned by

`test/integration/auto-reclaim-graceful-stop.test.ts` reproduces this deterministically. When the gap is fixed, that test should be flipped from "pins gap" to "pins fix".

### Fix shipped (option 2)

`ResourceRouter` now listens for `member:joined` and `member:updated` from `ClusterManager`. The router seeds `_peerStatus` on first observation, then on any update detects ALIVE → non-ALIVE transition and fires `_handleNodeLeft` for the affected peer. A per-node guard ensures the LEAVING → DEAD sequence emits orphans only once; ALIVE → SUSPECT → ALIVE recovery clears the guard.

`AutoReclaimPolicy` is unchanged — it sees `resource:orphaned` events during the `LEAVING` window now, where previously it had to wait for the failure detector to mark the node DEAD.

### Empirical effect

Ownership-vacuum window collapses from ~5-6 s to one gossip interval (~50 ms default). Pinned by `test/integration/auto-reclaim-graceful-stop.test.ts`.

### Decisions deferred (not pursued)

- **Option 1** (`MembershipTable` emits `member-left` on LEAVING) — would have changed the `member-left` semantic, risking listeners that assume "left = gone forever" not "left = leaving."
- **Option 3** (`AutoReclaimPolicy.getAliveNodeIds()` excludes LEAVING/SUSPECT/DEAD) — larger semantic change to the policy.

---

## §5. What this roadmap does NOT commit to

- **A new transport.** The spec assumes `tcp` exists in production form. Existing transports (`websocket`, `tcp`, `udp`, `http`) are tested for correctness but the production-readiness bar for each is not equal. A separate audit is needed before recommending one.
- **Multi-region.** Out of scope per spec §3.
- **Replacing the websocket-gateway DynamoDB outbox.** Out of scope per spec §3.
- **Custom `SocialApplicationModule`.** Track 6 is acknowledged but explicitly deferred.

---

## §6. Sign-off

This roadmap is **draft**. Sign-offs needed:

- [ ] distributed-core maintainer — confirms gap responses are accurate, picks DC-4.1 path.
- [ ] websocket-gateway lead — confirms phasing matches Track sequencing in the spec.
- [ ] Operations — confirms P0 fixes (DC-3.3, DC-1.3) land before any multi-node production rollout.

---

## Appendix A — Cross-reference to the integration spec

| Spec gap | This roadmap | Status |
|---|---|---|
| DC-1.1 | §2 DC-1.1 (P2) | Doc + example, 1 day |
| DC-1.2 | §2 DC-1.2 (P2) | Audit + doc, 1–2 days |
| DC-1.3 | §2 DC-1.3 (**P0**) | Helper + doc, 2–3 days |
| DC-2.1 | §2 DC-2.1 (P1) | Doc, 0.5 day |
| DC-2.2 | §2 DC-2.2 (P1) | Doc, 0.5 day |
| DC-2.3 | §2 DC-2.3 (P1) | **Already shipped** — doc only, 0.25 day |
| DC-2.4 | §2 DC-2.4 (P1) | **Bug fix** — Prometheus `# HELP undefined`, ~0.5 day |
| DC-3.1 | §2 DC-3.1 (P1) | Doc, 0.25 day |
| DC-3.2 | §2 DC-3.2 (P1) | Metric + log, 1 day |
| DC-3.3 | §2 DC-3.3 (**P0, upgraded**) | **Latent bug**, 3–5 days |
| DC-3.4 | §2 DC-3.4 (P1) | Audit + doc, 1 day |
| DC-4.1 | §1 + §2 DC-4.1 (**P3**) | Hybrid recipe + thin wrapper + example, 6–7 days |
| DC-4.2 | §2 DC-4.2 (P3) | Folded into DC-4.1 example |
| DC-4.3 | §2 DC-4.3 (P3) | New events, 2 days |
| DC-4.4 | §2 DC-4.4 (P3) | Test + doc, 2 days |
| DC-5.1 | §2 DC-5.1 (P4) | MetricsRegistry wiring, 1 day |
| DC-5.2 | §2 DC-5.2 (P4) | Signal handlers, 1 day |
| DC-5.3 | §2 DC-5.3 (P4) | Rate limit, 1–2 days |
| DC-6.1 | §2 DC-6.1 (P5) | **Existing example** — annotate, 0.5 day |
| DC-6.2 | §2 DC-6.2 (P5) | Doc the limitation, 0.25 day |
| DC-6.3 | §2 DC-6.3 (P5) | Doc, 0.5 day |

---

## v0.8.0-rc — Multi-AZ Production Support (Shipped)

| Phase | Status | Description |
|---|---|---|
| Precursor — Raft correctness | ✅ shipped | Quorum-vs-config (Bug 1), CheckQuorum (Bug 2), `waitForLeaderExcluding` test helper |
| P1 — Topology Foundation | ✅ shipped | `BootstrapConfig.topology`, `ZoneTopology` service, `NodeId.zone` first-class, harness 3+3+3 layouts |
| P2 — Resilience | ✅ shipped | FailureDetector zone grace circuit breaker, GossipStrategy zone-stratified fanout |
| P3a — Placement | ✅ shipped | `ZoneSpreadPlacement` strategy: replicas spread across distinct zones |
| P3b — Zone Quorum | ✅ shipped | `ZoneQuorumPolicy`, `QuorumDistributedLock` opt-in, `RaftEntityRegistry.transferToZone` |
| P4a — Raft replication | ✅ shipped | Per-peer batching + heartbeat throttle for cross-zone peers |
| P4b — CRDT TTL | ✅ shipped | Zone-aware tombstone TTL function — extends cross-zone tombstones to bound the resurrection window |
| P5 — Bounded reads | ✅ shipped | `RaftEntityRegistry.readLocal()` with explicit non-linearizable staleness contract |
| P6 — Validation | ⚠️ partial | MetricsRegistry zone label support + operator docs shipped; per-app scenario tests pending |

**Follow-up work**:
- Per-app multi-AZ scenarios for `cluster-collab`, `live-video`, `chat`, `kv-database`, `queue-worker`, `room-ownership`, `cluster-collab-raft`, `room-ownership-raft` (P6 leftover)
- Real cross-AZ latency tests via `tc netem` or actual cloud deployment (`docs/specs/multi-az/02-design.md` §7.3)
- `docs/specs/multi-az/phases/P6-app-validation.md` documents the canonical scenarios

**Design docs**: `docs/specs/multi-az/`. Phase briefs in `docs/specs/multi-az/phases/`. Operator guide: `docs/multi-az-deployment.md`.
