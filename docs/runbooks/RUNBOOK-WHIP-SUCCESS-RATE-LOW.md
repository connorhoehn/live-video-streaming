# RUNBOOK — WHIP / WHEP success rate low

**Pages**: `SfuWhipSuccessRateLow` and `SfuWhepSuccessRateLow` (both in `k8s/base/prometheus-rules.yaml`, both link here). Each is

```
success / (success + server_error + rejected_capacity)
```

over `sfu_whip_duration_seconds_count` (or `sfu_whep_duration_seconds_count`), 5m rates, `< 0.95` for 5m.

**Outcome labels.** Every WHIP/WHEP request records exactly one `outcome` (`src/observability/metrics.js`, `EXCHANGE_OUTCOMES`):

| `outcome` | Meaning | In the alert ratio? |
|---|---|---|
| `success` | 201, or an idempotent replay of one | numerator and denominator |
| `server_error` | anything else that ended 5xx: transport create, `produce()`/`consume()`, SDP answer, an unexpected throw | failure |
| `rejected_capacity` | admission gate full or pod at its transport cap (503 + `Retry-After`) | failure |
| `client_error` | refused for the client's reasons: bad body/SDP, unsupported offer, missing/invalid token, identity or denylist mismatch, no producer yet (WHEP 425/409), viewer limit, idempotency conflict or still pending | excluded |
| `unavailable` | transient routing/lifecycle refusal: pod draining, channel lease fenced, ownership elsewhere and this pod may not forward (503) | excluded |
| `redirected` | 307 admission-gate pickoff to a peer with headroom | excluded |
| `proxied` | forwarded to the owner pod, which records its own outcome | excluded |

So the alert fires only for real server failures and capacity rejections. A spike of `client_error` or `unavailable` does not page, but can still be what a user is seeing; look at it in step 2.

**What it means**: fewer than 95% of publish (WHIP) or subscribe (WHEP) attempts that reached a pod able to serve them succeeded in the last 5 minutes. In user terms: "publishers aren't joining" / "the studio shows 5xx on Start Camera", or for WHEP "viewers see a black tile / never connect".

This metric is **distinct** from:
- `sfu_pod_transport_count` — admission gate utilization (see [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md))
- `sfu_session_fanout_*_consumers` — post-WHIP fan-out delivery (see [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md))
- `sfu_recording_finalize_seconds` — post-stop recording tail (see [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md))

## Symptoms a user reports
- "I clicked 'Start Camera' and got an error toast."
- "Studio shows `connection=failed` immediately after publish."
- "The hangout never joins — I see a loading spinner forever."
- "The gateway returned `503` or `500` when I tried to start broadcasting."

If the user has the channel ARN, grep every SFU pod's logs for it (the owner may not be `sfu-0`):

```bash
kubectl logs -n live-streaming -l app=sfu --prefix --tail=10000 \
  | grep '<arn>'
```

## Triage — 3 steps

### 1. Confirm the page is real and scope it

```promql
# Per-pod rate by outcome (swap whip -> whep for the WHEP alert)
sum by (pod, outcome) (rate(sfu_whip_duration_seconds_count[5m]))
```

If only one pod has `server_error` or `rejected_capacity`, scope the problem to that pod. The alert's `for: 5m` means it lags reality by at least five minutes; if the ratio is already back above 0.95, wait one more evaluation (30s) for it to clear.

### 2. Identify the failure class

```promql
topk(7, sum by (outcome) (rate(sfu_whip_duration_seconds_count{outcome!="success"}[5m])))
```

- `rejected_capacity` — the pod refused for capacity. **Pivot to** [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md). If `redirected` is near zero at the same time, 307 pickoff is not happening: it needs `LVS_ADMISSION_PICKOFF_307=true` and `LVS_PICKOFF_SECRET` (Secret `sfu-secrets`, key `pickoff-secret`; see `k8s/README.md`).
- `server_error` — read the error. Each one logs `WHIP failed` / `WHEP failed — 500` with the message:
  ```bash
  kubectl logs -n live-streaming -l app=sfu --prefix --tail=10000 \
    | grep -E '"msg":"(WHIP failed|WHEP failed)'
  ```
  `mediasoup worker died` nearby means a worker crashed; check `rate(lvs_worker_restart_total[5m])` (the `MediasoupWorkerRestarting` alert) and the pod's liveness (`/api/health/live` fails once respawn retries are exhausted).
