# RUNBOOK — claim redirect loops

**Page**: `SfuClaimRedirectLoopRising` — `sum(rate(channel_claim_redirect_loop_avoided_total[5m])) > 0.1` for 2m.

**What it means**: The placement pipeline has hit the redirect-loop circuit-breaker more than 0.1 times/sec over the last 5 minutes. When a WHIP/WHEP request follows 307 redirects between pods and would recurse past a fixed depth, `ChannelRouter` detects the cycle and **force-claims the channel locally** on the current pod rather than redirecting again. The metric counts those forced local claims. A rising rate means placement is oscillating: pod A redirects to pod B, pod B redirects back to pod A, and the breaker fires repeatedly.

This metric is **distinct** from:
- `sfu_admission_gate_redirect_chain_length` — measures hop depth before a successful claim (see [RUNBOOK-ADMISSION-REDIRECT-CHAIN.md](RUNBOOK-ADMISSION-REDIRECT-CHAIN.md))
- `channel_forward_proxied_total{status="error"}` — counts proxy hops that fail mid-flight (see [RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md))
- `sfu_placement_decision_total` — counts all placement decisions, not just loop-avoidance breaks

## Symptoms a user reports

- Usually invisible to users individually — the loop-breaker force-claims locally, so the session succeeds.
- Indirect: "Latency on join is higher than usual" (extra redirect RTTs before the breaker fires).
- Indirect: "Room affinity seems wrong — some publishers and viewers are on different pods."
- At sustained high rates: sessions land on non-affine pods, fan-out mesh pipes multiply, `sfu_pipe_orphan_targets` may rise as a secondary effect.

## Triage — 3 steps

### 1. Confirm rate and trend

```promql
# Loop-avoided events per second over last 30m, 1m resolution
sum(rate(channel_claim_redirect_loop_avoided_total[1m]))
```

If the rate is a brief transient (spike then drops) it is likely a thundering-herd on a new room. If it is **sustained above 0.1/s for more than 5m**, the room-affinity vs. load-aware scoring is oscillating.

```bash
kubectl logs -n live-streaming -l app=sfu --tail=20000 \
  | jq -c 'select(.msg | test("redirect.loop|loop.avoided|force.claim"))'
```

Each forced local claim is logged at `warn` level with the `arn` and the hop depth reached. Count how many distinct ARNs appear — a single hot channel vs. the whole cluster oscillating require different responses.

### 2. Inspect the placement scoring balance

The loop typically means pod A's `LVS_AFFINITY_BONUS` for an arn pushes it toward pod B, but pod B's load score is high enough to redirect back to pod A, and vice versa. Inspect each pod's view of the cluster load:

```promql
# Per-pod load score (transport count as fraction of cap) — all pods
sum by (pod) (sfu_pod_transport_count) / 1000
```

```bash
# Check what affinity entries each pod holds for the looping arn
kubectl exec -n live-streaming sfu-0 -- curl -s \
  -H 'Authorization: Bearer '"$ADMIN_TOKEN" \
  http://localhost:3001/api/debug/state \
  | jq '.channelRouter.affinityRegistry | to_entries[]
        | select(.value.arn == "<arn>")'
```

If the affinity registry shows two different pods claiming ownership for the same ARN across different pods (split brain in the CRDT entity registry), that is the root cause. Proceed to mitigation step B.

### 3. Check the anti-stampede saver interaction

The anti-stampede saver fires when many concurrent requests arrive for the same new ARN and all try to redirect simultaneously. Check:

```promql
# Anti-stampede saves rate (should be low outside burst windows)
sum(rate(sfu_placement_anti_stampede_saves_total[5m]))
```

```bash
kubectl logs -n live-streaming -l app=sfu --tail=10000 \
  | jq -c 'select(.msg | test("anti.stampede|stampede.gate"))' \
  | head -20
```

A stampede saver spike coinciding with the redirect-loop metric suggests a burst of new channel creates. This is transient and self-resolves once the entity registry converges.

## Likely causes

1. **`LVS_AFFINITY_BONUS` too high relative to `REDIRECT_MARGIN`** — the bonus for routing to the existing owner pod outweighs the redirect-avoidance margin, so both pods keep bouncing requests. Lower the affinity bonus or raise `REDIRECT_MARGIN` (code constants, see mitigation A).

