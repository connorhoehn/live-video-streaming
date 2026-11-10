# RUNBOOK — admission gate saturated

**Page**: `SfuAdmissionGateSaturated` — `sum by (pod) (sfu_pod_transport_count) / 1000 > 0.9` for 5m. (1000 = `MAX_TRANSPORTS_PER_POD` default; if you raised the cap, raise the divisor in the rule too.)

**What it means**: A pod has been carrying >90% of its transport capacity for 5 minutes. The admission gate at `src/managers/TransportManager.js:_admitTransport` rejects new WHIP/WHEP requests with `POD_AT_CAPACITY` once `transport_count >= cap`. In user terms: "new publishers + viewers see 503 Service Unavailable" — but existing sessions on this pod continue working fine.

This metric is **distinct** from:
- `sfu_whip_duration_seconds_count{outcome="rejected_capacity"}` (and the `sfu_whep_` twin) — counts the rejections this saturation causes; `outcome="redirected"` counts the ones 307-pickoff sent to a peer instead (see [RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md))
- Pod CPU — saturation can happen at low CPU (lots of audio-only viewers) or high CPU (one busy publisher pegging a worker)

## Symptoms a user reports
- "Most users are fine but some get '503 — try again later' when joining."
- "The cluster has 5 healthy pods but new joins are slow / failing."
- "After a viral spike, new viewers can't get in."

## Triage — 3 steps

### 1. Identify which pod(s) are saturated

```promql
# Current utilization per pod
sfu_pod_transport_count / 1000
```

If utilization is spread across all pods (the cluster is genuinely full), the answer is **scale out** — increase the HPA replica count or raise `MAX_TRANSPORTS_PER_POD`. If only one pod is saturated while others have headroom, it's a **routing problem** — load-balancing isn't draining the hot pod.

### 2. Distinguish: real load vs. transport leak

A transport leak looks like: `sfu_pod_transport_count` rises monotonically over hours with no corresponding rise in `sfu_session_*` viewer counts. The transports outlive their sessions.

```promql
# Transports / active publishers ratio. A healthy ratio is roughly
# (1 publisher + N viewers) per channel — usually <50 transports per
# active producer. A ratio >100 strongly suggests a leak.
sum by (pod) (sfu_pod_transport_count)
  /
sum by (pod) (sfu_producers_total)
```

If the ratio is climbing while producers/consumers are not, you're leaking. **Restart the pod** as the stopgap. Then investigate which transport class is leaking by looking at the breakdown:

```promql
# Transport count by type (where available)
sfu_pod_transport_count_by_type
```

Common leak culprits (each filed as its own hub if reproduced):
- ICE-restart path not cleaning up old `RTCPeerConnection` on the SFU side (WHEP PATCH path).
- WHIP `Idempotency-Key` cache TTL extending past the actual transport lifetime — `src/middleware/idempotency.js:31` is 60s. If this metric appears with the cache full of dead entries, lower the TTL or add a transport-close hook.
- Recording PlainTransports not closing after stop. Cross-check with `sfu_recording_finalize_seconds` — if finalize tail is normal but transport count rises, the finalize-handler isn't reaching its transport-close call.

### 3. If real load, route the relief

**HPA scale-out:** the cluster's HPA targets `sfu_pod_transport_count` per `k8s/base/sfu-hpa.yaml`. If new pods aren't spawning despite saturation, check:

```bash
kubectl describe hpa -n live-streaming sfu
```

Look for `unable to fetch metrics`, `desired replicas > maxReplicas`, or `scaling cooldown`. Lift `maxReplicas` if you've hit the cap.

**Drain the hot pod:** if HPA is healthy but the routing layer keeps sending new joins to the saturated pod, the placement strategy needs a kick. The dcore router selects based on `ResourceRouter.placement` — confirm the placement strategy is reading the latest transport count via `MetricsRegistry`. A stale gauge is the common bug here.

## Common causes

1. **Viral spike** — load exceeds steady-state HPA. Fix: raise `MAX_TRANSPORTS_PER_POD` temporarily and pre-scale before the next anticipated event.
2. **Transport leak** — see above. Restart pod; file follow-up.
3. **HPA stuck at maxReplicas** — operator misconfiguration. Raise the cap.
4. **Skewed routing** — placement strategy not consulting live metrics. Restart the placement registry or roll the pods one at a time.
5. **One channel hot, rest cold** — single-pod-per-channel ownership pinning. The owner pod saturates while peers are idle. Tracked as hub#1180 (multi-SFU mesh cascading) — until that ships, the only remedies are raising the per-pod cap or splitting the channel.

## Escalation

- If `sfu_pod_transport_count` is the sole signal (no related `sfu_whip_duration_seconds_count{outcome="rejected_capacity"}` increase), the metric may be wrong — see hub#1041 / hub#1334 for known counter-accounting bugs.
- If saturation + leak + HPA-stuck all align, you're in incident mode. Page the operator with the prometheus screenshot + `kubectl describe pod sfu-N`.

## Related runbooks

- [RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md) — the downstream WHIP/WHEP failure alert that saturation causes (`outcome="rejected_capacity"`)
- [RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md) — proxy hops returning 503 from a saturated target pod
- [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md) — draining a saturated pod without truncating recordings
- [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md) — consumer-wiring gaps that can follow an admission rejection on a hot pod