- `client_error` (not paged, but what users may be hitting) — 401/403 are token problems: an expired stage token, a token minted for a different identity than the one publishing, or a denylisted (kicked) user. A 425/409 on WHEP is a viewer polling before the publisher is live and is normal in small numbers. Check the client's request, not the pod.
- `unavailable` (not paged) — pods draining (rolling deploy, HPA scale-down) or a fenced channel lease. Expected during a rollout; if it persists outside one, see [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md) and [RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md). A request that lands on a non-owner pod is answered `unavailable` (503) instead of `proxied` when inter-pod hop signing is off (`LVS_PICKOFF_SECRET` unset).
- `proxied` / `redirected` — routing, not failures. The pod that finally served the request records its own outcome.

### 3. Trace one failing request end-to-end

```bash
kubectl logs -n live-streaming -l app=sfu --prefix --tail=10000 \
  | grep '"level":50' | head -5
```

Error lines carry the request's `traceparent` (W3C). Cross-correlate with the gateway-side log and the client's `webrtc-internals` dump; [RUNBOOK-CORRELATE-FAILED-JOIN.md](RUNBOOK-CORRELATE-FAILED-JOIN.md) walks one session end-to-end.

## Common causes

1. **Pod CPU saturation** — a mediasoup worker pegged at one core times out transport creation (`server_error`). Fix: scale out (check `kubectl describe hpa -n live-streaming sfu`), or raise `MEDIASOUP_WORKERS` together with the CPU request (`k8s/overlays/ec2/sfu-resources-patch.yaml`).
2. **Pod at its transport cap** — `rejected_capacity`. Leaked transports from clients whose ICE never completed (UDP blocked, see 4) fill the cap until they time out.
3. **Stage token expired or for the wrong identity** — `client_error` (401/403), so it does not page; users see join failures. Check the issuer (platform-api / gateway) is refreshing tokens.
4. **NAT / firewall blocking UDP** — WHIP returns 201 (`success`) but ICE never completes; the transports linger and later requests hit `rejected_capacity`. In local deploys verify `MEDIASOUP_ANNOUNCED_IP_TCP=127.0.0.1`; in cloud deploys check coturn (`kubectl get pods -n live-streaming -l app=coturn`) and the per-pod EIP binding.
5. **Unsupported offer** — old clients sending SDP the router cannot match land in `client_error`. Migrate them to `@connorhoehn/lvs-client`.

## Escalation

- If `server_error` dominates AND `lvs_worker_restart_total` is increasing on the same pod, the mediasoup worker is crashing. Restart the pod (`kubectl delete pod -n live-streaming sfu-N`; the preStop hook drains it first) and file a task with the pod's `kubectl describe` output and a 30-minute Prometheus snapshot.
- If the alert started within minutes of a deploy or env-var change, suspect the change. Roll back first; investigate from the rollback baseline.
- If the success rate drops below 0.5 across all pods at once, the cluster is degraded. Check Redis (`kubectl exec -n live-streaming deploy/redis -- redis-cli ping`; the SFU image has no `redis-cli`) and distributed-core gossip (`scripts/validate-dcore-gossip.sh`).

## Related runbooks

- [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md) — if `rejected_capacity` is the dominant failure class
- [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md) — post-WHIP fan-out delivery failures (viewer side)
- [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md) — post-stop recording finalize tail
- [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md) — if `unavailable` from draining pods is the dominant non-success class
- [RUNBOOK-CORRELATE-FAILED-JOIN.md](RUNBOOK-CORRELATE-FAILED-JOIN.md) — single-session traceparent correlation when the failure is not cluster-wide
