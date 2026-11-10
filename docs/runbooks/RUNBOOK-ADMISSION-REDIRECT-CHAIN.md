# RUNBOOK — admission redirect chain too long

**Page**: `SfuAdmissionRedirectChainTooLong` — `histogram_quantile(0.99, sum by (le) (rate(sfu_admission_gate_redirect_chain_length_bucket[5m]))) > 2` for 5m.

**What it means**: The p99 of the admission-gate hop-chain length has been above 2 hops for 5 continuous minutes. When a WHIP or WHEP request arrives on a pod that isn't the ARN owner, the placement pipeline issues a 307 redirect. The client (or the internal proxy) follows the redirect to a second pod. The `sfu_admission_gate_redirect_chain_length` histogram records how many hops it took before a claim was accepted. A p99 above 2 means that, at the 99th percentile, clients are bouncing through at least 3 pods before landing. This is a sign of persistent cluster-membership skew: each pod believes a different peer owns the ARN, and they keep passing the request around.

This metric is **distinct** from:
- `channel_claim_redirect_loop_avoided_total` — counts chains that would have looped infinitely and were **force-broken** by the circuit-breaker (see [RUNBOOK-CLAIM-REDIRECT-LOOPS.md](RUNBOOK-CLAIM-REDIRECT-LOOPS.md)). This runbook fires *before* the circuit-breaker becomes necessary — it is the early warning.
- `channel_forward_proxied_total{status="error"}` — proxy hops that fail mid-chain (see [RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md))
- `sfu_placement_decision_total` — counts placement decisions, not hop depth

## Symptoms a user reports

- "Joining is slow — I see the spinner for 3-4 seconds before the video appears."
- "I'm getting multiple 307 redirects before the studio connects."
- "Some joins work in one hop, others take forever."
- At severe p99 (>5 hops): sessions may time out at the client or gateway before a claim settles; user sees a join failure with no clear error.

## Triage — 3 steps

### 1. Confirm depth distribution and identify hot channels

```promql
# Full distribution of chain lengths over last 30m
histogram_quantile(0.50, sum by (le) (rate(sfu_admission_gate_redirect_chain_length_bucket[30m])))
histogram_quantile(0.95, sum by (le) (rate(sfu_admission_gate_redirect_chain_length_bucket[30m])))
histogram_quantile(0.99, sum by (le) (rate(sfu_admission_gate_redirect_chain_length_bucket[30m])))
```

If p50 is 1 (most joins land in one hop) and only p99 is above 2, a small set of ARNs are problematic. If p50 is above 1, the entire cluster has mis-routed placement — likely a gossip or load-scoring issue.

```bash
# Find recent redirect chains > 2 hops in logs
kubectl logs -n live-streaming -l app=sfu --tail=30000 \
  | jq -c 'select(.msg | test("redirect") and (.hopCount // 0) > 2) | {arn, hopCount, nodeId, targetNodeId}' \
  | sort | uniq -c | sort -rn | head -20
```

Group by ARN to identify channels driving the tail. A single channel with a high miss rate points to a CRDT split for that ARN. Many channels with hop counts of exactly 3 points to a load-scoring oscillation across all pods.

### 2. Inspect cluster-membership skew

The most common cause is dcore gossip diverging from actual k8s pod state — pods that exist in gossip but are no longer serving, or new pods that aren't yet in gossip:

```bash
# Compare dcore gossip members vs. k8s running pods
kubectl exec -n live-streaming sfu-0 -- curl -s \
  -H 'Authorization: Bearer '"$ADMIN_TOKEN" \
  http://localhost:3001/api/debug/cluster-membership \
  | jq '[.members[] | {id, address, lastSeenMs, status}]'

kubectl get pods -n live-streaming -l app=sfu \
  -o custom-columns='NAME:.metadata.name,IP:.status.podIP,PHASE:.status.phase,READY:.status.containerStatuses[0].ready'
```

Any gossip member with `lastSeenMs > 15000` and `status != "removed"` is a candidate zombie. Any k8s pod in `Running` state that does not appear in the gossip member list is a candidate newly-spawned pod that hasn't been seen by existing members yet. Both conditions cause the placement strategy to route requests toward a pod that will not accept them.

### 3. Check per-pod placement load scores

Redirect chains lengthen when placement scores are close across pods — the selected pod defers to the next-best pod, which defers again:

```promql
# Per-pod load score (transport count / cap) — all pods
sum by (pod) (sfu_pod_transport_count) / 1000
```

```promql
# Placement decision outcomes — how often is each outcome hit?
sum by (pod, outcome) (rate(sfu_placement_decision_total[5m]))
```

If many pods are at 60–80% capacity and scores are tightly clustered, slight load fluctuations cause the "best" pod to change each evaluation, producing oscillating redirects. The fix is either to scale out (reduce overall utilization) or widen the `REDIRECT_MARGIN` so a pod will not redirect unless its load is significantly worse than the best option.

## Likely causes

1. **Cluster-membership drift (zombie gossip entries)** — dcore gossip includes a pod that is no longer serving. The placement strategy includes it in routing decisions. Requests redirected to it fail or time out, then retry and pick the next pod, and so on. The gossip failure-detector eventually removes the entry, but until then every ARN whose owner was that pod will have long redirect chains.

