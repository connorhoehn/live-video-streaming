# RUNBOOK — SFU per-pod consumer-wiring skew

**Page**: `SfuConsumerWiringSkew` — `sfu_session_consumer_wiring_skew < 0.95` for 2 minutes on any `(node_id, arn_hash)` pair.

> Previously named `SfuFanoutSkew` / `sfu_session_fanout_skew`. The old metric name is retained as a deprecated alias until 2026-08-01; both names emit the same value.

**What it means**: On THIS pod, one or more peers in a channel are not wired as consumer transports for producers that should reach them locally. In user terms: "the publisher's camera/screen-share is not flowing to every viewer on this pod it should." This is the metric that distinguishes "WHIP returned 201" from "media is actually flowing."

**Scope**: per-pod consumer-wiring completeness only. This is NOT a cluster fan-out balance gauge — it does not compare how producers are distributed across pods, and it does not page when a producer is missing from one pod while present on another. Cross-pod mesh fan-out is observed via `sfu_pipe_count` + the `MeshPipeManager` "fanned out producer" log (which carries `sourceNodeId`, `targetNodeId`, `durationMs`, `producerId`).

## Symptoms a user reports
- "Some viewers see a black tile while others see the publisher."
- "Screen-share works for 2 of 3 viewers."
- "The publisher's camera came back but one of us still sees nothing."

If the user is on the FE side, ask them to grab the W3C `traceparent` from their browser's network panel for the failed join — that traceparent is your fastest way to filter logs for that specific session (see `RUNBOOK-CORRELATE-FAILED-JOIN.md`).

## Triage — 4 steps

### 1. Identify the channel

Grafana alert label gives you `node_id` and `arn_hash` (the first 8 hex of `sha256(arn)`). To resolve `arn_hash` back to a concrete ARN:

```bash
# On any SFU pod
kubectl logs -n live-streaming -l app=sfu --tail=2000 \
  | jq -r 'select(.msg=="session.first_media") | "\(.arn) \(.traceparent)"' \
  | sort -u
```

Hash each ARN candidate and match against the alert's `arn_hash`. (We don't ship a reverse-lookup endpoint by design — the arn_hash label is for cardinality control, not for log search.)

### 2. Confirm the skew direction

```promql
# Producers in flight on this pod for this arn
sfu_session_fanout_expected_consumers{node_id="<pod>", arn_hash="<hash>"}

# Consumers actually wired on this pod for this arn
sfu_session_fanout_actual_consumers{node_id="<pod>", arn_hash="<hash>"}
```

- `expected > actual` → some peers haven't subscribed yet (WHEP didn't fire), or their WHEP returned 409/429/503.
- `expected < actual` → more consumers than producers should support, almost always a stale-WHEP-not-cleaned-up bug (file an incident — not the alert's purpose).
- `expected == 0 && actual == 0` → alert shouldn't fire (skew defaults to 1.0). If it did, see "Stale series" below.

### 3. Find the missing hop

For each missing peer, the four most likely failure surfaces, ordered by frequency:

#### A. WHEP never POSTed (gateway-side)
Filter SFU logs for `WHEP transport created` on the missing peer's session. If absent, the gateway never opened the subscription. Cross-check `../realtime-examples` logs for `useLVSSubscriber` errors.

#### B. WHEP rejected (cap, auth, or pod-at-capacity)
```bash
kubectl logs -n live-streaming -l app=sfu --tail=5000 \
  | jq 'select(.msg | startswith("WHEP")) | select(.arn=="<arn>")'
```
Look for `WHEP rejected — viewer limit exceeded` (429), `WHEP rejected — pod at capacity` (503), or auth failures.

#### C. Producer never reached this pod (cross-pod fan-out broken)
```bash
# Did MeshPipeManager fan out the producer to this pod?
kubectl logs -n live-streaming -l app=sfu --tail=5000 \
  | jq 'select(.msg=="fanned out producer") | select(.arn=="<arn>")' \
  | jq -s 'group_by(.targetNodeId) | map({node:.[0].targetNodeId, count:length, p99:(map(.durationMs)|sort|.[length-1])})'
```
If `targetNodeId == <this pod>` is missing, the producer-side pod never piped to this pod. Check `sfu_pipe_count` between the two; a low value plus `evicting pipe` lines means the mesh is degraded.

#### D. Consumer wired but no RTP delivered
```bash
# First-media histogram by role
histogram_quantile(0.95,
  rate(sfu_session_first_media_seconds_bucket{role="subscriber", node_id="<pod>"}[5m]))
```
If p95 is > 5s or unbounded, consumers are being created but RTP is not arriving — pipe-transport is broken between producer pod and this pod, or the local consumer transport is stuck in `connecting`. Cross-check `sfu_dtls_handshake_duration_seconds` on this pod for the same window.

### 4. Decide: mitigate or escalate

- **Mitigate (transient)**: drain the affected pod (`kubectl delete pod -n live-streaming sfu-N`; the preStop hook drains it first, see [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md); `kubectl drain` acts on a node, not a pod) so viewers re-bind to a healthy pod. The gateway will re-issue WHEPs via the LB. Acceptable if the skew is on a single pod and other pods serve the same arn healthily.
- **Escalate (systemic)**: if the skew is across multiple pods or the producer pod itself is degraded, page the on-call infra owner. Common causes: mesh handshake regression (cross-check the last 2h of deploys), Redis flap (cross-check `sfu_node_total_*` from `cluster-metrics`), or NodePort mesh-listen-ip drift.

## Stale series

If you see a `(node_id, arn_hash)` pair on `/metrics` for a channel that has clearly ended, the room may have drained without the cleanup path firing. The `WHEP session cleanup triggered` log line should accompany every drain — its absence implies the transport observer didn't fire (mediasoup worker restart, etc.). Filing this as a defect is the right move; the alert will self-resolve at the next pod restart since the metrics registry is process-local.

## Related runbooks
- `RUNBOOK-CORRELATE-FAILED-JOIN.md` — traceparent → log filter for a single session.
- (TBD) `RUNBOOK-MESH-PIPE-DEGRADED.md` — `sfu_pipe_count` low / `evicting pipe` storms.

## Related metrics (composing surfaces)
- `sfu_session_first_media_seconds{role=publisher}` — publisher-side first RTP latency (transport-create → first packet).
- `sfu_session_first_media_seconds{role=subscriber}` — subscriber-side first frame latency.
- `sfu_pipe_count`, `sfu_piped_producers` — mesh health.
- `sfu_dtls_handshake_duration_seconds` — transport-establishment health.

**MTTR target**: 5 minutes from page → identified failure surface (A/B/C/D above). Mitigation (drain or escalate) is decision-dependent.