2. **CRDT entity registry split-brain** — two pods both believe they own the ARN, each redirecting the other back. Caused by a gossip partition or a pod restart that re-claimed before the old entry expired. The CRDT should self-heal; if it doesn't, forcibly delete the stale entry (see mitigation B).

3. **Thundering herd on a new room** — many concurrent WHIP/WHEP requests for an ARN that has no owner yet. The first N requests all redirect simultaneously before any claim settles. The anti-stampede gate limits this but a very large burst can overwhelm it. Transient; no action needed if rate falls within 2-3 minutes.

4. **Uneven pod load during a rolling restart** — a new pod has zero load score and becomes a redirect magnet. Existing pods redirect to it; the new pod (not yet warmed up) defers back. Resolves as the pod warms and takes sessions.

5. **`MEDIASOUP_WORKERS` pinned too low on a multi-CPU node** — a single worker saturates CPU while transport count is still low, making the pod look healthy by transport metrics but degraded in practice. Placement keeps sending new sessions there; WHIP fails → the pod re-routes → loop.

## Mitigation

**A — Tuning (transient oscillation):**

Lower the affinity bonus or raise `REDIRECT_MARGIN`. A ratio of `AFFINITY_BONUS / REDIRECT_MARGIN` between 0.5 and 0.8 is generally stable. These are not environment variables: `LVS_AFFINITY_BONUS`, `REDIRECT_MARGIN` and the anti-stampede gate were baked into the code on 2026-06-09 (`src/utils/constants.js`, `src/cluster/ChannelRouter.js`, `src/cluster/strategies/load-aware.js`), so setting them in `sfu-env-patch.yaml` does nothing. Changing them is a code change and a new image. Until then, scaling out (more headroom per pod) is the operational lever.

**B — CRDT split-brain (ownership conflict):**

Identify the conflicting pod and force the entity registry to converge by restarting the pod that holds the stale entry. The surviving pod's CRDT will re-claim cleanly.

```bash
# Find the conflicting pod from the debug endpoint
for POD in $(kubectl get pods -n live-streaming -l app=sfu -o name); do
  kubectl exec -n live-streaming "$POD" -- curl -s \
    -H 'Authorization: Bearer '"$ADMIN_TOKEN" \
    http://localhost:3001/api/debug/state \
    | jq --arg p "$POD" '"pod:" + $p + " owner:" + (.channelRouter.affinityRegistry["<arn>"].ownerPod // "none")'
done

# Restart the pod with the stale entry
kubectl delete pod -n live-streaming <stale-pod>
```

**C — Stampede burst (new room):**

Wait 2-3 minutes. The anti-stampede gate will hold and the entity registry will converge. No action required unless the rate persists beyond one convergence window.

## Escalation

- If the rate stays above 0.5/s for >10 minutes, the affinity registry is in a durable oscillation. Page the SFU operator with: prometheus snapshot of `channel_claim_redirect_loop_avoided_total` rate + `sfu_placement_decision_total` by outcome + the output of `/api/debug/state` from two pods that are bouncing each other.
- If loop-avoidance coincides with `SfuConsumerWiringSkew` firing on the same ARN, viewers are landing on non-affine pods. The force-claimed pod does not have a producer for the ARN — fan-out mesh pipes will be created. Confirm mesh pipe health via [RUNBOOK-PIPE-ORPHAN-TARGETS.md](RUNBOOK-PIPE-ORPHAN-TARGETS.md).
- If the alert fires immediately after a dcore distributed-core version bump or after changing any `LVS_AFFINITY_*` env var, roll back the change.

## Related

- `RUNBOOK-ADMISSION-REDIRECT-CHAIN.md` — redirect chain depth (how long the chain gets before a claim)
- `RUNBOOK-PROXY-HOP-ERRORS.md` — proxy hops that fail mid-flight vs. this runbook's successful-but-redundant hops
- `RUNBOOK-PIPE-ORPHAN-TARGETS.md` — secondary effect when force-claims land sessions on non-affine pods
