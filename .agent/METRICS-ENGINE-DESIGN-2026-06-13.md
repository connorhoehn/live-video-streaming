# Metrics Engine Design — 2026-06-13

Cross-repo inventory and API recommendation for a unified `distributed-core/metrics`
public surface that LVS, WSG, and future consumers can share.

---

## 1. Today's Surface

### 1.1 distributed-core — what exists

**Stack (two parallel layers, not competing):**

| Layer | File | Role |
|---|---|---|
| **Registry layer** | `MetricsRegistry.ts` (383 LOC) | Canonical in-process store. Counter/Gauge/Histogram classes + a `child()` scoping API. No prom-client dependency — custom circular-buffer Histogram (sliding window, `maxObservations`). |
| **Prometheus formatter** | `PrometheusExporter.ts` (342 LOC) | `formatPrometheus(snapshot)` converts a `RegistrySnapshot` to Prometheus text 0.0.4. `PrometheusHttpExporter` wraps it in a bare `http.Server`. |
| **Rate helper** | `RateTracker.ts` (80 LOC) | Sliding 1s-bucket ops/sec counter. Zero dependency. |
| **System poller layer** | `MetricsTracker.ts` (894 LOC) | CPU/memory/disk/cluster health polling. Produces `UnifiedMetrics` structs — NOT a Counter/Gauge registry. No prom-client. |
| **Push exporter** | `MetricsExporter.ts` (643 LOC) | Pushes `UnifiedMetrics` to Prometheus push-gw, InfluxDB, CloudWatch, Datadog. Depends on `MetricsTracker` — not on `MetricsRegistry`. |
| **Topology layer** | `ObservabilityManager.ts` (815 LOC) | Resource topology trends, scaling analysis, dashboard API. Uses `ResourceTopologyManager` / `ClusterManager`. No metrics primitives. |

**Public exports from `src/index.ts`:**

```typescript
export { MetricsRegistry } from './monitoring/metrics/MetricsRegistry';
export type { MetricSample, HistogramSnapshot } from './monitoring/metrics/MetricsRegistry';
export { MetricsTracker } from './monitoring/metrics/MetricsTracker';
export type { Alert } from './monitoring/metrics/MetricsTracker';
export { MetricsExporter } from './monitoring/metrics/MetricsExporter';
export { RateTracker } from './monitoring/metrics/RateTracker';
export { PrometheusHttpExporter, formatPrometheus } from './monitoring/metrics/PrometheusExporter';
// Tracing (separate path)
export { withSpan, injectTraceparent, context, trace } from './observability/spans';
export { startTracing } from './observability/tracing-bootstrap';
```

**What's missing from dcore's MetricsRegistry:**

- No `remove(labels)` / label-tombstone API — prom-client has this, dcore does not.
- No per-bucket boundary presets (latency, RTT, jitter, size) — buckets are implicit in the Histogram's maxObservations sliding window; the Prometheus formatter applies its own DEFAULT_BUCKETS `[0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, +Inf]`.
- No LRU cardinality eviction — the Map store grows unboundedly.
- No `arn_hash` convention.
- Histogram is a percentile-snapshot design (p50/p90/p95/p99), not a prom-client bucket accumulator. The Prometheus formatter bridges this with linear interpolation from the quantile anchors — approximate, not exact.

---

### 1.2 live-video-streaming — what exists

**Implementation:** Two files, both pure prom-client via `_promClientStub.js`.

| File | Metrics | Notes |
|---|---|---|
| `src/observability/_promClientStub.js` | — | Single prom-client require + no-op stub. Used by both metrics files. |
| `src/observability/metrics.js` (1493 LOC) | ~67 definitions | Process-global prom-client Registry. All SFU-domain metrics. |
| `src/observability/cluster-metrics.js` (~470 LOC) | ~30 definitions | dcore cluster state + ADR-003 placement metrics. Piggybacks the same Registry. |

**Metric count (approximate):**
- Counters: 26 (metrics.js) + 20 (cluster-metrics.js) = **46**
- Gauges: 28 (metrics.js) + 12 (cluster-metrics.js) = **40**
- Histograms: 13 (metrics.js) + 2 (cluster-metrics.js) = **15**
- **Total: ~101 metric definitions across two files**

**Key LVS-built helpers on top of prom-client:**

