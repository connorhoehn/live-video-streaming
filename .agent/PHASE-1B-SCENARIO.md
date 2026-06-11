# Phase 1b Scenario Spec — `viewer_bound` branch demonstration

**Status:** Spec only — not yet implemented.
**Implements:** Hub task #57 (Phase 1b late-join scenario).
**Target harness:** `scripts/fanout-bench.js` scenario JSON + a new
`scripts/scenarios/phase1b-late-join.json` + the harness runner that
drives the timed sequence described below. Implementable in <200 LOC
of new harness code (scenario JSON is the declarative half; the runner
adds an `awaitMetricDelta` polling helper on top of topology-bench.js's
existing `metricMap()` shape).

---

## 1. Functional goal

Demonstrate and verify the `viewer_bound` branch of
`MeshPipeManager.fanOutProducer`. Concretely:

> When a WHEP subscriber joins a channel on a **non-owner pod** (the
> "late-joining viewer"), `RoomMembership.markPodHasViewerForArn` records
> that pod in the Redis viewer-presence set. The **next** producer
> fan-out event (either a new WHIP publication or a re-fan triggered by
> a track state change) reads `getViewerPodsForArn` and, because the
> viewer set is non-empty, takes the `viewer_bound` branch —
> `sfu_mesh_pipe_open_total{reason="viewer_bound"}` increments on the
> publisher pod.

**What this is NOT:**

- It is NOT about WHEP 307 redirects. The pre-WHIP/WHEP ownership
  middleware at `src/api/channels/index.js:824–892` does emit a `307
  Location: /api/proxy/<ownerNodeId>/...` for WHEP requests that land on
  a non-owner pod, but that redirect is observability-free (no counter
  exists for it; the only signal is the `channel_forward_proxied_total`
  counter on the proxy path). The room-affinity placement decision
  counter (`sfu_placement_decision_total{outcome="room_affine"}`)
  belongs to `ChannelRouter._maybePlacementRedirect` which fires on WHIP
  claim, not WHEP subscribe.

- It is NOT about `sfu_routing_pickoff_redirect_total` — no metric by
  that name exists. The admission-gate saturation 307 is
  `sfu_admission_gate_307_total{scope="whep"}`.

The metric to assert is `sfu_mesh_pipe_open_total{reason="viewer_bound"}`.

---

## 2. Code paths exercised

```
WHIP claim (publisher pod, sfu-0)
  → src/api/channels/index.js  pre-WHIP middleware  (307 if cross-pod, but
    publisher is wired to owner pod so no 307 here)
  → ChannelRouter.claim()
  → _acquireRoomLease()  → redis lvs:lock:room-owner:<arn>

WHEP subscribe (viewer pod, sfu-1)
  → src/api/channels/index.js  pre-WHIP/WHEP middleware
      owner.nodeId === sfu-0, viewer lands on sfu-1
      → 307  Location: /api/proxy/sfu-0/api/channels/<arn>/whep
  → wcli follows 307 to sfu-0 (or request is proxied; the proxy stamps
    X-SFU-Owner on the response so the client can direct future PATCH/DELETE)
  → WHEP handler on sfu-0:
      → RoomMembership.markPodHasViewerForArn(arn, sfu-1)
        (sfu-1 is the _originating_ pod the viewer will consume from;
        the owner records it so the viewer-presence set is accurate)

Late WHEP subscribe (late viewer pod, sfu-2, t+5s)
  → same path as above
  → RoomMembership.markPodHasViewerForArn(arn, sfu-2)

Next fanOutProducer event on sfu-0 (triggered by producer.on('producerPaused')
or a new WHIP media track):
  → MeshPipeManager.fanOutProducer({ producer, roomId: arn })
  → roomMembership.getViewerPodsForArn(arn) → Set{ sfu-1, sfu-2 }
  → viewerPods.size > 0 → takes viewer_bound branch
  → sfu_mesh_pipe_open_total{node_id="sfu-0", reason="viewer_bound"}.inc()
```

Key source loci:

