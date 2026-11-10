# RUNBOOK — proxy hop errors

**Page**: `SfuProxyHopErrorRate` — `sum(rate(channel_forward_proxied_total{status="error"}[5m])) / clamp_min(sum(rate(channel_forward_proxied_total[5m])), 1e-9) > 0.05` for 2m.

**What it means**: More than 5% of cross-pod WHIP/WHEP proxy hops are failing (5 minute window, sustained for 2 minutes). When a WHIP or WHEP request arrives on a non-owner pod, the placement pipeline forwards it to the owner pod via an internal HTTP proxy call (`channel_forward_proxied`). A `status="error"` outcome means the proxy call returned a non-2xx response or the TCP connection to the target pod failed entirely. In user terms: "a publish or subscribe attempt silently fails" rather than being redirected to success.

This metric is **distinct** from:
- `channel_claim_redirect_loop_avoided_total` — the loop circuit-breaker (placement decision layer, before proxy; see [RUNBOOK-CLAIM-REDIRECT-LOOPS.md](RUNBOOK-CLAIM-REDIRECT-LOOPS.md))
- `sfu_whip_duration_seconds_count{outcome="proxied"}` (and the `sfu_whep_` twin) — requests this pod forwarded to the owner (the universe; this runbook is about failures within that universe). A non-owner pod that may not forward answers 503 and records `outcome="unavailable"` instead: that is what happens to every proxied hop when `LVS_PICKOFF_SECRET` is unset, because unsigned hop markers are not trusted (Secret `sfu-secrets`, key `pickoff-secret`, see `k8s/README.md`)
- `sfu_admission_gate_redirect_chain_length` — hop-depth for successful chains (see [RUNBOOK-ADMISSION-REDIRECT-CHAIN.md](RUNBOOK-ADMISSION-REDIRECT-CHAIN.md))

## Symptoms a user reports

- "I tried to start broadcasting and got a 502 / 504 error."
- "Joining the call worked for the first few people but not for me."
- "The gateway returned an error after about 5 seconds — looks like a timeout."
- "Some pods are fine but one pod is failing all cross-pod joins."

## Triage — 3 steps

### 1. Identify the failing hop direction and scope

```promql
# Error rate broken down by source pod (pod that is doing the forwarding)
sum by (pod) (rate(channel_forward_proxied_total{status="error"}[5m]))
  /
clamp_min(sum by (pod) (rate(channel_forward_proxied_total[5m])), 1e-9)
```

If errors are isolated to one source pod, the problem is likely that pod's ability to reach peers (DNS, CNI, or iptables on the node). If errors span all pods, the destination pod (the owner) is unreachable cluster-wide.

```bash
# Find the destination pods involved in recent proxy errors
kubectl logs -n live-streaming -l app=sfu --tail=20000 \
  | jq -c 'select(.subsystem=="channel-router" and .status=="error") | {pod: .nodeId, target: .targetNodeId, arn: .arn, err: .err}' \
  | head -20
```

### 2. Test connectivity between pods

If a specific source → target pair is erroring, test the network path directly:

```bash
# From the source pod, test HTTP reach to the target pod's internal address
SRC=<source-pod>
TARGET_ADDR=<target pod's cluster-internal IP, from /api/debug/cluster-membership>

kubectl exec -n live-streaming "$SRC" -- curl -sv --max-time 5 \
  http://"$TARGET_ADDR":3001/api/health/live
```

A connection refused means the target pod is down or its service port changed. A timeout means a CNI or network policy is blocking. A 502/503 from the target means the target is alive but rejecting (admission gate saturated, draining, or mediasoup worker crashed).

```bash
# Confirm which pods dcore gossip thinks are alive vs. what k8s reports
kubectl exec -n live-streaming sfu-0 -- curl -s \
  -H 'Authorization: Bearer '"$ADMIN_TOKEN" \
  http://localhost:3001/api/debug/cluster-membership \
  | jq '.members[] | {id, address, lastSeenMs, status}'

kubectl get pods -n live-streaming -l app=sfu -o wide
```

A pod that k8s reports as `Running` but that dcore gossip shows with `lastSeenMs > 30000` is the zombie: cluster membership thinks it's alive but it stopped participating in gossip. This is the canonical cause of cross-pod proxy errors.

### 3. Confirm the proxy target is the actual owner

If connectivity is fine but errors persist, the destination pod may be correctly reached but refusing the proxied request because it also is not the owner (the CRDT entity registry is stale):

```promql
# Proxy errors broken down by HTTP status code returned by the target pod
sum by (statusCode) (rate(channel_forward_proxied_total{status="error"}[5m]))
```

