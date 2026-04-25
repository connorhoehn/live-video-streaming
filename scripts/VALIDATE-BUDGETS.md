# Validate-Script Budgets

Tracking how the SLOs measured by `scripts/validate-*.sh` should
tighten as the `distributed-core` migration phases land. Each entry
is `(env var, default, target after phase)`.

Update the defaults in lockstep with phase landings; failing budgets
in CI are the early-warning that a phase didn't land its claimed
improvements.

## validate-pod-kill.sh — channel time-to-recovery after owner pod kill

| Phase     | TTR_BUDGET | Why |
|-----------|------------|-----|
| current   | **>60s** (measured 2026-04-25)  | Run on fresh image `tilt-f1d27755f0b14b8a` exceeded the 60s budget at all 18 retry attempts. Real baseline is dominated by 30s Redis owner-key TTL + wcli WHIP retry cadence; the 60s budget was optimistic. Bump `TTR_BUDGET=120` for honest pre-migration runs until phase 2 lands. |
| phase 1   | >60s       | No change — failure detection swap doesn't shorten the TTL-based recovery path by itself. |
| phase 2   | 12s        | `FailureDetector` (6s to DEAD) + `AutoReclaimPolicy` (500ms jitter) + ~5s WHIP retry. |
| phase 3   | 8s         | `LeastLoadedPlacement` re-claim is fast; client retry remains the dominant factor. |

## validate-rolling-restart.sh — does a publish stream survive `kubectl rollout restart statefulset/sfu`

| Phase   | Outcome      | Why |
|---------|--------------|-----|
| current | clean-failure | WHIP/WHEP have no migration path; client gets a clean WHIP error and reconnects. |
| phase 2 | survived     | After ResourceRouter's transfer() and graceful drain, the new owner pod takes over before the old one terminates. |
| phase 3 | survived (no audible glitch) | Producer/consumer migration with key-frame request makes the gap inaudible. |

`ROLLOUT_TIMEOUT` env (default 300s) bounds the `kubectl rollout
status` wait — leave at 300s indefinitely; the cap is "did it
finish at all", not an SLO target.

## validate-scale-up.sh — placement of new channels after scale-up

| Phase   | Assertion | Why |
|---------|-----------|-----|
| current | ≥1 post-scale channel lands on a NEW pod. | Sufficient to prove WHIP routing reaches new replicas. No balance assertion. |
| phase 3 | New channels distribute proportionally to capacity (within ±20% of mean). | `HashPlacement` or `LeastLoadedPlacement` is the new default. |
| phase 3+ | Existing channels rebalance after scale-up (within 60s, ±20% of mean). | Requires upstream `RebalancePolicy` (see chapter 5 of proposal). |

`READY_TIMEOUT` env (default 180s) bounds StatefulSet ready-wait —
leave at 180s; tightening is k8s scheduler latency, unrelated.

## validate-recording.sh — recording survival after pod restart

| Phase   | Outcome | Why |
|---------|---------|-----|
| current | recording 404s if the stamping pod is dead. | `findRecordingOwner` 307-redirects to a dead pod. |
| phase 2 | recording 404s but the dashboard surfaces "stale-leader" badge via the duplicate-claim metric. | TD-6 epoch fencing makes split-brain visible. |
| phase 4 | recording downloads succeed regardless of which pod is alive. | S3-backed storage; `nodeId` stamp becomes irrelevant. |

## How to tighten

1. After landing a migration phase, run the affected validate
   scripts in CI 5–10 times to confirm the new budget is reliably
   met (P95).
2. Update the default in the script header.
3. Update this file.
4. Bump the budget table in
   `docs/proposals/distributed-core-integration/04-migration-phases.md`
   "Definition of done" so the next phase has the new baseline.
