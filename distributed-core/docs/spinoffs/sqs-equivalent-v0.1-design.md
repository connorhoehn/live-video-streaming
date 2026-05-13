# SQS-equivalent v0.1 — design doc

**Date:** 2026-04-30
**Author:** distributed-core agent (closes hub#68)
**Status:** Design draft — operator decision points unresolved.
**Builds on:** Hub#47 LOC estimate (handoff #32). The estimate said
  ~11–14k LOC total / ~4–5.7k net-new for an SQS-equivalent,
  highest-reuse target of the three spinoffs. This doc goes deeper:
  actual API, storage layout, tenancy, phasing.

The "user" of this design is the **operator deciding whether to spin
this off**, not an end-customer. Read the operator-decision-points
section at the end if you only have time for one.

## 1. Scope

Build a **standalone, single-region message-queue service** that takes
the lib-expansion-3 toolkit (`src/messaging/queue/`) and a wire
adapter and runs as its own service.

What SQS itself is, for grounding:
- HTTP request/response API (no persistent connections from clients).
- Queues are flat objects under an account; each queue has a name +
  config (visibility timeout, retention, delay, DLQ target, etc.).
- Standard queues: at-least-once, best-effort ordering.
- FIFO queues: exact-once, strict per-`MessageGroupId` ordering.
- Long polling on receive (up to 20s).
- Per-message visibility timeout (workers refresh while processing).
- Dead-letter queues with redrive.
- Multi-region — per-region queues, no built-in cross-region replication.
- Auth: AWS SigV4 + IAM policies.

The v0.1 deliverable is **less than that**, deliberately. Section 7
draws the line.

## 2. Wire-protocol posture — RECOMMENDATION: greenfield REST/JSON

**Two paths:**

### Path A — SQS HTTP/XML compat (boto3 lift-and-shift)

Match the SQS API verb-for-verb, including the legacy XML
request/response format. Existing AWS SDK clients (boto3, AWS SDK for
Java/Go/JS) just-work via `endpoint_url=https://your-host`.

- **Pro:** Massive client-ecosystem leverage. Migration story is
  literally "change your endpoint URL." Every existing SQS-using app
  is a candidate consumer.
- **Pro:** Defensible product positioning ("self-hosted SQS without
  the AWS bill").
- **Con:** SQS API is genuinely sprawling — `SendMessageBatch`,
  `ChangeMessageVisibilityBatch`, `ListQueueTags`, attribute
  filtering, message attributes, the `MessageSystemAttribute` /
  `MessageAttribute` distinction, error codes that exactly match
  AWS's. ~30% more LOC vs greenfield.
- **Con:** XML wire format is a tax. AWS itself is migrating to JSON
  (`AWSJSON1.0` protocol option) but boto3 defaults to query-string +
  XML.
- **Con:** SigV4 implementation (~500 LOC) is required for client compat.

### Path B — Greenfield REST/JSON (RECOMMENDED for v0.1)

Pick a clean REST/JSON shape: `POST /queues/:queueName/messages`,
`GET /queues/:queueName/messages?wait=20s&max=10`, etc. JSON
request/response. Simple bearer-token auth.

- **Pro:** ~30% less LOC. Faster to v0.1.
- **Pro:** SigV4 + IAM-equivalent are deferrable to v0.2+. Bearer
  tokens cover the SaaS-y path until a real customer asks for IAM.
- **Pro:** Avoids replicating SQS's accumulated quirks (the
  `WaitTimeSeconds` cap of 20s is arbitrary; we can pick our own).
- **Con:** No client ecosystem. Each consumer writes a thin SDK.
- **Con:** No "lift-and-shift from AWS" story.
- **Con:** Path-A compat could be added later as a *separate adapter*
  layered on the greenfield core (~1k LOC); this preserves the option.

**RECOMMENDATION: Path B for v0.1. Path A as a v0.2+ adapter.** The
core implementation work (queue state, persistence, DLQ, delays,
quotas) is identical between the two; only the wire adapter changes.
Building greenfield first means we ship the hard parts faster, then
add SQS compat on top when a migration customer surfaces.

## 3. Public API surface — greenfield REST/JSON

All routes are versioned under `/v1`. Authentication via
`Authorization: Bearer <token>` header (see §6 Auth).

### 3.1 Queue management

| Verb | Path | Body | Returns |
|---|---|---|---|
| POST | `/v1/queues` | `{name, config?}` | `{queueArn, name, createdAt}` |
| GET | `/v1/queues` | — | `{queues: [{name, queueArn, depth, createdAt}]}` |
| GET | `/v1/queues/:name` | — | `{name, queueArn, config, depth, inflight, dlq?}` |
| PATCH | `/v1/queues/:name` | `{config: {...}}` | `{queueArn, config}` |
| DELETE | `/v1/queues/:name` | `?drain=true&waitMs=30000` | `{deleted: bool}` |

Where `config` is:

```json
{
  "visibilityTimeoutMs":   30000,
  "retentionMs":           345600000,
  "maxReceiveCount":       10,
  "deadLetterQueueName":   "orders-dlq",
  "maxMessageBytes":       262144,
  "delayDefaultMs":        0,
  "paused":                false,
  "fifo":                  false,
  "tags":                  {"team": "orders"}
}
```

Maps directly onto T15 `QueueConfig` (`src/messaging/queue/QueueAdmin.ts`).

### 3.2 Message I/O

| Verb | Path | Body | Returns |
|---|---|---|---|
| POST | `/v1/queues/:name/messages` | `{body, attributes?, delayMs?, dedupKey?, groupId?}` | `{messageId, sequenceNumber}` |
| POST | `/v1/queues/:name/messages:batch` | `{messages: [{...}]}` (≤ 10) | `{accepted, rejected: [{index, reason}]}` |
| GET | `/v1/queues/:name/messages` | `?max=10&waitMs=20000&visibilityMs=30000` | `{messages: [{messageId, body, attributes, attemptCount, leaseToken, leaseExpiresAtMs}]}` |
| DELETE | `/v1/queues/:name/messages/:leaseToken` | — | `{deleted: bool}` |
| PATCH | `/v1/queues/:name/messages/:leaseToken` | `{visibilityMs}` | `{leaseExpiresAtMs}` |
| POST | `/v1/queues/:name/messages:negack` | `{leaseTokens: [...], retry?: bool}` | `{nacked, dropped}` |

The `leaseToken` is an opaque server-issued string; clients use it for
ack/nack/visibility-extend without needing the `messageId`. This
mirrors SQS's `ReceiptHandle`.

`attemptCount`, `attributes`, `messageId` come from T1 `Envelope<T>`
(`src/messaging/envelope/Envelope.ts`).

`groupId` only matters when the queue's `fifo: true`. Standard queues
ignore it.

`dedupKey` plumbs into T2 `DedupStore` (`src/messaging/queue/DedupStore.ts`),
window = `min(retentionMs, 5 minutes)`.

### 3.3 DLQ ops (T9 underneath)

| Verb | Path | Body | Returns |
|---|---|---|---|
| GET | `/v1/queues/:name/dlq` | `?cursor=...&max=...&filterKind=regex` | `{entries: [...], nextCursor?}` |
| POST | `/v1/queues/:name/dlq:redrive` | `{ids?: [...], filterKind?: regex, max?: number, targetQueue?: string}` | `{redrivenCount, dropped}` |
| DELETE | `/v1/queues/:name/dlq` | `?ids=...&filterKind=regex` | `{purgedCount}` |

Maps to `InMemoryDeadLetterQueue` ops directly.

### 3.4 Operator / observability

| Verb | Path | Body | Returns |
|---|---|---|---|
| GET | `/v1/queues/:name:summary` | — | `{pending, inflight, failed, oldestPendingAgeMs}` (T13 `QueueSummary`) |
| GET | `/v1/queues/:name:stuck` | `?thresholdMs=300000` | `{leases: [{leaseToken, age, attemptCount}]}` (T13 stuck-leases) |
| GET | `/v1/queues/:name:peek` | `?max=100&offset=0` | `{messages: [...]}` (read-only — does NOT lease) |
| POST | `/v1/queues/:name:pause` | `{reason?, untilMs?}` | `{paused: true, untilMs?}` |
| POST | `/v1/queues/:name:resume` | — | `{paused: false}` |
| POST | `/v1/queues/:name:drain` | `{waitMs?, kind?}` | `{drained: bool, remaining}` |
| GET | `/metrics` | — | Prometheus text format (`dc_queue_*`) |

### 3.5 Out-of-scope endpoints (defer to v0.2+)

- Tagging (`PUT /v1/queues/:name/tags`) — optional / can be inline in PATCH config for v0.1.
- Permissions (`POST /v1/queues/:name/permissions`) — IAM-equivalent comes with auth in v0.2.
- Per-account list-with-prefix — v0.1 is single-tenant, no namespacing.
- Cross-region replication endpoints — v0.2+ if at all.
- SQS-compat XML/SigV4 paths — Path A material.

## 4. Storage shape

### 4.1 Layout choice — RECOMMENDATION: per-queue T-primitive composition over a shared LSM

Three options were considered:

**Option (a):** Per-queue WAL. Each queue is its own append-only file.
- ✅ Simple ops (one file per queue).
- ❌ Scales poorly past ~10k queues (file-handle pressure, FS metadata
  overhead).
- ❌ No shared compaction.

**Option (b):** Single shared LSM with per-queue prefixes.
- ✅ Bounded file-handle count.
- ✅ Reuses the existing LSM (`src/persistence/kv/lsm/`, ~1.4k LOC).
- ❌ Per-queue tail latency competes for shared compaction.
- ❌ Inflight + pending must be modeled as KV records, which forces
  more code than a pure-tail layout.

**Option (c) — RECOMMENDED:** Per-queue T-primitive composition,
materialized over a shared persistent KV. Each queue gets:
- `T3 BatchedQueue<T,L>` for pending + inflight + completed state.
- `T4 DelayedStore<T>` for `delayUntilMs > now` work.
- `T9 DeadLetterQueue<T>` for the DLQ tail.
- `T2 DedupStore` for FIFO dedup window (or `null` for standard queues).
- `T11 InflightTracker` + `T10 InMemoryPauseControl` for ops.
- `T13 InMemoryQueueInspector` for read-only operator views.
- `T14 InMemoryQuotaManager` for per-tenant caps (v0.2+ — single
  shared instance for v0.1).

The composition is per-queue but the *underlying* storage is one
`KVStore` instance shared across queues, keyed
`{queueName}:{record-type}:{id}`. Compaction policies (TimeWindow,
SizeTiered) work uniformly. Crash recovery replays the WAL once and
hydrates every queue's in-memory state.

Why (c): all the T-primitives already exist as in-memory references.
We're literally swapping `Map<id, X>` backings for `KVStore<key, X>`
backings. Most of the v0.1 work is the swap-in adapter, not new
algorithm.

**LOC impact:** Option (c) needs ~400-600 LOC of "T-primitive ↔
KVStore" adapter code, the smallest of the three. Option (a) was
~1.5k LOC; option (b) was ~2k LOC.

### 4.2 Crash recovery

On boot:
1. Open the `KVStore` (LSM under the hood).
2. Replay the WAL into the LSM (existing `WALReader` path; H8a/H9a
   fixes already shipped for tail-drop + rotation race).
3. For each queue prefix, instantiate the matching T-primitives and
   hydrate from the KV iteration.
4. Resume request handling.

### 4.3 Retention enforcement

Per-message retention is enforced by a single sweep tick over the
`KVStore` (one per queue or one global). Works similarly to
`DelayedSweeper` but for retention rather than delivery.

`v0.9 U1 TTLStore` (`src/persistence/ttl/`) gives us the per-key TTL
primitive — wire it to the queue's pending/inflight/DLQ records. ~80
LOC of glue.

### 4.4 Visibility-timeout enforcement

Existing `T11 InflightTracker` plus a sweep tick that reads
`leaseExpiresAtMs` and re-leases expired entries. Mirror the pattern
in `docs/patterns/job-queue.md` §"Visibility timeout sweeper" — the
existing recipe is the v0.1 implementation.

## 5. Multi-tenant model — RECOMMENDATION: SQS-flat for v0.1

Two choices considered:

### Pulsar-style: tenant → namespace → queue

`/v1/tenants/{tenant}/namespaces/{ns}/queues/{name}/messages`

- ✅ Cleaner multi-tenant story (per-tenant quota, ACL, observability).
- ✅ Aligns with Apache Pulsar; familiar pattern for multi-tenant
  operators.
- ❌ Adds path-segment overhead in every endpoint.
- ❌ Forces tenant model into v0.1 even when the operator doesn't have
  multi-tenant customers yet.

### SQS-flat: account → queue (RECOMMENDED for v0.1)

`/v1/queues/{name}/messages`

- ✅ Simpler v0.1 — no namespace concept until needed.
- ✅ Closer to actual SQS shape, eases future Path-A compat.
- ✅ Multi-tenant can layer on later (v0.2) by introducing
  `Authorization` token → tenant-scope mapping at the auth layer; the
  URL stays flat.
- ❌ Requires a path migration if Pulsar-style is later wanted (call
  v0.2 `/v2/...` if so).

**RECOMMENDATION: SQS-flat for v0.1.** Defer multi-tenant to v0.2+.
When it arrives, scope tenancy via the auth token rather than via the
URL — `Authorization: Bearer t-tenant-acme-...` resolves to a tenant
that's silently injected into queue lookup keys
(`{tenantId}:{queueName}:{record}` instead of `{queueName}:{record}`).

T14 `QuotaManager` is already per-identity; this aligns naturally.

## 6. Authentication — RECOMMENDATION: bearer token for v0.1

For v0.1: `Authorization: Bearer <opaque-token>`. Tokens map to a
single principal (single-tenant). Service can be deployed with a
shared secret for SaaS-shaped or a per-deployment secret for
self-hosted.

For v0.2+: pluggable auth backends (one of):
- IAM-equivalent (per-action policies; pairs with multi-tenant).
- AWS SigV4 emulation (required for Path-A compat).
- mTLS for machine-to-machine.

v0.1 deliberately punts. **The decision to invest in IAM /
permissions is gated on v0.1 traction.**

## 7. HA / replication

### 7.1 Single-node v0.1 — RECOMMENDATION

Run as one process. Persistent storage via the existing WAL + LSM
(both production-tested by gateway's pipeline persistence). Crash
recovery via WAL replay.

### 7.2 Multi-node v0.2+ via Raft

When the operator wants HA / blast-radius isolation, we already have
the path:
- Wrap each queue's state machine in a `RaftStateMachineBase`
  (`src/cluster/raft/state/`, 535 LOC).
- Cluster of N nodes runs Raft per-queue OR one Raft for all queues
  (operator picks).
- Reuses `T6 ConsumerGroupStateMachine` pattern as a template — the
  same shape (state machine + four command types + apply path) carries
  over.

Per-queue Raft is more flexible (independent failure domains,
independent rebalance) but multiplies Raft-group count with queue
count (10k queues = 10k groups). Single Raft is simpler but couples
all queues to one consensus latency / failure mode.

**LOC impact for v0.2 HA:** ~1.5-2k LOC for the per-queue
state-machine wrapping + leader-aware request routing. Out of scope
for v0.1.

## 8. Phasing — concrete v0.1 deliverables

The v0.1 line draws here:

| Deliverable | LOC est. | Acceptance |
|---|---|---|
| **D1. HTTP server skeleton + auth** | 600–800 | Listens on port; bearer-token auth middleware; JSON request/response; OpenAPI spec doc; readiness/liveness probes; structured logs via existing logger |
| **D2. Standard queue CRUD + Send/Receive/Delete/ChangeVisibility** | 1,000–1,200 | `POST /v1/queues`, `GET/PATCH/DELETE`, plus full message I/O. T1+T3+T11 wired. Persistent via KVStore. Long polling via T5+blockingReceive. SendMessageBatch (≤10). |
| **D3. Visibility timeout + retention sweepers** | 300–400 | Background ticks reclaim expired leases + drop expired messages. T11 + T9 + TTL composed. Idempotent start/stop. |
| **D4. DLQ + redrive endpoints** | 400–500 | T9 wired; DLQ ops endpoints; max-receive-count enforcement; retention on DLQ entries. |
| **D5. Operator endpoints + Prometheus `/metrics`** | 400–500 | T10 pause/resume, T11 drain, T13 inspector summary/peek/stuck. T12 metrics surface as `/metrics` text format via `formatPrometheus(registry.getSnapshot())`. |
| **Tests (unit + integration)** | ~2,000 | Mocha/Jest suite; integration tests against a running instance. |
| **Docs + CLI shim** | 500 | README, OpenAPI spec, basic Node SDK stub (~150 LOC) for Node consumers. |
| **Total v0.1** | **~4,200–5,400 LOC + ~2k tests** | A self-hosted, single-node, single-tenant standard-queue service. |

Out of v0.1, in v0.2+:
- FIFO queues (T2 dedup + per-MessageGroupId ordering enforcement, ~400 LOC).
- Multi-tenant (account / tenant model, ~1k LOC).
- HA via Raft (~1.5–2k LOC).
- SigV4 + IAM-equivalent (~500–1k LOC).
- SQS HTTP/XML wire compat as a separate adapter (~1k LOC).
- CloudWatch-shape metrics export (vs Prom; ~300 LOC).

This matches the LOC estimate from handoff #32:
- v0.1 (above): ~4–5.5k LOC.
- v0.2+ deferrals: ~4–7k LOC.
- Cumulative ~9–11k LOC core/library + ~2k ops/docs/examples = the
  ~11–14k total estimated.

## 9. Deferral list (explicit non-goals for v0.1)

- **SQS HTTP/XML compat.** Path-A explicitly deferred. Greenfield
  REST/JSON only. Path-A as a v0.2 adapter when a migration customer
  surfaces.
- **FIFO queues.** Standard-only for v0.1. T2 + group-ordering
  enforcement is ~400 LOC and worth building as a single coherent
  v0.2 deliverable, not bolt-on.
- **Multi-tenant.** Single-token auth in v0.1. Multi-tenant scope via
  auth token only in v0.2+.
- **Multi-region / cross-DC replication.** Out of scope until a
  customer asks. We have `cluster/replication/CrossDCReplicator`
  available when the time comes.
- **SigV4 / IAM-equivalent.** Bearer tokens only.
- **Tags / Permissions endpoints.** Tags can fold into config in v0.1;
  permissions wait for IAM-equivalent.
- **CloudWatch-shape metrics export.** Prom-only. CloudWatch shape
  is a 1:1 rename; ~300 LOC of adapter when needed.

## 10. Risk register

### R1. WAL durability under power-loss — LOW (mitigated)

Both H8a (silent tail-drop on corrupted segment) and H9a (concurrent-
append rotation race) shipped fixes pre-v0.12.0. WAL emits
`'corruption'` events on torn-segment boundary; appends are
serialized through an internal queue so the rotation gate is
race-free. v0.1 inherits these fixes.

**Residual risk:** the audit's M-tier items (M1–M10) in
`docs/audits/2026-04-30-v0.3.3.md` §9 are still queued; review them
before v0.1 cuts to confirm none touch the WAL critical path.

### R2. Compaction starves request path — MEDIUM (mitigated)

LSM compaction can spike I/O. For a queue service where p99 receive
latency matters, this is a real concern.

**Mitigations available:**
- Existing compaction policies (TimeWindow + SizeTiered, ~1.9k LOC)
  let the operator pick a less aggressive cadence.
- Operator can throttle compaction concurrency.
- Per-queue isolation in storage layout (§4.1 option c) means
  compaction across queues doesn't fight on one tail.

**Residual risk:** until a real load test runs, the actual p99 impact
is unknown. Add to v0.1 acceptance: 1k msg/sec/queue smoke test with
p99 < 50ms.

### R3. KVStore key explosion at high queue count — MEDIUM

Per-queue keys multiply with queue count. 10k queues × 1k average
pending msgs = 10M keys. LSM can handle this but compaction time
grows linearly.

**Mitigations:**
- v0.1 is single-tenant; queue-count caps at the operator's discretion.
- Document that per-deployment queue count > 10k requires HA / sharding
  (defer to v0.2+).

### R4. T-primitive surface lock-in — LOW

We're publicly committing the T-primitive shapes as the SQS impl
backbone. Future T-primitive evolution (e.g. T6 hardening from hub#67
audit — F1/F2/F3) would require coordinated SQS-side updates.

**Mitigation:** SQS service depends on a *pinned* version of
distributed-core. Major refactors are coordinated as planned releases,
not silent updates.

## 11. Operator decision points

These are the questions to resolve **before** a v0.1 implementation
starts. Each is a real choice with no obvious-correct answer.

### Q1. Wire-protocol posture: greenfield REST/JSON (RECOMMENDED) vs SQS HTTP/XML compat (Path-A first)?

If Path-A first, the LOC estimate goes from ~5k to ~6.5k for v0.1 and
SigV4 must be in v0.1 (not deferred). Path-A also forces XML
serialization throughout.

### Q2. Storage layout: per-queue T-primitive composition over shared KVStore (RECOMMENDED) vs per-queue WAL or shared LSM with prefixes?

Layout choice affects v0.1 LOC by ~500–1k depending on selection.
Recommendation reuses the most existing code.

### Q3. Multi-tenant in v0.1 (Pulsar-style) or defer (SQS-flat, RECOMMENDED)?

Defer adds a v0.2 migration cost (URL versioning) but speeds v0.1.
Including in v0.1 adds ~1k LOC.

### Q4. v0.1 single-node only (RECOMMENDED) or HA from day 1?

HA adds ~1.5-2k LOC and complexity (Raft per-queue or single Raft for
all queues — itself a sub-decision). Single-node v0.1 + v0.2 HA is
the recommendation; 90% of v0.1 customers are dev / single-instance
SaaS-shaped.

### Q5. Prometheus metrics only (RECOMMENDED) or also CloudWatch-shape from day 1?

CloudWatch-shape is ~300 LOC of adapter and zero functional
difference. Defer unless an AWS-migration customer is the target.

### Q6. CLI / SDK in v0.1 or only HTTP API?

The estimate above includes a Node SDK stub (~150 LOC). If the
operator wants Python / Go SDKs in v0.1, add ~500 LOC each. Per the
LOC estimate, the SDK shim is small enough to include but cuttable.

### Q7. Is "FIFO deferred" acceptable, or does v0.1 need both standard + FIFO?

FIFO adds ~400 LOC + significantly more test coverage (per-group
ordering invariants are hard to test). Recommendation is defer; if
the answer is "no, we need FIFO at launch," v0.1 grows by ~600 LOC +
~400 tests.

### Q8. Repo shape — same monorepo as distributed-core, or new spinoff repo?

If same repo: lives under `src/applications/sqs-service/` (or similar)
and ships in distributed-core's release tags. Easier coordination
with T-primitive evolution.

If new repo: clean dependency boundary, distinct CHANGELOG / version,
but every distributed-core upgrade is a coordinated bump.

The LOC analysis assumed new repo. Same-repo would save ~200 LOC of
package boilerplate but couples release cadence.

## 12. Recommended next step

If the operator answers Q1 = greenfield, Q2 = T-primitive composition,
Q3 = SQS-flat, Q4 = single-node, Q5 = Prom-only, Q6 = Node SDK only,
Q7 = FIFO deferred, Q8 = same repo — **the v0.1 implementation is
~5k LOC, 5 deliverables, ~3-4 weeks of focused build time.**

A follow-up implementation kickoff task is filed (priority 3, owner
unassigned) so it shows on the queue but won't be auto-claimed. The
operator can claim it (or assign it to a fresh agent session) once
the decision points above are resolved.

## References

- Hub#47 LOC estimate (handoff #32 to orchestrator): order-of-magnitude
  numbers.
- Hub#67 T6 post-ship review (`docs/audits/2026-04-30-t6-post-ship-review.md`):
  T-primitive hardening backlog (F1/F2/F3) that should land before
  v0.1 of an SQS service depends on T6 in any way (it shouldn't —
  SQS doesn't use ConsumerGroup).
- `docs/patterns/job-queue.md` §"Composing the lib-expansion-3 toolkit"
  — the recipes that v0.1 SQS implementation will literally walk.
- `docs/audits/2026-04-27-v0.3.3.md` §9 (Wave 3 audit closure) — M-tier
  items to review before v0.1 cuts.
