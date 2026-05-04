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

| Phase     | Outcome                    | Measured / Why |
|-----------|----------------------------|-----|
| current   | **silent-failure (measured 2026-04-26)** | Run on fresh image `tilt-f1d27755...`. Rollout completed in **17s**, all 3 pods recreated. The wcli `wcli` process kept running with no visible error, but **no producer was registered on the post-rollout pod** — the SFU lost the publish silently. Worst possible failure mode: client thinks it's publishing, no one is consuming. The migration motivation in concrete form. |
| phase 2   | survived                   | After ResourceRouter's `transfer()` and graceful drain, the new owner pod takes over before the old one terminates. |
| phase 3   | survived (no audible glitch) | Producer/consumer migration with key-frame request makes the gap inaudible. |

`ROLLOUT_TIMEOUT` env (default 300s) bounds the `kubectl rollout
status` wait — leave at 300s indefinitely; the cap is "did it
finish at all", not an SLO target.

## validate-inband-metadata.sh — server-side proof that hub#148's ID3 remux works

POSTs a known payload to `/api/channels/<arn>/timed-metadata`, waits for
the next .ts segment, and asserts via ffprobe + binary grep that the
payload bytes landed in a data stream of the segment. Server-side only —
does NOT exercise an actual `@amazon-ivs/player` (that wants a browser).
If this passes but VNL's AdOverlay doesn't fire, the gap is on the player
side (likely ID3-on-private-PID semantics); if this fails, the encoder
recipe in `src/hls/Id3SegmentInjector.js` needs ffmpeg-arg tweaks.

| Phase     | Outcome                              | Why |
|-----------|---------------------------------------|-----|
| current   | **PASSES iff** the encoder actually mux'es ID3 onto the segment data stream. Requires `HLS_INBAND_METADATA_ENABLED=true`. | Filed under hub#153 follow-up to #148. |
| follow-up | A second smoke against a real IVS Player to confirm `TEXT_METADATA_CUE` fires (hub#153 acceptance §5). |

Env: `PAYLOAD` (default `validate-inband-<random>`), `SEG_WAIT_SECS`
(default 20), `PUBLISH_SECS` (default 60).

## validate-sustained-load.sh — capacity-discovery soak

Spawns N publishers × M viewers, soaks DURATION_SEC, reads
`/api/metrics` every SAMPLE_INTERVAL_SEC, fails on (a) any 5xx in
the wcli driver logs or (b) per-pod CPU > CPU_BUDGET_PCT.

Capacity-discovery: the FIRST run against any cluster is expected
to find the limit. Treat the first measurement as the new baseline
for that cluster.

| Phase     | Default knobs                                    | Why |
|-----------|---------------------------------------------------|-----|
| current   | N_PUBLISHERS=10, M_VIEWERS=50, DURATION_SEC=180, CPU_BUDGET_PCT=90 | Starts modest. Tilt-on-laptop should pass; bare-metal can rerun with N=50, M=500 to find the real ceiling. |
| post-baseline | use the prior run's measurements as the new defaults. Once published, regressions trigger a CI red. | This script is the "what can the cluster carry?" forcing function called out in handoff#56. |

`REPORT_PATH` (default `/tmp/sustained-load-<ts>.json`) holds the
structured result for diff'ing run-over-run.

## validate-scale-up.sh — placement of new channels after scale-up

| Phase     | Assertion                                            | Measured / Why |
|-----------|------------------------------------------------------|-----|
| current   | **0/6 post-scale channels reached new pod** (measured 2026-04-26) | Scaled `sfu` 2→4 replicas. New `sfu-3` came Ready, but of 6 post-scale channels created with WHIP requests round-robined across sfu-0..3, NONE landed on sfu-3 (one was "unresolvable" — sfu-3 podIP not yet in DNS at the moment of the script's lookup; the other 5 landed on existing pods). Confirms first-WHIP-wins client-side selection: scale-up is invisible to channel placement until phase 3 lands HashPlacement. |
| phase 3   | New channels distribute proportionally to capacity (within ±20% of mean). | `HashPlacement` or `LeastLoadedPlacement` is the new default. |
| phase 3+  | Existing channels rebalance after scale-up (within 60s, ±20% of mean). | Requires upstream `RebalancePolicy` (see chapter 5 of proposal). |

> **Script note**: validate-scale-up.sh originally used bash 4+ `mapfile`,
> which fails on macOS bash 3.2. Fixed in the same commit as this update
> with a portable `read`-loop.

`READY_TIMEOUT` env (default 180s) bounds StatefulSet ready-wait —
leave at 180s; tightening is k8s scheduler latency, unrelated.

## validate-recording.sh — recording survival after pod restart

| Phase   | Outcome | Why |
|---------|---------|-----|
| current | recording 404s if the stamping pod is dead. | `findRecordingOwner` 307-redirects to a dead pod. |
| phase 2 | recording 404s but the dashboard surfaces "stale-leader" badge via the duplicate-claim metric. | TD-6 epoch fencing makes split-brain visible. |
| phase 4 | recording downloads succeed regardless of which pod is alive. | S3-backed storage; `nodeId` stamp becomes irrelevant. |

## validate-partition.sh — network partition split-brain prevention (Phase 2)

Multi-pod network partition canary: isolates one pod (minority) from two
pods (majority) via iptables, verifies Raft consensus prevents split-brain
(exactly ONE owner), and measures time-to-recovery (TTR) for new channel
creation on the majority partition.

| Phase   | TTR_BUDGET | Outcome | Why |
|---------|------------|---------|-----|
| phase 2 | **15s** (measured 2026-05-04) | Passes: TTR within budget, split-brain prevented. | Raft election timeout ~5s + FailureDetector deadTimeout 6s + AutoReclaimPolicy jitter 500ms + WHIP retry ~3s. Baseline set post-hub#793 (ResourceRouter + EntityRegistry). |
| phase 3 | 12s | Tighten after load-based placement optimizations reduce reclaim latency. | LeastLoadedPlacement may speed up resource transfer. |

**What it tests:**
- Injects iptables partition on sfu-0 (minority) to block traffic with sfu-1/sfu-2 (majority)
- Verifies majority partition can still create channels and accept WHIP publishes (Raft quorum maintained)
- Measures TTR from partition injection to successful new publish on majority pod
- Split-brain check: queries all 3 pods for active producers, fails if ≥2 pods report ownership

**Requires:** ≥3 sfu replicas (Raft needs majority). Fails fast with clear message if not met.

**Env vars:** `TTR_BUDGET` (default 15s), `PARTITION_DURATION` (default 20s), `NS` (namespace).

## How to tighten

1. After landing a migration phase, run the affected validate
   scripts in CI 5–10 times to confirm the new budget is reliably
   met (P95).
2. Update the default in the script header.
3. Update this file.
4. Bump the budget table in
   `docs/proposals/distributed-core-integration/04-migration-phases.md`
   "Definition of done" so the next phase has the new baseline.