1. **`arnHash(arn)`** — `sha256(arn).slice(0,8)` with a 4096-entry clear-on-overflow cache. Keeps `arn_hash` label cardinality bounded (~64 series at 1000-channel scale). Used on ~8 metric definitions.

2. **QoE ARN LRU eviction** — `_qoeArnLRU` (Map), `_qoeArnTouch()`, `_sweepQoeArnLRU()`. Cap: 50K entries; TTL: 1h; sweep: every 60s lazy-started. On eviction calls `histogram.remove({arn_hash: key})` — the prom-client `.remove(labels)` API that dcore lacks. Protects `streamJitter`, `streamRtt`, `streamPacketsLost`.

3. **Closed-set label validation** — every helper validates labels against a `new Set([...])` and collapses unknown values to `'other'` / `'unknown'`, incrementing `sfu_metric_label_dropped_total`. Applied consistently across ~20 helpers.

4. **Domain-specific bucket presets (inline, not named):**
   - jitter: `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25]` (5ms–250ms WebRTC jitter)
   - RTT: `[0.025, 0.05, 0.1, 0.2, 0.5, 1.0]` (25ms–1s WebRTC RTT)
   - DTLS handshake: `[0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10]`
   - WHIP/WHEP: `[0.05, 0.1, 0.25, 0.5, 1, 2, 5]`
   - First-media SLI: `[0.1, 0.25, 0.5, 1, 2, 3, 5, 10]`
   - Placement latency: `[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5]`
   - Recording finalize: `[1, 5, 10, 30, 60, 120, 300, 600]`
   - HTTP upload: `[0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600]`

5. **`_promClientStub.js`** — defensive require with no-op fallback so the process boots without prom-client installed.

**Organization:** Single flat module per domain (`metrics.js` owns all SFU metrics; `cluster-metrics.js` owns dcore state metrics). No per-subsystem files. `module.exports` is a flat namespace of helpers + raw metric objects.

---

### 1.3 websocket-gateway — what exists

**Implementation:** `src/observability/metrics.ts` (1507 LOC) — TypeScript, uses dcore's `MetricsRegistry` directly. No prom-client dependency.

```typescript
import { MetricsRegistry, formatPrometheus } from 'distributed-core';
const registry = new MetricsRegistry(NODE_ID);
```

**Metric count:** ~59 `registry.counter/gauge/histogram` calls (many pre-registered per closed-set using `Map<string, Counter>` loop patterns).

**Histograms (dcore):**
- `gateway_api_request_duration_seconds` (maxSamples=500)
- `gateway_http_request_duration_seconds`
- `wsg_fanout_delivery_latency_seconds` (maxSamples=500)
- `wsg_fanout_coalesce_batch_size` (per frame_type)

**WSG cardinality strategy:** Labels are always baked from closed `ALLOWED_*` string arrays registered at module init into `Map<string, Counter>`. No runtime label creation — unknown values are dropped or bucketed. No LRU eviction needed because label sets are bounded at registration time. No `.remove()` calls.

**Prometheus output:** `renderPrometheusText()` calls `formatPrometheus(registry.getSnapshot())` — the dcore formatter.

**Legacy layer:** `src/utils/metrics-collector.ts` still pushes to CloudWatch. The dcore-backed Prometheus scrape at `/internal/metrics` is additive and runs in parallel.

---

## 2. Overlap and Divergence

| Concern | LVS (prom-client) | WSG (dcore MetricsRegistry) |
|---|---|---|
| **Underlying engine** | prom-client (real or stub) | dcore MetricsRegistry (custom) |
| **Prometheus output** | `register.metrics()` — prom-client native, exact bucket accumulators | `formatPrometheus(registry.getSnapshot())` — interpolated from quantile snapshots |
| **Label removal (.remove)** | `histogram.remove({labels})` — first-class prom-client API | Not supported in dcore |
| **LRU eviction** | Hand-rolled in metrics.js (QoE path) | Not needed (closed-set registration) |
| **Histogram precision** | Exact cumulative buckets (prom-client accumulates per-bucket) | Approximate (linear interpolation from p50/p90/p95/p99 anchors) |
| **Bucket presets** | Inline per-definition, 9 distinct presets | dcore's DEFAULT_BUCKETS `[0.5, 1, ..., +Inf]` applied by formatter |
| **Cardinality discipline** | Closed-set validation + LRU eviction | Pre-registration pattern (no dynamic labels) |
| **`arnHash` pattern** | Yes (8-hex SHA256) | Not needed (no per-ARN series) |
| **Default labels** | `register.setDefaultLabels({node_id})` | `MetricsRegistry(nodeId, {defaultLabels: {service, node_id}})` |
| **Child registries** | Not used | Not used (WSG uses a single flat registry) |

