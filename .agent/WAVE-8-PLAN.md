# Wave 8 Plan

**Status:** Proposed
**Date:** 2026-06-13
**Synthesized from:** Wave 7 plan deferrals + Wave 7 audit files + lessons-learned.

---

## TL;DR

Wave 7 shipped 15 production-hardening, observability, and scale streams in two
days. What's left is the *infrastructure-touching* tier the Wave 7 synthesis
explicitly carved out: OTLP/Jaeger tracing, per-ARN QoE histograms, Redis HA,
recording crash recovery, SWIM detector validation at scale, and four T2-tier
scale walls that today have low cardinality but trend toward production failure
at 10K-channel scale. None of these are 30-minute fixes; most are 1-2 day jobs.
Wave 8 picks the four highest-leverage and ships them as named streams.

---

## What's IN Wave 8 (4 themes, 12 streams)

### Theme 1 — Cardinality-safe Scale Walls (4 small wins)

Quick wins from the Wave 7 scale audit T2-1 through T2-4. Pure code, no infra.

#### Stream 8.1 — channelStore.list() bucket index (T2-1)
Mirror the `peer-load` bucket pattern shipped Wave 7. Replace the `KEYS channel:owner:*` scan in `src/storage/channelStore.js` with a dual-write bucket index, then flip to read from the bucket. **Acceptance:** at 10K channels, `channelStore.list()` blocks Redis < 5ms p95.

#### Stream 8.2 — TapManager KEYS scan (T2-2)
Same pattern in `src/taps/TapManager.js`. **Acceptance:** `tapManager.list()` blocks Redis < 5ms p95 at 1K active taps.

#### Stream 8.3 — StreamEventsHub _arnSeq eviction (T2-3)
The per-arn sequence counter Map grows unbounded. Add an event-driven eviction triggered by `RoomMembership` "room empty" signal, plus a sweeper backstop. **Acceptance:** at 100K lifetime channels, `_arnSeq.size` <= active channel count.

#### Stream 8.4 — MeshPipeManager outer-map cleanup (T2-4)
The outer map keyed by remote nodeId leaks when a peer leaves before pipes drain. Wire `member:left` event to call `teardownPipesForNode(nodeId)`. **Acceptance:** after 100 pod churns, no orphan entries in the outer map.

---

### Theme 2 — Per-ARN QoE Observability

The "30s MTTR vs 15min" dashboard from the Wave 7 synthesis. Two streams.

#### Stream 8.5 — Per-ARN QoE histogram migration
Convert `sfu_stream_jitter_seconds`, `sfu_stream_rtt_seconds`, `sfu_stream_packets_lost_total` from Gauges to Histograms with `arn_hash` label. Bucket boundaries:
- jitter: `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25]`
- rtt:    `[0.025, 0.05, 0.1, 0.2, 0.5, 1.0]`
- loss:   counter with `arn_hash` label (already exists; just confirm label is present)

**Cardinality math:** 10K arns × 6 buckets × 3 metrics × 5 pods = ~900K series cluster-wide. Above the comfortable Prometheus ceiling. **Mitigation:** sample only arns with >0 viewers in the last 5 min; LRU-evict arn_hash labels older than 1 hour. Net: ~50K live series.

#### Stream 8.6 — Per-ARN User QoE dashboard
Templated by `arn_hash`. Panels: viewer RTT p50/p95/p99, jitter p95, loss %, first-media latency (publisher vs subscriber), consumer-wiring skew, channel-ready flag history. Ship as `k8s/grafana-dashboards/per-arn-qoe.json`.

---

### Theme 3 — Recording + Redis Production Maturity

The Wave 7 plan deferred these for operator sign-off. Worth shipping if user gives the go-ahead per stream.

#### Stream 8.7 — Recording crash recovery (Redis-persisted active sessions)
On every recording start, write `recording:active:<sessionId>` with `{ podNodeId, arn, startedAt, leaseUntil }` to Redis with 30s TTL. The pod refreshes the lease every 10s. On pod death, a sibling pod's `recoverOrphanedRecordings()` sweeper sees expired leases, claims them, opens the partial output, finalizes from where it left off (or marks as `failed:incomplete`). **Acceptance:** force-delete a pod mid-recording → another pod's recording reaches `state=finalized` (or `state=failed:incomplete` with operator-actionable error) within 60s.

#### Stream 8.8 — Redis HA (Sentinel) wiring (OPERATOR SIGN-OFF NEEDED)
Update LVS Redis client to use Sentinel-aware connection (read endpoint + master discovery). Ship as a flag-gated path: `REDIS_HA_MODE=sentinel|standalone` (default `standalone`). Tests against a 3-node Sentinel test harness in `test/redis-ha-failover.test.js`. **Acceptance:** kill the Redis master pod → LVS reconnects to the new master within 10s, no data plane drops.

**NOT in scope:** the actual Sentinel deployment YAML (`k8s/redis-sentinel.yaml`) — that's a separate operator-owned PR per constitution's IaC ban.

---

### Theme 4 — Distributed Tracing + dcore Deferred