2. **New-room thundering herd before any pod claims** — a burst of WHIP/WHEP requests for a brand-new ARN arrive before any pod has established ownership. All pods redirect to "the best pod" simultaneously, but that pod is also forwarding to another until one force-claims. The anti-stampede gate limits this to a few seconds; if chains are consistently 3+ hops for new ARNs it may not be firing correctly.

3. **Placement scoring oscillation** — all pods are near the same load level. Each pod computes a slightly different "best pod" from its stale gossip view of the cluster load (`sfu_pod_transport_count` is scraped on a scrape interval, not real-time). The "best pod" changes each request, so sequential requests for the same ARN land on different pods, each redirecting to the next.

4. **Rolling restart mis-sequencing** — during a rolling restart, old pods drain while new pods warm up. For a window, the cluster is half-warmed and load scores are highly asymmetric. The new pod looks underloaded (score ≈ 0) and receives all new requests, immediately becoming overloaded, which pushes requests back to old pods.

5. **`LVS_AFFINITY_BONUS` too low** — if the affinity bonus for routing to the existing owner pod is smaller than the load-score variance across peers, a pod that is the registered owner may lose the placement competition and redirect to a peer. The peer doesn't have the ARN in its local registry → redirect back. Each round trip adds a hop.

## Mitigation

**A — Zombie gossip entry:**

Delete the k8s pod corresponding to the stale gossip member. The gossip failure-detector will remove the entry once the TTL expires, but a manual pod delete is faster and triggers an immediate re-registration from the replacement pod.

```bash
# Identify the zombie by cross-referencing step 2 above
kubectl delete pod -n live-streaming <zombie-pod>

# Confirm gossip converges (lastSeenMs should update or entry removed)
kubectl exec -n live-streaming sfu-0 -- curl -s \
  -H 'Authorization: Bearer '"$ADMIN_TOKEN" \
  http://localhost:3001/api/debug/cluster-membership \
  | jq '[.members[] | {id, status, lastSeenMs}]'
```

**B — Thundering herd on new ARN:**

Wait 30–60 seconds. The anti-stampede gate should absorb the burst and the entity registry will converge on an owner. If it does not converge, check whether the CRDT entity registry is reaching Redis (the anti-stampede gate is always on; there is no env var for it):

```bash
kubectl exec -n live-streaming deploy/redis -- \
  redis-cli ping
```

**C — Load scoring oscillation (all pods near equal load):**

Scale out the cluster to reduce average utilization:

```bash
# Check current replica count and utilization
kubectl get hpa -n live-streaming sfu
kubectl get statefulset -n live-streaming sfu

# Raise maxReplicas if HPA is at ceiling
kubectl patch hpa sfu -n live-streaming --type=merge \
  -p '{"spec":{"maxReplicas":<new-max>}}'
```

Widening `REDIRECT_MARGIN` is the other lever. These are not environment variables: `LVS_AFFINITY_BONUS`, `REDIRECT_MARGIN` and the anti-stampede gate were baked into the code on 2026-06-09 (`src/utils/constants.js`, `src/cluster/ChannelRouter.js`, `src/cluster/strategies/load-aware.js`), so setting them in `sfu-env-patch.yaml` does nothing. Changing them is a code change and a new image.

**D — Affinity bonus tuning:**

If the affinity bonus is too low, raising it lets the registered owner pod win the placement competition even when its load is slightly above average. These are not environment variables: `LVS_AFFINITY_BONUS`, `REDIRECT_MARGIN` and the anti-stampede gate were baked into the code on 2026-06-09 (`src/utils/constants.js`, `src/cluster/ChannelRouter.js`, `src/cluster/strategies/load-aware.js`), so setting them in `sfu-env-patch.yaml` does nothing. Changing them is a code change and a new image.

## Escalation

- If p99 chain length exceeds 5 hops and the rate is not declining, the cluster is in a severe routing degradation. Page the operator with: the histogram distribution query output, `kubectl get pods -n live-streaming -o wide`, and the cluster-membership debug JSON from any two pods.
- If this alert fires simultaneously with `SfuClaimRedirectLoopRising`, the force-breaker is already engaging. Priority shifts to eliminating the oscillation cause (zombie, load skew, or affinity tuning) — the force-breaker is a safety net, not a steady state.
- If chain lengths spike and then immediately correlate with `SfuProxyHopErrorRate` rising, some redirects in the chain are also failing. This combination means some ARNs are not landing at all. Follow the escalation path in [RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md) in parallel.
- After any mitigation action, confirm the histogram p99 drops below 2 over a 5-minute window before declaring recovery:

```promql
histogram_quantile(0.99, sum by (le) (rate(sfu_admission_gate_redirect_chain_length_bucket[5m])))
```

## Related

- `RUNBOOK-CLAIM-REDIRECT-LOOPS.md` — the downstream alarm when chains loop indefinitely (circuit-breaker fires)
- `RUNBOOK-PROXY-HOP-ERRORS.md` — proxy hops failing mid-chain
- `RUNBOOK-ADMISSION-GATE-SATURATED.md` — pod capacity saturation, which can cause redirects as a secondary effect