| File | Lines | What |
|---|---|---|
| `src/mesh/MeshPipeManager.js` | ~504–522 | `viewer_bound` branch |
| `src/cluster/RoomMembership.js` | `markPodHasViewerForArn` | viewer registration |
| `src/observability/metrics.js` | ~239–247 | `sfu_mesh_pipe_open_total` definition |
| `src/api/channels/index.js` | 824–892 | pre-WHIP/WHEP 307 middleware |

---

## 3. Setup

### Cluster shape

- **Pod count:** 3 (`sfu-0`, `sfu-1`, `sfu-2`). Two pods are sufficient
  but a third isolates the late-join distinctly from the first viewer.
- **Namespace:** `live-streaming` (or `--ns` override).
- All three pods must be `Ready` and see each other in `/api/nodes` before
  the scenario starts.
- `roomMembership` must be wired (it is in all production and dev
  configurations — it became non-optional when `MESH_FANOUT_FILTER_ENABLED`
  was deleted 2026-06-09). Verify with a single pre-check:
  `GET /api/metrics` on the publisher pod must contain a line
  `sfu_mesh_pipe_open_total{...reason="no_filter"...}` (pre-seeded at
  zero); if the metric is absent entirely, the harness should fail-fast
  with a clear message.

### Channel

- Create one channel ARN via `POST /api/channels` on `sfu-0`.
- `sfu-0` is the publisher pod (channel owner) throughout the scenario.
  Do NOT use a random entry pod — the scenario depends on controlling
  which pod owns the room-affinity lease.

### Pre-scenario metric snapshot

Before any WHIP or WHEP, snapshot `sfu_mesh_pipe_open_total` on all
three pods. The delta assertions below are against this snapshot.

---

## 4. Sequence of events

```
t=0s    sfu-0: POST /api/channels  → arn
t=0s    sfu-0: WHIP POST /<arn>/whip  (degenerate SDP, see §5 note)
             → ChannelRouter.claim()  → room-affinity lease acquired on sfu-0
             → wait for HTTP response (400 from degenerate SDP is fine;
               placement fires before SDP parse)

t=1s    sfu-1: WHEP POST /<arn>/whep  (real or degenerate SDP — see §5)
             → pre-WHIP/WHEP middleware: owner=sfu-0 ≠ sfu-1
             → 307  Location: /api/proxy/sfu-0/api/channels/<arn>/whep
             → wcli follows redirect to sfu-0
             → WHEP handler: RoomMembership.markPodHasViewerForArn(arn, sfu-1)
             → consumer transport created on sfu-0 (or sfu-1 via proxy —
               see §6 false-positive note)

t=6s    sfu-2: WHEP POST /<arn>/whep  (late viewer)
             → same path → markPodHasViewerForArn(arn, sfu-2)

t=7s    Trigger fanOutProducer on sfu-0. Two options:
          Option A (preferred): POST /<arn>/whip again from sfu-0 with a
            fresh degenerate SDP — this re-claims (idempotent) and forces
            a fanOutProducer call when the producer is created.
          Option B: PATCH /<arn>/producers/<pid>/state {"muted":true} — this
            triggers producer.on('pause') → fanOutProducer in MeshPipeManager.
            Requires knowing the producerId from the first WHIP response
            (Location header). Option A is simpler for the harness.

t=7s+   Harness polls sfu_mesh_pipe_open_total on sfu-0 until
        viewer_bound delta ≥ 1 or timeout (10s).
```

**Timing tolerance:** The 5s gap between first viewer (t=1s) and late
viewer (t=6s) is deliberately larger than one Redis tombstone refresh
cycle (ttlSec=60 by default, tombstone write is synchronous on WHEP
connect). The gap can be reduced to 1s in CI to keep the scenario under
30s total.

---

## 5. Pass criteria

### Metric counter deltas (all measured against pre-scenario snapshot)

| Metric | Pod | Required delta | Interpretation |
|---|---|---|---|
| `sfu_mesh_pipe_open_total{reason="viewer_bound"}` | `sfu-0` | ≥ 1 | Filter engaged with non-empty viewer set |
| `sfu_mesh_pipe_open_total{reason="fallback_all"}` | `sfu-0` | 0 | No fan-to-all degradation during the scenario (see §6) |
| `sfu_mesh_pipe_open_total{reason="no_filter"}` | `sfu-0` | 0 | roomMembership is wired |
| `sfu_placement_decision_total{outcome="room_affine"}` | `sfu-0` | ≥ 0 | Optional bonus assertion; 0 is acceptable on the first WHIP since no prior room-affinity lease exists at claim time; ≥1 on the second WHIP (t=7s) if the room-affinity lease was acquired at t=0 |