- `statusCode=404` on the target → the target pod does not have this ARN in its local registry. The CRDT entity ownership record is stale; the owner pod may have been replaced.
- `statusCode=503` on the target → the target pod is alive but at capacity or draining. Normal if that pod was just drained; check [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md).
- `statusCode=0` (connection error / timeout) → TCP-level failure; focus on network path (step 2).

## Likely causes

1. **Pod restart / replacement without gossip convergence** — dcore gossip has a heartbeat interval (default 5s) and a failure-detector threshold. Between the old pod dying and gossip propagating the removal, other pods may still proxy to the old pod's address. This produces a brief error burst that self-resolves within one gossip round (~15s). If it is sustained, gossip has not converged.

2. **Network policy blocking pod-to-pod HTTP** — a new `NetworkPolicy` or CNI change may be blocking port 3001 between pods. Symptom: `curl` from the source pod times out (not connection refused). Check CNI logs and `kubectl describe networkpolicy -n live-streaming`.

3. **Target pod at capacity and returning 503** — admission gate is full; the target pod correctly rejects proxied requests. This looks like proxy errors but the root cause is capacity. Check `sfu_pod_transport_count` on the target. Pivot to [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md).

4. **CRDT entity registry stale after rolling restart** — a pod that replaced a crashed owner may not have re-claimed the ARN fast enough, leaving a gap where no pod is the registered owner. Proxied requests to the stale address get `404`. Resolves when the replacement pod processes the first WHIP/WHEP for the ARN and re-claims.

5. **Cluster coordination unavailable** — Redis is unreachable or the distributed-core gossip layer is partitioned. All placement and proxy decisions degrade. Check Redis health first:

   ```bash
   kubectl exec -n live-streaming deploy/redis -- \
     redis-cli ping
   ```

## Mitigation

**A — Transient gossip lag (brief pod replacement):**

Wait one gossip convergence window (~30s). If the alert clears within 2 minutes of a pod event (restart, scale-out), no action is needed. Monitor `channel_forward_proxied_total{status="error"}` rate to confirm it drops back to zero.

**B — Zombie pod in dcore gossip:**

If a pod appears alive in gossip but is unreachable (step 2 timeout), force its removal by deleting the k8s pod object. k8s will restart it or replace it; once the new pod registers in gossip the stale entry is evicted.

```bash
kubectl delete pod -n live-streaming <zombie-pod>
```

After the replacement pod is `Running`, confirm gossip converges:

```bash
kubectl exec -n live-streaming sfu-0 -- curl -s \
  -H 'Authorization: Bearer '"$ADMIN_TOKEN" \
  http://localhost:3001/api/debug/cluster-membership \
  | jq '[.members[] | {id, status, lastSeenMs}]'
```

**C — Network policy blocking pod-to-pod:**

If the issue is a network policy, adding a rule that allows TCP 3001 between pods in the `live-streaming` namespace is the fix. This requires cluster-admin ops and is outside the SFU's control. Escalate to the platform/infra team with the output of:

```bash
kubectl describe networkpolicy -n live-streaming
kubectl exec -n live-streaming sfu-0 -- curl -sv --max-time 3 \
  http://<target-pod-ip>:3001/api/health/live 2>&1
```

**D — Target at capacity:**

If `statusCode=503` is the dominant error class, the target pod is full. Scale out by bumping HPA `maxReplicas` or temporarily raising `MAX_TRANSPORTS_PER_POD`, then restart the saturated pod last. See [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md).

## Escalation

- If `> 20%` of proxy hops are erroring cluster-wide and Redis ping is failing, the cluster is in a full degraded state. Page the operator immediately with: Redis ping result, `kubectl get pods -n live-streaming`, and dcore cluster-membership snapshot from any pod.
- If error rate is steady at 5–10% with no pod churn and Redis is healthy, the CRDT entity registry may have a systematic stale-entry bug. Capture `/api/debug/state` (cluster-wide via `/api/debug/aggregate`) and file a hub task with the ARNs where the source pod's ownership record does not match the target pod's local claim.
- If the alert fires only during rolling restarts, it is expected behavior (gossip convergence lag). Consider extending the preStop hook drain window (`DRAIN_TIMEOUT_MS`) to allow gossip to remove the pod before the node starts routing to its successor.

## Related

- `RUNBOOK-CLAIM-REDIRECT-LOOPS.md` — placement oscillation (loops before the proxy hop)
- `RUNBOOK-ADMISSION-REDIRECT-CHAIN.md` — how many hops it takes to get to a successful claim
- `RUNBOOK-ADMISSION-GATE-SATURATED.md` — 503s from the target pod (capacity, not connectivity)