**The core divergence:** LVS needs `remove(labels)` (for per-ARN eviction) and exact bucket accumulation (for Grafana `histogram_quantile` accuracy). dcore's MetricsRegistry cannot provide either today.

WSG chose dcore's MetricsRegistry because its cardinality strategy avoids label removal entirely — all labels are baked at registration time. This is a good fit for WSG's traffic patterns but would not work for LVS's per-ARN / per-producerId series.

---

## 3. Recommendation

### 3.1 Engine choice

**Recommendation: Wrap prom-client as the dcore metrics engine backend, making prom-client an optional peer dependency.**

Rationale:

- LVS needs `.remove(labels)`, exact bucket accumulators, and the Prometheus native format. These are only available from prom-client.
- WSG's dcore `MetricsRegistry` + `formatPrometheus` path works correctly for WSG's closed-label pattern but produces interpolated (not exact) bucket counts. This is acceptable for operational dashboards but not for SLO-grade `histogram_quantile`.
- `MetricsTracker` + `MetricsExporter` are system-poller / push-exporter utilities that serve a different purpose (pull-style health aggregation). They should remain separate from the per-request metric registry. Do not conflate them.
- `ObservabilityManager` is topology analytics — keep it where it is.

**Concrete proposal:** Ship a new `distributed-core/metrics` sub-path export with two backends:

```
distributed-core/metrics
  → if prom-client is available: thin TypeScript wrappers over prom-client
  → fallback: the existing MetricsRegistry (acceptable for WSG's closed-label use)
```

**Alternative (keep parallel):** Keep dcore's `MetricsRegistry` as-is for consumers that don't need `.remove()` or exact buckets (WSG stays happy). Let LVS keep its direct prom-client usage until a migration window. Ship the helpers (LRU eviction, `arnHash`, bucket presets, closed-set validator) as utilities that work with EITHER backend. This is lower risk and avoids adding a new prom-client dep to dcore.

**Decision point:** Choose the "wrap prom-client" path only if you want WSG to gain exact histogram quantiles. For now the parallel path has the lower blast radius.

### 3.2 API style

Whether wrapping prom-client or extending `MetricsRegistry`, the public API should look like:

```typescript
// distributed-core/metrics (new sub-path export)
import {
  MetricsEngine,           // replaces MetricsRegistry; creates the engine
  Counter, Gauge, Histogram,  // same type names, prom-client shape when available
  CardinalityGuard,        // LRU eviction wrapper (see §3.5)
  buckets,                 // named bucket preset constants
  arnHash,                 // 8-hex SHA256 helper
  closedSet,               // closed-set label validator factory
} from 'distributed-core/metrics';

const engine = new MetricsEngine({ nodeId, defaultLabels: { service: 'sfu' } });
const myCounter = engine.counter('sfu_whip_total', { node_id: nodeId }, 'WHIP opens');
myCounter.inc();

// Bucket presets
buckets.rtpJitter   // [0.005, 0.01, 0.025, 0.05, 0.1, 0.25]
buckets.webrtcRtt   // [0.025, 0.05, 0.1, 0.2, 0.5, 1.0]
buckets.httpRequest // [0.05, 0.1, 0.25, 0.5, 1, 2, 5]
buckets.recording   // [1, 5, 15, 30, 60, 300, 900, 1800, 3600]

// Closed-set validator
const validateKind = closedSet(['audio', 'video', 'screen'], 'unknown');
const kind = validateKind(rawKind);  // → one of the set or 'unknown'
```

### 3.3 What LVS should migrate (priority order)

1. **`arnHash` helper** — move to `distributed-core/metrics`. WSG doesn't use it but platform-api will need it if it ever emits per-channel metrics. Reuse in LVS is a one-line import swap; the 4096-entry clear-on-overflow cache moves with it.