**Note on `fallback_all`:** A `fallback_all` event at t=1s (first WHEP)
is acceptable and expected if the first WHIP producer fan-out fires
BEFORE `markPodHasViewerForArn` completes (race window between producer-
ready and viewer-registration). The assertion is `fallback_all delta = 0`
**after t=6s** — specifically during the t=7s forced re-fan. If the
harness sees `fallback_all` increment at t=7s, the viewer-registration
path is broken.

### Harness output JSON shape

```json
{
  "scenario": "phase1b-late-join",
  "pass": true,
  "arn": "<arn>",
  "publisherPod": "sfu-0",
  "firstViewerPod": "sfu-1",
  "lateViewerPod": "sfu-2",
  "metricDeltasOnPublisherPod": {
    "sfu_mesh_pipe_open_total_viewer_bound": 1,
    "sfu_mesh_pipe_open_total_fallback_all": 0,
    "sfu_mesh_pipe_open_total_no_filter": 0
  },
  "assertions": [
    {
      "label": "viewer_bound incremented",
      "expected": ">=1",
      "actual": 1,
      "pass": true
    },
    {
      "label": "fallback_all not incremented after late viewer joined",
      "expected": "==0",
      "actual": 0,
      "pass": true
    },
    {
      "label": "roomMembership wired (no_filter==0)",
      "expected": "==0",
      "actual": 0,
      "pass": true
    }
  ],
  "timing": {
    "whipClaimMs": 120,
    "firstViewerJoinMs": 95,
    "lateViewerJoinMs": 88,
    "viewerBoundObservedMs": 210
  }
}
```

The harness MUST write this JSON to `--report-dir` (default `/tmp`)
as `phase1b-late-join-<timestamp>.json`.

---

## 6. Failure modes and false-positive guards

### 6.1 Pre-WHIP/WHEP middleware shadows the WHEP flow

**Risk:** The ownership redirect middleware at `index.js:824–892` runs
BEFORE the WHEP handler. If the WHEP request carries `X-Sfu-Proxied: 1`
(set by `channelRouter.proxyRequestToOwner`) the middleware is skipped.
If `X-SFU-Direct: 1` is set, the middleware is also skipped and the WHEP
lands locally — `markPodHasViewerForArn` will record `sfu-1` as viewing,
but only because the bypass was forced. **Do not set either of these
headers in the scenario.** Let the middleware 307 naturally.

**Note per memory:** The pre-WHIP middleware fires BEFORE
`ChannelRouter.claim()`. For WHEP requests from non-owner pods, the
middleware 307s immediately — `markPodHasViewerForArn` is called in the
WHEP handler which runs on the OWNER pod after the redirect is followed.
The viewer's originating podId is passed from the proxy hop headers
(`X-Sfu-Owner` is set on the response, and the WHEP handler records
`req.headers['x-sfu-src-pod'] || ownerNodeId` or equivalent). Verify
this is actually wired in the WHEP handler before asserting viewer-pod
identity in the report.

### 6.2 Metric contamination from other tests sharing the cluster

**Risk:** Other harness runs (topology-bench, f1-pubsub-harness) may
increment `sfu_mesh_pipe_open_total{reason="viewer_bound"}` on sfu-0
during the scenario window if they use the same ARN namespace.

**Guard:** Use a fresh ARN for every scenario run (enforced by
`POST /api/channels`). The ARN is unique per-creation; metrics are
global-counters keyed only by `{node_id, reason}`, not by ARN. This
means a concurrent run's `viewer_bound` increments are
indistinguishable from this scenario's. **Mitigation:** run the scenario
on a quiet cluster (no other active WHIPs/WHEPs) or gate on a metric
delta window that is large enough to be unmistakable (≥1 is the
threshold, and any contaminating scenario would need to independently
land on `viewer_bound` during the 10s window on the same pod).
For CI: use a dedicated namespace or a single-pod cluster; `viewer_bound`
requires ≥2 pods so a 1-pod cluster cannot produce false positives.

