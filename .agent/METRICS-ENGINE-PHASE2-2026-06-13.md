# Metrics Engine — Phase 2 Plan (2026-06-13)

## 1. Phase 1 — What Landed

Phase 1 shipped four utilities to `distributed-core/src/monitoring/metrics/` and
re-exported them from the package root: `arnHash` (8-hex SHA-256 with a 4096-entry
LRU cache), `closedSet` (a typed validator factory with `.coerce()`, `.assert()`, and
`.isValid()` methods), `CardinalityGuard` (a sweep-and-LRU eviction wrapper that calls
`onEvict(key)` on TTL expiry or cap overflow), and `BUCKETS` (nine frozen, named
histogram bucket arrays for WebRTC, recording, and HTTP use cases).  LVS adopted all
four in `src/observability/metrics.js`, yielding approximately -50 LOC: `arnHash` is
now a thin delegation wrapper, the QoE sweeper is replaced by a single `CardinalityGuard`
instance (`qoeGuard`), and the three QoE histograms use `BUCKETS.jitter` / `BUCKETS.rtt`
instead of inline arrays.  No metric names or label shapes changed.

---

## 2. Top-3 Phase 2 Candidates

---

### H2-A — `closedSet` adoption across all remaining inline validators in LVS

**One-line description:** Replace the ~20 hand-rolled `new Set([...]); .has(v) ? v : 'unknown'`
guards in `metrics.js` with `closedSet(...).coerce(v)`, and wire the existing
`sfu_metric_label_dropped_total` counter to a shared `onUnknown` callback so every
collapsed value is counted consistently.

**Estimated LOC delta:**
- dcore: 0 new LOC — `closedSet` is already shipped; the only possible addition is an
  optional `onUnknown?: (value: string) => void` option (≤10 LOC) to make the counter
  hookup declarative.
- LVS: approximately -60 LOC net.  Each inline `const _FOO_KINDS = new Set([...])`
  block (8–12 lines including the guard expression in the helper body) collapses to a
  one-liner module-level constant plus a `.coerce()` call.

**What consumers gain:**
- LVS: all 20 label guards become a single mechanical pattern — easier to audit, and
  new metrics start from the right template.
- WSG: already pre-registers closed sets at init; gains nothing immediately, but when
  WSG adds a dynamic label in future it can import the same validator rather than
  inlining a new Set.
- platform-api: has similar patterns in its own metrics file; can adopt the same import
  once it notices it in dcore.

**Risk:**
- No metric names or label values change — `closedSet.coerce()` collapses unknowns to
  the same fallback the inline code used.  The only behavioral difference is the
  `onUnknown` callback, which is additive.
- If the optional `onUnknown` hook is added to dcore's `closedSet` options interface
  this is a backwards-compatible API addition (new optional field).  Zero breaking
  changes.

**Effort tier:** S.  Mechanical find-and-replace across metrics.js; no logic change.
The dcore change (if `onUnknown` is added) is a 10-line diff.

---

### H2-B — `StandardMetric` factory: one call to declare a histogram with guard + preset

**One-line description:** Ship a `createGuardedHistogram(options)` factory to dcore that
wires a prom-client `Histogram`, a named `BUCKETS` preset, a `closedSet` per dynamic
label, and a `CardinalityGuard` in a single constructor call — eliminating the 3-step
boilerplate that every QoE-style histogram currently requires.

**Estimated LOC delta:**
- dcore: +60–90 LOC for the factory function + exported type.  Pure addition; no
  changes to existing exports.
- LVS: -40–60 LOC.  `streamJitter` + `streamRtt` (and any future high-cardinality
  histograms) each drop from ~15 lines of init + guard wiring to ~5 lines.

**Concrete API sketch (for scoping only — not a binding spec):**
```ts
// distributed-core/src/monitoring/metrics/createGuardedHistogram.ts
export function createGuardedHistogram<K extends string>(options: {
  histogram: PromHistogram;          // caller-created prom-client Histogram
  guardKey: string;                  // which label name is the guard key
  bucketPreset?: keyof typeof BUCKETS;
  maxKeys?: number;
  ttlMs?: number;
  sweepIntervalMs?: number;
  onEvict: (key: string) => void;    // still caller-supplied; allows multi-histogram eviction
}): { guard: CardinalityGuard; observe: (labels: Record<string, string>, value: number) => void }
```

The factory returns the `CardinalityGuard` (for test control / manual `stop()`) plus an
`observe()` helper that calls `guard.touch(labels[guardKey])` then
`histogram.labels(...).observe(value)` in one call.

**What consumers gain:**
- LVS: the `qoeGuard` + `observeQoeJitter` + `observeQoeRtt` pattern becomes the
  canonical template.  Any new high-cardinality histogram ships in 5 lines instead of
  25.
- WSG: no immediate win (closed-label pattern; no LRU needed), but if WSG ever
  introduces per-session histograms this factory removes the reinvention tax.
- platform-api: same; especially relevant for per-channel recording SLIs.

**Risk:**
- This is a pure additive export; existing code paths are untouched.
- The `onEvict` callback remains caller-supplied — the factory does not call
  `histogram.remove()` itself.  This keeps the prom-client API dependency in the
  application layer, not in dcore, which is the correct boundary given R2/R3 in the
  design doc.
- No metric name changes; no prom-client dep added to dcore.

**Effort tier:** S–M.  The factory is ~80 LOC including JSDoc.  LVS adoption is
mechanical.  The risk surface is near-zero because it is additive.

---

### H2-C — Prometheus middleware helper (`dcore.metricsMiddleware()`)