2. **`_promClientStub.js` → dcore-provided** — the defensive no-op stub should live in dcore so all consumers get the same fallback. LVS, any future service importing the metrics engine, get it for free.

3. **Bucket preset constants** — the 9 bucket arrays are duplicated or missing across repos. Centralize in dcore as named exports. LVS switches from inline arrays to named imports; WSG can adopt the same names when it gains prom-client.

4. **Closed-set label validator factory** — `closedSet(allowed, fallback)` returns a `(v: string) => string` validator. LVS currently has 20+ copies of `const _FOO_KINDS = new Set([...]); const k = _FOO_KINDS.has(v) ? v : 'unknown'`. Centralizing this reduces error surface.

5. **`CardinalityGuard` (LRU eviction wrapper)** — see §3.5. The `_qoeArnLRU` / `_sweepQoeArnLRU` logic in LVS is ~50 lines of correct but bespoke code. Abstracting it lets WSG adopt the same guard if it ever introduces per-session or per-channel label dimensions.

**Do NOT migrate in Phase 1:** The 101 metric definitions themselves. Backwards-compat during definition migration is the hardest part and should be deferred until the helpers are stable and adopted.

### 3.4 Backwards compatibility

LVS has 60+ metric names used in Grafana dashboards and Prometheus alert rules. Any migration must preserve:
- Exact metric names (underscore format, `sfu_` / `lvs_` / `dcore_` prefixes)
- Label names (case-sensitive)
- `register.metrics()` output — prom-client's text format is the contract for the scrape endpoint

**Strategy:** The stub and helpers can be migrated one at a time. The metric definitions stay in prom-client until you choose to rewrite them. The dcore helpers import cleanly into the existing prom-client-based module — they are not a replacement, they are additions that reduce boilerplate.

When/if dcore adds a prom-client backend, you can do a definition-by-definition lift. The most likely migration path:
1. New metrics (after engine ships) → use the dcore API with prom-client backend
2. Existing high-cardinality metrics (QoE, fan-out) → migrate to dcore `CardinalityGuard` helper
3. Low-cardinality counters/gauges → last, lowest value, do only if you want a fully prom-client-free codebase

### 3.5 Cardinality eviction: engine vs. CardinalityGuard

**Recommendation: `CardinalityGuard` as a separate wrapper, not built into `Histogram`.**

Rationale:
- LRU eviction only makes sense for high-cardinality dimensions (arn, producer_id, consumer_id). Most metrics need no eviction at all.
- The eviction logic calls `.remove(labels)` on the underlying metric — this is a prom-client-specific API. Baking it into `Histogram` would require the engine to always have prom-client.
- A wrapper is composable: `const guard = new CardinalityGuard(histogram, { maxEntries: 50_000, ttlMs: 3_600_000, sweepIntervalMs: 60_000 })` wraps any `Histogram` or `Gauge` and delegates `.observe()` / `.set()` while managing the LRU.
- WSG can adopt `CardinalityGuard` for any future per-session series without changing its registry architecture.

```typescript
const streamJitter = new promClient.Histogram({ name: 'sfu_stream_jitter_seconds', ... });
const guard = new CardinalityGuard(streamJitter, {
  labelKey: 'arn_hash',
  maxEntries: 50_000,
  ttlMs: 60 * 60 * 1000,
  sweepIntervalMs: 60_000,
  onEvict: (key) => {
    streamJitter.remove({ arn_hash: key });
    streamRtt.remove({ arn_hash: key });
  }
});
guard.touch(arnHash(arn)); // keeps the entry alive; schedules eviction on TTL expiry
```

This is cleaner than the current all-in-one `_qoeArnTouch` + `_sweepQoeArnLRU` + inline `histogram.remove` calls spread across three histograms.

---

## 4. Migration Plan

### Phase 1 — Ship utilities to dcore (no breaking changes, no metric migrations)

**Scope:** Add to `distributed-core/src/monitoring/metrics/`:
- `arnHash.ts` — the 8-hex SHA256 helper with 4096-entry cache
- `closedSet.ts` — the closed-set validator factory
- `CardinalityGuard.ts` — LRU eviction wrapper (works with any metric that has a `.remove(labels)` method)
- `buckets.ts` — named bucket preset constants (jitter, rtt, http, dtls, recording, firstMedia, placement, upload, recordingFinalize)