### 6.3 fanOutProducer never fires (degenerate SDP path)

**Risk:** If the WHIP POST returns 400 from degenerate SDP before the
producer is created in mediasoup, `fanOutProducer` may not be called and
`viewer_bound` never increments.

**Guard:** Placement fires before SDP parse (pre-WHIP middleware + claim).
But `fanOutProducer` is wired at producer creation time inside the WHIP
handler, which only runs if the SDP is valid enough to survive the parse.
**Option A at t=7s (second WHIP with degenerate SDP) has the same risk.**

**Resolution:** Use a minimal-but-parse-able SDP for the t=7s trigger
(or use Option B: PATCH producer state). The first WHIP at t=0s can use
degenerate SDP (it fires `viewer_bound` only if a valid producer exists;
for Phase 1b the viewer_bound assertion is gated on the t=7s re-fan, not
the initial WHIP). Alternatively: use `wcli` inside the cluster (as
`fanout-bench.js` does) to send a real IVF-backed WHIP. The real-track
path guarantees `fanOutProducer` is called.

**Recommended approach for <200 LOC:** At t=7s, POST a valid minimal SDP
(same degenerate SDP works if SFU accepts it up to producer creation — test
this once on the cluster and record the result). If not, use PATCH producer
state with a known producerId from the first WHIP's `Location` header.

### 6.4 roomMembership not wired

**Guard:** Pre-flight check: `sfu_mesh_pipe_open_total` must exist in
`GET /api/metrics` on sfu-0. If missing, `prom-client` is not installed
(pre-image rebuild), fail with exit code 3 and message:
`"sfu_mesh_pipe_open_total not found in metrics — rebuild image"`.

If the metric exists but only has `no_filter` labels (meaning
`roomMembership` is null), fail with exit code 3 and message:
`"sfu_mesh_pipe_open_total{reason=no_filter} is non-zero — roomMembership not wired"`.

### 6.5 viewer_bound on wrong pod

The `viewer_bound` increment MUST be on the publisher pod (sfu-0).
A `viewer_bound` increment on sfu-1 or sfu-2 would indicate a
misconfiguration (e.g. they both received a fanOutProducer call for
another room). The harness MUST snapshot metrics per-pod and assert the
increment is on `sfu-0` specifically.

---

## 7. Implementation notes for <200 LOC harness

The harness can be structured as:

```
scripts/
  phase1b-late-join.js        ← new scenario runner (~180 LOC)
```

Reuse from existing scripts:
- `discoverPods()` — copy from `f1-pubsub-harness.js` (lines 102–112)
- `curlExec()` — copy from `f1-pubsub-harness.js` (lines 135–155)
- `parseLastJson()` — copy from `f1-pubsub-harness.js` (lines 157–169)
- `metricMap()` — copy from `topology-bench.js` (lines 73–83)
- `sleep()` — one-liner

New helpers needed:
1. `awaitMetricDelta(pod, metricKey, minDelta, baseline, timeoutMs)` —
   polls `metricMap()` every 500ms until the keyed counter exceeds
   `baseline + minDelta` or timeout. Returns `{ observed, elapsedMs }`.

2. `assertMetricZeroDelta(pod, metricKey, baseline)` — reads once,
   asserts `current - baseline === 0`. Returns assertion object.

Total: the existing copy-paste helpers are ~100 LOC; `awaitMetricDelta` +
`assertMetricZeroDelta` + scenario sequence + JSON report write is ~80 LOC.

CLI shape mirrors `f1-pubsub-harness.js`:
```
ADMIN_TOKEN=... node scripts/phase1b-late-join.js \
  --context <eks-context> \
  --ns live-streaming \
  --publisher-pod sfu-0 \
  --first-viewer-pod sfu-1 \
  --late-viewer-pod sfu-2 \
  [--gap-sec 5]            # delay between first and late viewer (default 5)
  [--report-dir /tmp]
  [--dry-run]
```

Exit codes:
- `0` — all assertions passed
- `1` — fatal (bad args, missing env)
- `2` — one or more assertions failed
- `3` — cluster pre-flight failed (metric missing, pod count wrong)
