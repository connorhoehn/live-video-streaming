# RUNBOOK — WHIP success rate low

**Page**: `SfuWhipSuccessRateLow` — `success / (success + fail)` over `sfu_whip_duration_seconds_count` (5m rates) `< 0.95` for 5m. Routing outcomes (proxied, 307-redirected, admission-rejected) are meant to be excluded; until the metric keeps them as their own `outcome` values they are recorded as `fail`, so check `channel_forward_proxied_total{kind="whip"}` and `sfu_admission_gate_307_total{scope="whip"}` before treating a dip as real publish failures.

**What it means**: Less than 95% of WHIP publish attempts have succeeded over the last 5 minutes. In user terms: "publishers aren't joining" or "the studio shows ICE failed / 5xx on Start Camera." The histogram covers the full WHIP request path — admission gate, SDP parse, transport create, mediasoup `produce()`, fan-out kickoff. Any of those throwing or returning non-2xx counts as a failed outcome.

This metric is **distinct** from:
- `sfu_pod_transport_count` — admission gate utilization (see [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md))
- `sfu_session_fanout_*_consumers` — post-WHIP fan-out delivery (see [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md))
- `sfu_recording_finalize_seconds` — post-stop recording tail (see [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md))

## Symptoms a user reports
- "I clicked 'Start Camera' and got an error toast."
- "Studio shows `connection=failed` immediately after publish."
- "The hangout never joins — I see a loading spinner forever."
- "The gateway returned `503` or `500` when I tried to start broadcasting."

If the user has the channel ARN, the fastest path is to grep SFU logs for that ARN + the WHIP handler tag:

```bash
kubectl logs -n live-streaming sfu-0 --tail=10000 \
  | jq 'select(.subsystem=="api-channels" and .arn=="<arn>")'
```

## Triage — 3 steps

### 1. Confirm the page is real (not a flake)

```promql
# Per-pod WHIP success ratio over the last 30m, by outcome
sum by (pod, outcome) (rate(sfu_whip_duration_seconds_count[5m]))
```

If only one pod is affected, scope the problem to that pod. If the ratio is currently ≥0.95 but the page is still firing, wait one evaluation cycle (10s) — the alert's `for: 5m` window means it lags reality.

### 2. Identify the failure class

```promql
# Top 5 outcome labels by failure count over last 5m
topk(5, sum by (outcome) (rate(sfu_whip_duration_seconds_count{outcome!="success"}[5m])))
```

Common `outcome` values and their meanings:
- `outcome="pod_at_capacity"` — admission gate rejected. **Pivot to** [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md).
- `outcome="parse_error"` — malformed SDP from client. Almost always a stale `web-broadcast-shim` consumer or a client running a buggy `@connorhoehn/lvs-client` version. Check the User-Agent on the WHIP request.
- `outcome="transport_create"` — mediasoup `createWebRtcTransport()` failed. Look for `mediasoup worker died` in pod logs; restart the pod if so.
- `outcome="produce_failed"` — mediasoup `transport.produce()` rejected. Usually a duplicate producer id from a retry — should be guarded by Idempotency-Key (`hub#1242`). If the client isn't sending one, the gateway middleware should be adding it.
- `outcome="auth_failed"` — JWT verify failed. Check `sfu_jwt_verified_total{outcome="failure"}` for the same window — if it's spiking, the JWKS cache may be stale (rotation). Force-rotate with `POST /api/admin/keys/rotate`.
- `outcome="not_owner"` — request landed on a non-owner pod. Should 307 to the owner. If the redirect loop is the failure, the gateway isn't following the 307 — file a gateway-side hub task.

### 3. Trace one failing request end-to-end

Find a sample failing trace:
```bash
kubectl logs -n live-streaming -l app=sfu --tail=10000 \
  | jq -c 'select(.subsystem=="api-channels" and .level >= 40)' \
  | head -5
```

Each row carries `traceparent` (W3C, hub#1233). Cross-correlate with the gateway-side log + the client-side `webrtc-internals` dump to localize where the WHIP path broke.

## Common causes

1. **Pod CPU saturation** — single-worker mediasoup pegs one CPU core. Producers degrade to `outcome="transport_create"` failures when the worker queue overflows. Fix: scale out (HPA), or wire WorkerPool (hub#1334).
2. **JWKS cache stale after rotation** — fires as `outcome="auth_failed"`. Operator force-rotates via `POST /api/admin/keys/rotate`; client retries succeed.
3. **Stage token expired (1h TTL)** — long-lived sessions hit `outcome="auth_failed"` an hour after they start. Tracked as hub#1249 (SDK side shipped at `aff0fc3`; server-side admin disconnect + DenyListWatcher pending).
4. **NAT / firewall blocking UDP** — WHIP returns 201 but ICE never completes; transports leak and the next request hits `outcome="pod_at_capacity"`. Verify `MEDIASOUP_ANNOUNCED_IP_TCP=127.0.0.1` in local deploys; check coturn pod health in cloud deploys.
5. **Stale `web-broadcast-shim` consumer** — `outcome="parse_error"` from very old clients sending SDP shapes mediasoup no longer accepts. Migrate to `@connorhoehn/lvs-client` (hub#1190).

## Escalation

- If `outcome="produce_failed"` is the dominant cause AND `sfu_recording_finalize_hard_ceiling_total` is also incrementing, the mediasoup worker is wedged. **Restart the pod.** Likely a memory leak — file a hub task with the pod's `kubectl describe` + a 30-minute `prom` snapshot.
- If the alert clears within 5 minutes of a recent deploy or env-var change, suspect the change. Roll back as the first move; investigate from the rollback baseline.
- If the success rate drops below 0.5 across all pods simultaneously, the cluster is in a degraded mode. Check Redis health (`kubectl exec -it sfu-0 -- redis-cli -h redis ping`) and the distributed-core cluster gossip (`scripts/validate-dcore-gossip.sh`).

## Related runbooks

- [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md) — if `outcome="pod_at_capacity"` is the dominant failure class
- [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md) — post-WHIP fan-out delivery failures (viewer side)
- [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md) — post-stop recording finalize tail
- [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md) — if a mediasoup worker restart is the cause (`outcome="transport_create"`)
- [RUNBOOK-CORRELATE-FAILED-JOIN.md](RUNBOOK-CORRELATE-FAILED-JOIN.md) — single-session traceparent correlation when the failure is not cluster-wide
