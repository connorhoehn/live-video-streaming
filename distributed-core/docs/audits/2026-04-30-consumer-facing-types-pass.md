# Consumer-facing types pass — public-API surface audit

**Date:** 2026-04-30
**Reviewer:** distributed-core agent (closes hub#69 / Tier-2 design queue item #4)
**Scope:** read-only audit of `src/index.ts` public surface, cross-referenced against `websocket-gateway` (the only real consumer today).
**Output:** this doc + 3 follow-up tasks (filed but not auto-claimed).

The "user" of this audit is **the operator deciding whether to ship a v0.13 types-pass cleanup**, and the consumer-side reader (gateway today) who needs to know what's intentional vs accidental in the API.

## Summary

`src/index.ts` is 823 lines / 190 `export` statements. Re-exports compose 3 patterns:

1. **Wildcards** (`export * from './X'`) — bring along everything in a sub-barrel. ~12 instances. Riskiest pattern: any new `export` in the sub-barrel automatically widens the public surface.
2. **Explicit named re-exports** (`export type { X, Y } from './Z'`) — controlled, intentional. Most of the file. Safest.
3. **Class re-exports** (`export { Cluster } from './cluster/Cluster'`) — runtime classes alongside their types. Standard.

After cross-referencing gateway's actual imports:

- **Intentional public:** ~95% of what's exported. The named canonical types `PipelineRunSnapshot`, `PendingApprovalRow`, and `PublicBusEvent` are all reachable today. `RaftLogEntry`, `RaftClusterConfig`, `MetricsRegistry`, `formatPrometheus`, `Cluster`, `PipelineModule`, `InMemoryDeadLetterQueue`, `wrap`, `QueueInspector`, etc. — all confirmed in gateway source.
- **Accidentally-public (4 patterns, 6 finding-IDs):** see §3.
- **Should-be-public-but-isn't (2 finding-IDs):** see §4.

**Recommended versioning:** v0.12.x patch is fine for the additive piece (promote draft types, mark `@internal`). Re-export removals are v0.13.0 (semver-minor breaking — internal accidents). See §6.

## 1. `src/index.ts` re-export inventory (categorical)

Counts are export *statements*, not symbol counts. A `export * from` line surfaces dozens of symbols.

| Category | Statements | Pattern | Notes |
|---|---|---|---|
| Cluster framework / coordinators | ~15 | named | `createClusterNode`, `createRangeHandler`, `RangeCoordinator`, etc. Intentional. |
| Cluster facade | ~10 | named | `Cluster`, `ClusterConfig`, `ClusterPubSubConfig`, `RegistryConfig`, etc. Intentional. |
| Gossip / discovery / failure detection / config | ~6 | wildcard | `export * from './gossip/GossipStrategy'` etc. Largely intentional. |
| Cluster introspection / aggregation / observability | ~8 | named | `ClusterDashboard`, `PerformanceMetrics`, etc. Intentional. |
| Conditional ops / locks / transaction | ~12 | named | `DistributedLock`, `LocalSequencer`, `ConditionalCommandResult`. Intentional. |
| Raft consensus | ~10 | named | `RaftConfig`, `RaftLogEntry`, `RaftClusterConfig`, etc. Intentional. |
| Persistence (KV / WAL / TTL / compaction) | ~25 | mixed | Mix of wildcards + named. Some accidental — see F2. |
| Transport (TCP / TLS / batcher / message types) | ~20 | wildcard | `export * from './transport'`. Largest accidental-public surface — see F1. |
| Monitoring (MetricsRegistry / Prometheus) | ~8 | named | `MetricsRegistry`, `formatPrometheus`, `PrometheusHttpExporter`, `Counter`, `Gauge`, `Histogram`. Intentional. |
| Messaging (EventBus / envelope / queue / handoff / schema) | ~30 | mixed | `export * from './messaging'` brings ALL queue + envelope + handoff + schema + EventBus exports. Probably what we want, but see F3. |
| Applications / pipeline | 1 | wildcard | `export * from './applications/pipeline'` — surfaces `PipelineRun` (the internal-shaped type) alongside the public-shaped `PipelineRunSnapshot`. See F4. |
| Gateway (PubSubConfig + gateway helpers) | 1 | wildcard | `export * from './gateway'` — historically problematic (see techdebt item 1.2 in `websocket-gateway/distributed-core-techdebt.md`, since fixed in v0.10 by `ClusterPubSubConfig` rename). Probably needs another pass — see F5. |
| Routing / sessions / resources / connections | ~10 | mixed | Largely intentional. |
| Identity / metadata / signing | ~6 | named | `loadOrCreateNodeId`, `KeyManager`, `RaftRpcSigner`. Intentional. |
| Testing fixtures | n/a | sub-path export | Available via `'distributed-core/testing'` (separate package.json export entry). Intentional. |

## 2. Cross-reference: what does gateway actually import?

Survey of `websocket-gateway/social-api/src/**/*.ts`:

### Top-level imports (intentional public — gateway imports from `'distributed-core'`)

```
Cluster, ClusterManager, EntityRegistry, ClusterConfig, ClusterPubSubConfig
DistributedNodeFactory  (NB: doesn't exist on main; gateway readme drift only)
PipelineModule
QueueInspector, InMemoryQueueInspector, InMemoryDeadLetterQueue, DeadLetterQueue
wrap, Envelope (the T1 envelope helpers)
MetricsRegistry, formatPrometheus, QueueMetrics
HintedHandoffQueue
KeyManager, RaftRpcSigner
RaftStateMachineBase, RaftConfig, DEFAULT_RAFT_CONFIG
loadOrCreateNodeId
PipelineRunSnapshot, PendingApprovalRow, PublicBusEvent, BusEvent
LLMClient, LLMChunk, LLMStreamOptions
FixtureLLMClient                ← imported from 'distributed-core/testing' subpath
```

All resolve. The three named canonical types — `PipelineRunSnapshot`, `PendingApprovalRow`, `PublicBusEvent` — are reachable today. The original Tier-2 motivation ("draft these as canonical") is largely achieved already; remaining work is documentation + tightening.

### Deep-path imports (accidental reach-through — should be public or already are)

Found exactly **one** in gateway source code (excluding the `distributed-core-techdebt.md` snippet which documents an already-fixed issue):

```
import type { RaftLogEntry } from 'distributed-core/dist/cluster/raft/types';
   — websocket-gateway/social-api/src/pipeline/__tests__/PipelineRaftStateMachine.test.ts:20
```

**Diagnosis:** `RaftLogEntry` IS exported at top level (`src/index.ts:247`). The deep-path import is gratuitous — likely a paste-from-old-code or a copy from before the type was hoisted. **No real reach-through.** A simple gateway-side cleanup commit fixes it.

This is the *only* deep-path import in gateway source. The audit's hypothesis ("there are accidentally-reaching consumers") is **false** for this consumer. The accidentally-public concerns are upstream: things we export that we shouldn't.

## 3. Findings: accidentally-public

### F1. `transport/` wildcard exports the entire transport layer (~20 internal types) (HIGH)

**Where:** `src/index.ts:~280` `export * from './transport';` (or similar; need to confirm the exact line — pattern is what matters).

**Issue:** `transport/` includes `MessageBatcher`, `TLSConfig`, `TCPAdapter`, every `MessageType`, every transport-layer error class, debug-utility internals. Most of these are not consumer-relevant. The gateway uses *zero* transport-layer types directly — `Cluster.create()` configures transport via `ClusterTransportConfig` and the rest is internal.

**Fix:** narrow the wildcard to a named explicit list of intended exports. Audit `src/transport/index.ts` to see what's actually exposed; mark the rest `@internal`. Estimated 30-50 LOC of named re-exports replacing one wildcard.

**Risk:** breaking change for any external consumer reaching into `Transport` types. Bump a minor.

### F2. `persistence/` wildcards expose internal LSM tunables (MEDIUM)

**Where:** several `export * from './persistence/...'` lines.

**Issue:** Internal types like `MemoryLevelConfig`, `SegmentManagerOptions`, `WALConfig`, `CheckpointReplayer` are public via the wildcard. Consumers should configure persistence via `Cluster.create()` config; deeper knobs are operator-tier and would warrant a `Cluster.tunables.persistence` API rather than direct surface.

**Fix:** same shape as F1 — narrow to a named list. Most of `KVStore` / `WriteAheadLog` / `TTLStore` / `OffsetStore` etc. ARE intentional public. The internal layer-builder / segment-manager / WAL-replayer guts can be `@internal`. Estimated 40-60 LOC.

### F3. `messaging/` wildcard surfaces `EventBus` internals + handler-registration helpers (LOW–MEDIUM)

**Where:** `src/index.ts:169` `export * from './messaging';`.

**Issue:** Brings `Router`, `MessageHandler`, `RoutedMessage`, plus `registerSessionHandlers`, `registerAuthHandlers`, `registerDiagnosticsHandlers`. The handler-registration helpers are gateway-app shaped (the *original* gateway, not the consumer-facing surface). Most are likely accidental.

**Fix:** narrow `messaging/index.ts` itself or replace the top-level wildcard with explicit re-exports of the consumer-relevant subset (envelope, queue, handoff, schema, EventBus, PeerMessaging). Drop the registerXHandlers from public.

### F4. `applications/pipeline/` wildcard surfaces `PipelineRun` (internal type) alongside `PipelineRunSnapshot` (public) (MEDIUM)

**Where:** `src/index.ts:106` `export * from './applications/pipeline';`.

**Issue:** `PipelineRunSnapshot = Omit<PipelineRun, 'ownerNodeId' | 'currentStepIds'>`. The whole point of the `Snapshot` alias is to hide `ownerNodeId` / `currentStepIds`. But `PipelineRun` itself is also exported, so consumers can sidestep the snapshot and use the internal-shaped type — which is exactly what the alias is meant to prevent.

**Fix:** make `PipelineRun` `@internal`. Don't export it from `applications/pipeline/index.ts` — only export `PipelineRunSnapshot` for consumer use. Internal callers (`PipelineModule`, `PipelineExecutor`) keep using the unexported `PipelineRun` import. Estimated ~20 LOC of removal + JSDoc update.

### F5. `gateway/` wildcard pattern repeats the `PubSubConfig` historical issue (LOW, mitigated)

**Where:** `src/index.ts` somewhere `export * from './gateway'`.

**Issue:** v0.10.0 fixed the `PubSubConfig` collision by renaming the cluster-facade variant to `ClusterPubSubConfig`. The `gateway/` wildcard remains. Anything new added to `src/gateway/` is auto-public. Same pattern as F1/F2/F3.

**Fix:** narrow to a named list — the gateway-side runtime config is the legitimate public surface; the rest is internal.

### F6. `coordinators/` includes both framework-shaped exports AND legacy alias exports (LOW)

**Where:** `src/index.ts:~5` `export { ... } from './coordinators';` followed by `export *` patterns.

**Issue:** Some types like `FrameworkRangeHandler`, `FrameworkClusterMessage` are aliased (the "Framework" prefix). Suggests there's both a framework-shaped surface and a legacy un-prefixed surface, both public, both reachable by consumers. Disambiguation would help.

**Fix:** consolidate. Either deprecate the un-prefixed legacy and remove (breaking, v0.13), or rename the aliases away from the `Framework` prefix and document the legacy ones as `@deprecated`.

## 4. Findings: should-be-public-but-isn't

### F7. `setLag` / `setCommittedOffset` doc gap (carried over from hub#67 audit) (HIGH)

Already filed: hub#73 (F2 from T6 audit) + hub#74 (F3 from T6 audit). The metric methods exist on `ConsumerGroupMetrics` (public) but their auto-population story is broken (F2) or non-existent (F3). Cross-referencing here: when the F2/F3 hardening tasks land, the public-surface story for these gauges becomes coherent again. Otherwise, they're "nominally public, functionally inert."

### F8. `ConsumerGroup` interface is public, but the example/template for a Raft-backed impl is not (carried over from hub#67) (MEDIUM)

Already filed in the consolidated polish backlog (hub#75). Cross-referencing here: F8 from the T6 audit is about the gap between "public interface" and "no implementation template." Same shape as a docs issue.

## 5. Draft canonical types

Tier-2 design queue item #4 named three. Status:

### `PipelineRunSnapshot` — ✅ already shipped

```ts
// src/applications/pipeline/public-types.ts:13
export type PipelineRunSnapshot = Omit<PipelineRun, 'ownerNodeId' | 'currentStepIds'>;
```

Reachable via `import type { PipelineRunSnapshot } from 'distributed-core'`. **No action needed.** F4 above (hide `PipelineRun` itself) closes the loophole that lets consumers bypass it.

### `PendingApprovalRow` — ✅ already shipped (canonical lives on `PipelineModule`)

```ts
// src/applications/pipeline/public-types.ts:27
export type { PendingApprovalRow } from './PipelineModule';
```

Reachable. The previous audit doc note here was about a duplicate declaration (now removed) — see public-types.ts:18-26 comments. **No action needed.**

### `PublicBusEvent` — ✅ already shipped

```ts
// src/messaging/EventBus.ts:40
export interface PublicBusEvent<T = unknown> {
  // ... wire-format public shape (no internal-only fields)
}
```

Reachable via `import type { PublicBusEvent } from 'distributed-core'` (through `src/messaging/index.ts:3` → `src/index.ts:169 export * from './messaging'`). **No action needed.**

### Additional candidates worth promoting (drafts)

Per the gateway's actual imports, these are already-public types that *deserve to be canonical-and-documented* with JSDoc tags:

```ts
/**
 * Public-facing pipeline run summary. Use this in API responses and
 * persistence boundaries; do NOT use the internal `PipelineRun` type.
 *
 * Stable since v0.5.7. Index-signature-friendly via `Partial<PipelineRunSnapshot>`
 * for adapter shapes (see gateway's `pipelineTriggers.ts` for one example).
 *
 * @public
 */
export type PipelineRunSnapshot = Omit<PipelineRun, 'ownerNodeId' | 'currentStepIds'>;
```

```ts
/**
 * Wire-format BusEvent — the canonical shape for cross-process / cross-service
 * event payloads. The internal `BusEvent` type carries additional fields used
 * by the EventBus implementation (sequence numbers, retry counters, etc.) that
 * consumers should NOT depend on.
 *
 * Stable since v0.5.7.
 *
 * @public
 */
export interface PublicBusEvent<T = unknown> { ... }
```

Plus a sentence or two of "use cases" added to each via JSDoc. Estimated ~30 LOC of doc updates.

## 6. Migration plan — three follow-up implementation tasks

Filed but NOT auto-claimed (per task description).

### Task A — Tighten exports: mark accidentally-public symbols `@internal`

**Priority:** 2

Cover F1 (transport wildcard narrowing), F2 (persistence wildcard narrowing), F3 (messaging wildcard narrowing — drop registerXHandlers from public), F4 (hide `PipelineRun` from `applications/pipeline/index.ts`), F5 (gateway wildcard narrowing), F6 (coordinators alias consolidation).

Cumulative: ~150-200 LOC of `src/X/index.ts` narrowing + JSDoc `@internal` tags. **Borderline breaking** — anything any external consumer was reaching through the wildcards will now fail to import. We've checked the only known consumer (gateway) and confirmed the only deep-path import is the gratuitous `RaftLogEntry` one (which has a non-deep alternative). Recommend bumping to v0.13.0 with a CHANGELOG entry calling out the surface change.

### Task B — Promote draft types: add public-canonical JSDoc to existing types

**Priority:** 2

Add `@public` JSDoc tags + use-case docs to:
- `PipelineRunSnapshot` (`src/applications/pipeline/public-types.ts`)
- `PendingApprovalRow` (referenced via `PipelineModule`)
- `PublicBusEvent` (`src/messaging/EventBus.ts`)
- `Envelope` and helpers (`src/messaging/envelope/Envelope.ts`)
- `JoinResult.committedOffsets` (per hub#67 review F8 cross-reference)
- `MetricsRegistry`, `formatPrometheus`, `Counter`, `Gauge`, `Histogram` (already public; just need JSDoc clarifying)

Estimated ~80-120 LOC of doc updates. **Purely additive — patch release safe.** Land in v0.12.x.

### Task C — Gateway adoption pass

**Priority:** 3 (for after Task A + B land)

After Task A lands and ships in v0.13.0, file a handoff to `websocket-gateway` listing:
- The deep-path import they need to migrate (`RaftLogEntry`).
- Any imports they had that broke (anticipating: probably none, but the gateway agent will discover them).
- The new canonical-type JSDoc references they can cite in their own internal types (`pipelineTriggers.ts:194-226` style adapter shapes).

Estimated: handoff + ~5-10 LOC gateway-side cleanup commit. **Coordinated** — we file the handoff after Task A merges; gateway claims and runs.

## 7. Versioning impact

**Path A — v0.12.x patch (additive only):**
- Land Task B (JSDoc promotion).
- Don't touch the wildcards.
- Surface is unchanged; only documentation improves.
- Low operator effort; low value.

**Path B — v0.13.0 (real cleanup, RECOMMENDED):**
- Land Task A (`@internal` marking + wildcard narrowing).
- Land Task B (JSDoc promotion).
- CHANGELOG calls out the narrowed surface as a breaking change.
- Deferred until: operator confirms the gateway is ready to absorb; gateway runs Task C.
- Higher value — cleaner consumer mental model going forward, especially as new consumers (e.g. SQS spinoff) land.

**Recommendation:** Path B, scheduled for after the T6 hardening wave (hub#72/#73/#74) lands. Bundle with a coordinated gateway-adoption handoff (Task C).

## Closing note

The audit's main hypothesis — that the public API is full of accidentally-public internals — partially holds: the `transport/` and `persistence/` wildcards are the worst offenders. But the core *consumer-facing* types (the ones gateway actually uses) are well-shaped and stable. v0.5.7's introduction of `PipelineRunSnapshot` / `PendingApprovalRow` / `PublicBusEvent` already did the meaningful work; what remains is wildcard cleanup and JSDoc polish.

The only deep-path import in gateway source is a single gratuitous one. The "consumers reach through internal paths" concern is, today, theoretical. Real consumers reach through the top-level barrel almost exclusively.

## References

- Hub#69 (this task).
- Tier-2 design queue: `docs/audits/tier-2-design-queue.md` item #4.
- Gateway techdebt: `/Users/dev/Projects/websocket-gateway/distributed-core-techdebt.md` (covers historical 1.1/1.2/1.3 — most fixed in v0.10).
- Hub#67 T6 review (`docs/audits/2026-04-30-t6-post-ship-review.md`): F8 cross-references the JoinResult JSDoc gap.
- Gateway imports surveyed: `social-api/src/**/*.ts`, ~40 files.