**One-line description:** Ship an Express middleware factory to dcore that exposes a
`/metrics` (or configurable path) endpoint with correct `Content-Type`,
`node_id` default label injection, and optional hot-reload of default labels —
so LVS, WSG, and platform-api stop hand-rolling this three separate ways.

**Estimated LOC delta:**
- dcore: +50–80 LOC for the factory.  Depends on prom-client being available (the
  factory is prom-client-aware but the rest of dcore is not).
- LVS: -20 LOC in `src/app.js` (the `/api/metrics` route handler + `Content-Type`
  negotiation boilerplate).
- WSG: similar -15–20 LOC in its `renderPrometheusText` / `/internal/metrics` route.
- platform-api: similar; currently hand-rolls its own metrics endpoint.

**Concrete API sketch:**
```ts
// dcore
export function metricsMiddleware(options: {
  registry: PromRegistry | MetricsRegistry;  // accept either backend
  path?: string;                              // default '/metrics'
  defaultLabels?: Record<string, string>;    // merged into registry at first call
}): express.RequestHandler
```

**What consumers gain:**
- All three services get the correct `Content-Type: text/plain; version=0.0.4`
  header without copy-paste.  A future OpenMetrics (text/openmetrics-text 1.0.0)
  format switch is a one-line dcore change instead of three separate PRs.
- The `node_id` default label is injected uniformly; no risk of one service
  forgetting to call `register.setDefaultLabels(...)`.

**Risk:**
- Medium.  This is the first dcore export that directly imports from Express or
  prom-client.  If dcore gains non-Node or non-Express consumers this is a friction
  point.  Mitigate by making both deps optional: the factory throws at runtime (not at
  import) if neither is available.
- Does not change any metric name or label.  The only observable effect is that
  `/metrics` responses become byte-for-byte identical across services (currently LVS
  uses `register.metrics()` which prom-client produces; WSG uses
  `formatPrometheus(registry.getSnapshot())` which dcore produces — different formats).
  WSG staying on dcore's format is acceptable for now; the middleware for WSG can wrap
  the dcore formatter instead of prom-client.
- The WSG adoption would expose the format divergence (dcore interpolated vs. prom-client
  exact) more visibly.  This is a positive forcing function to address R1 from the design
  doc, but it is additional scope.

**Effort tier:** M.  The middleware itself is small, but the per-repo adoption (wiring
new route, removing old route, updating integration tests) adds surface area.

---

## 3. Recommended Ordering + Sequencing Rationale

**Ship in this order: H2-A → H2-B → H2-C**

**H2-A first** because it is pure mechanical cleanup with zero risk and delivers the most
LOC reduction for the least effort.  It also forces a close re-read of every inline validator
in `metrics.js`, which often surfaces inconsistencies (e.g., one helper using `'other'` as
fallback, another using `'unknown'`) that should be reconciled before the pattern is baked
into a factory.  If the `onUnknown` callback is added to `closedSet`, that is a ≤10-line
dcore change that can ship in the same commit.

**H2-B second** because it depends on H2-A having established the canonical `closedSet.coerce()`
pattern everywhere — the factory's `observe()` helper will call `coerce()` internally,
so any validator inconsistencies surfaced by H2-A should be resolved first.  H2-B is
also self-contained (additive export, no changes to existing call sites unless you choose
to refactor `qoeGuard` to use it) and can be validated by the existing QoE unit tests.

**H2-C last** because it is the only candidate that touches Express routing (a shared
ingress concern), has cross-repo adoption scope (LVS + WSG + platform-api must all adopt
before the middleware is worth the abstraction weight), and exposes the format-divergence
question between prom-client exact and dcore interpolated histograms.  It is the right
end-state but premature to ship before the lower-risk items stabilize.

The sequence keeps each step self-contained: H2-A compiles and passes tests on its own,
H2-B requires only H2-A's validation cleanup, H2-C can be deferred without blocking
anything.

---

## 4. Open Questions for Operator

**Q1 — `closedSet` `onUnknown` hook:** Should the dcore `closedSet` API gain an optional
`onUnknown?: (raw: string) => void` callback so `metricLabelDropped` can be incremented
declaratively from the validator, or should `metrics.js` keep the counter bump in the
application-layer helper body?  The hook is more testable; the inline approach keeps dcore
unaware of specific counter names.  Leaning toward keeping it application-layer, but worth
an explicit decision before H2-A lands.

**Q2 — `createGuardedHistogram` scope boundary:** Should the factory accept a raw
prom-client Histogram (caller creates it) or should it also create the Histogram (caller
passes a descriptor)?  Caller-creates is lower-risk and avoids dcore needing to know
prom-client constructor options; descriptor-style is more ergonomic but couples dcore to
prom-client's API shape more tightly.

**Q3 — H2-C format divergence:** Before scoping the middleware, should we run the R1
audit from the design doc (shadow-instrument one WSG histogram with both prom-client and
dcore, compare `histogram_quantile` output under real load)?  The audit would clarify
whether WSG's current interpolated format is operationally acceptable or whether H2-C
needs to include a WSG prom-client migration as a dependency.

**Q4 — Missing `BUCKETS` entries:** `metrics.js` still has two bucket arrays not in
`BUCKETS`: the `sfu_recording_rtp_gap_ms` histogram uses `[10, 25, 50, 100, 250, 500,
1000, 2500, 10000]` (milliseconds, not seconds — different unit), and
`sfu_producer_state_patch_duration_seconds` uses
`[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2]`.  Should these be added to
`BUCKETS` as `BUCKETS.rtpGapMs` and `BUCKETS.fastRpc`, or kept inline because they are
too narrow-domain to generalize?