#### Stream 8.9 — OTLP wiring for WHIP → mesh-pipe → WHEP
Add `@opentelemetry/sdk-node` + `@opentelemetry/exporter-trace-otlp-http`. Spans on:
- WHIP handler entry → produce
- mesh-pipe fanout (per remote peer)
- WHEP handler entry → consume
- 307 redirects (placement decisions)

Propagate `traceparent` via the existing header threading. Sampler: head-based at 1% in prod, 100% on requests carrying `x-trace-sample: 1`. **Acceptance:** a single hangout-join WHEP renders one connected trace spanning publisher + viewer pods in Tempo/Jaeger.

**Backend:** target Tempo (Grafana stack alignment). Deploy as a hub task; LVS just exports OTLP/HTTP to `http://tempo.observability.svc:4318`.

#### Stream 8.10 — SWIM at scale validation
Un-skip the 4 `swim-failure-detection.integration.test.ts` integration tests (the F-SWIM #98 follow-up). Build a 20-node in-process harness in `~/Projects/distributed-core/bench/swim-convergence.bench.ts`. Kill 1 node, measure detection time. **Acceptance:** at N=20, detection p95 ≤ `suspicionTimeoutMs * 1.5`. This unblocks the production flip of `DCORE_FAILURE_PROTOCOL=swim`.

#### Stream 8.11 — F1 redesign cluster validation at 5+ pods
Reopen the F1 redesign with cluster-side load testing. The Wave 6 F1 unit tests passed but cluster behavior at 5+ pods has a known regression (task #99 reopened the harness suspicion). Build an explicit 5-pod harness scenario in `scripts/f1-cluster-bench.js`. **Acceptance:** F1 redesign passes the same scenarios as the legacy pubsub at 5 pods on the EKS cluster.

---

### Theme 5 — Cleanup + Test Hygiene (1 stream)

#### Stream 8.12 — Pre-existing test failure triage
The 6 known fails: `quota-enforcer`, `quotaMiddleware`, `chatBans`, `worker-pool`, `self-healing`, `worker-restart`. Plus the post-Wave-7 newcomers: `admin-cleanup`, `disconnect-session`. Triage each:
- Real bug → fix
- Stale test → update
- Truly orphaned → delete

**Acceptance:** `npm test` shows zero failures (excluding any agreed `.skip` cases).

---

## What's NOT in Wave 8

Cut explicitly to keep scope shippable.

- **HPA / autoscaler wiring** — constitution-banned IaC change. Hub task with operator sign-off.
- **AWS X-Ray exporter** — Tempo is the target; X-Ray multi-exporter wait for Wave 9.
- **lvs-client React hooks library** — not a Wave 8 priority; the SDK shipped enough features in Wave 7.
- **Stage APIs control plane** (`CreateStage`, `GetStage`, `StopStage`, `JoinStage`) — substantial new surface, hub task.
- **Multi-tenancy** — explicit per-tenant rate limits + isolation. P1 from prod-hardening audit, but huge scope. Wave 9 with operator sign-off.

---

## Sequencing

**Layer A — pure parallel, 4 small wins (4 agents, ~1 hour):**
- 8.1 channelStore bucket index
- 8.2 TapManager bucket index
- 8.3 _arnSeq eviction
- 8.4 MeshPipeManager outer-map cleanup

**Layer B — per-ARN observability (2 agents, ~3 hours):**
- 8.5 histogram migration (with cardinality eviction)
- 8.6 dashboard JSON

**Layer C — production maturity (2 agents, requires operator sign-off):**
- 8.7 recording crash recovery
- 8.8 Redis HA wiring (flag-gated)

**Layer D — tracing + dcore (3 agents, ~5 hours):**
- 8.9 OTLP wiring
- 8.10 SWIM scale validation
- 8.11 F1 cluster validation

**Layer E — hygiene (1 agent, ~1 hour):**
- 8.12 test triage

Total: 12 streams. Layers A + E can ship without operator input. Layer C needs sign-off. Layer D requires a Tempo backend to validate end-to-end (could ship the wiring blind and validate later).

---

## Acceptance for Wave 8 completion

1. All 4 T2-tier scale walls have bucket-index/event-driven cleanup.
2. Per-ARN QoE dashboard exists and renders with live data on at least one channel.
3. Recording crash recovery: forcefully killed pod's recording finalizes (or fails cleanly) within 60s on a sibling pod.
4. OTLP traces visible in Tempo for a single hangout-join request.
5. SWIM detector passes 20-node convergence within `suspicionTimeoutMs * 1.5`.
6. F1 cluster harness passes at 5 pods (closing #99).
7. `npm test` reports zero failures.

---

## Synthesis Notes

Wave 7's pattern — small scoped streams + parallel agents + file-boundary
discipline — works for sub-200-LOC changes. Wave 8 streams are bigger
(crash recovery alone is ~500 LOC). The right pattern for those is
**single-agent-per-stream with longer watchdog budgets**, not 5-agent fanout.

The OTLP and Redis HA streams probably need an operator-in-the-loop checkpoint:
choosing a Tempo deployment topology, choosing a Sentinel quorum size. Don't
fan out before those decisions land.

The test-hygiene stream is the lowest-risk, highest-cleanliness win. Worth
sneaking into the same session as Layer A so the next Wave 7-style fanout
doesn't keep dragging the "8 pre-existing fails" tail.