Export all from `distributed-core/metrics` sub-path and from the root `src/index.ts`.

LVS adopts: import `arnHash`, `closedSet`, bucket constants. Swap `_promClientStub.js` for dcore's defensive loader (or keep the stub and just import the helpers — lowest risk path).

WSG: no changes needed in Phase 1.

**Deliverable:** ~400 LOC in dcore; 4 PR-equivalent diffs in LVS to replace inline implementations.

### Phase 2 — CardinalityGuard adoption in LVS

**Scope:** Replace `_qoeArnLRU` / `_sweepQoeArnLRU` / inline `histogram.remove` calls in `src/observability/metrics.js` with a `CardinalityGuard` instance. The three QoE histograms (`streamJitter`, `streamRtt`, `streamPacketsLost`) share one guard keyed by `arn_hash`.

Requires Phase 1 (CardinalityGuard must be in dcore).

**Deliverable:** ~50-line reduction in `metrics.js`. Easier to unit-test (guard is independently testable).

### Phase 3 — dcore prom-client backend (optional, if WSG wants exact histograms)

**Scope:** Add a `PromClientBackend` to `MetricsRegistry` that delegates to prom-client when it's available. The existing `MetricsRegistry` becomes the fallback. `formatPrometheus` output switches to exact bucket accumulation.

This is the most invasive change. Only do it if the interpolation error in WSG's histogram quantiles is a real operational problem — verify first with a `histogram_quantile` accuracy audit against actual traffic.

**Deliverable:** New `MetricsRegistry` constructor option `{ backend: 'prom-client' | 'internal' }`. prom-client as optional peer dep in dcore's `package.json`.

### Phase 4 — Lift LVS metric definitions to dcore API (long-term)

**Scope:** Rewrite LVS metric definitions to use `MetricsEngine` (dcore) instead of bare prom-client constructors. One subsystem at a time: recording metrics first (smallest blast radius), then QoE, then SFU core.

Depends on Phase 3 (prom-client backend) for exact bucket semantics.

**Deliverable:** LVS drops its direct `prom-client` dependency. The `_promClientStub.js` becomes obsolete.

### Phase 5 — platform-api and future consumers adopt dcore/metrics

**Scope:** platform-api, `transcription-worker`, and any new service use `MetricsEngine` from day 0. No prom-client boilerplate.

---

## 5. Risks and Open Questions

**R1 — Histogram interpolation error in WSG is unmeasured.** The dcore formatter approximates bucket counts from quantile anchors. For SLO-grade `histogram_quantile(0.99, ...)` this could be materially inaccurate. Before committing to Phase 3, run a shadow comparison: instrument one WSG histogram with both prom-client and dcore and compare the `/metrics` output under real load.

**R2 — prom-client as dcore peer dep changes the package contract.** dcore is currently zero-dependency for its metrics layer. Adding prom-client (even as optional peer) adds ~40KB and a Node.js-only constraint. If dcore ever targets edge runtimes this matters.

**R3 — `remove(labels)` is prom-client-only.** The `CardinalityGuard` design assumes `metric.remove({key: value})` is available. If dcore's `MetricsRegistry` needs to support the guard without prom-client, it needs its own label-removal API. The current MetricsRegistry Map store has no such mechanism.

**R4 — LVS's 101 metric definitions are backwards-compat load-bearing.** Any rename or label shape change breaks Grafana dashboards and Prometheus alert rules. The migration must be name/label-preserving throughout.

**R5 — `MetricsTracker` and `MetricsExporter` are separate concerns.** Do not conflate the system-health polling layer with the per-request metrics registry. They share the word "metrics" but serve different purposes and should be documented / exported separately.

**Open question 1:** Should `closedSet` also feed `sfu_metric_label_dropped_total`? Currently the counter is LVS-specific. Either make it part of `CardinalityGuard`'s API (a callback) or keep it application-level. Leaning toward callback.

**Open question 2:** Should `arnHash` be a method on `CardinalityGuard` or a standalone utility? Currently it's standalone in LVS; making it a method creates coupling. Keep it standalone.

**Open question 3:** Does WSG need per-session label dimensions (e.g. per-room) that would require LRU eviction? Current WSG pattern avoids this entirely. Investigate before assuming `CardinalityGuard` is needed there.
