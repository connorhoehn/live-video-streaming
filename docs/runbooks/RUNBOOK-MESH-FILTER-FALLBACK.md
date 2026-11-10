# RUNBOOK — mesh fan-out filter falling back

**Pages**:
- `MeshFilterFallbackAll` (critical) — `sum(rate(sfu_mesh_pipe_open_total{reason="fallback_all"}[5m])) > 0` for 0m.
- `MeshFilterMembershipUnknownRate` (warning) — `membership_unknown` reason share of `sfu_mesh_pipe_open_total` > 5% for 2m.

**What it means**: The producer-side mesh pipe is supposed to fan out a new producer only to the pods that actually have a viewer for the arn. The decision is made by `RoomMembership.getViewerPodsForArn(arn)` (always on when the pod has a RoomMembership). When the filter cannot answer with confidence — no RoomMembership, membership read threw, or membership returned an empty set with no signal — `MeshPipeManager` opens the pipe to ALL peer pods and labels the metric with the reason. In user terms: the SFU is silently behaving like an unfiltered N×N mesh, which works but blows up bandwidth and per-pod transport count under fan-in.

The two alerts in this runbook share root-cause space and triage steps; the difference is whether the fallback is total (`fallback_all`) or correlated with Redis errors (`membership_unknown`).

This is **distinct** from:
- `SfuConsumerWiringSkew` ([RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md)) — per-pod consumer-wiring completeness, not producer-side filter health.
- `PipeOrphanTargets` ([RUNBOOK-PIPE-ORPHAN-TARGETS.md](RUNBOOK-PIPE-ORPHAN-TARGETS.md)) — the receiver-side symptom of the filter targeting the wrong pod.

## Symptoms a user reports

- "After we turned the filter on, cross-pod bandwidth didn't drop."
- "Pod `sfu_pod_transport_count` is climbing again on idle pods."
- "Recording / DVR is fine but the cluster CPU graph looks like the filter is off."

The user rarely surfaces this directly — it's an internal observability gap. Treat the page as authoritative.

## Triage — 3 steps

### 1. Confirm which reason is dominant

```promql
# Reason distribution over the last 5m
sum by (reason) (rate(sfu_mesh_pipe_open_total[5m]))
```

- `viewer_bound` only → filter is healthy, alert is stale. Skip to "Stale series."
- `fallback_all` non-zero → critical path. Go to step 2.
- `membership_unknown` >5% → step 3.
- `no_filter` only → the filter had nothing to decide with (no RoomMembership wired). The alert does not fire on this reason, because `fallback_all` is a different one. The `MESH_FANOUT_FILTER_ENABLED` env flag was deleted on 2026-06-09 (`src/mesh/MeshPipeManager.js`); the filter is always on and cannot be switched off by env.

### 2. For `fallback_all`: find the trigger

`fallback_all` is emitted when `getViewerPodsForArn` returned an empty set AND the producer has no co-located viewer. Two common triggers:

- **RoomMembership not recording WHEP joins.** Check that viewer sets exist for the arn: `kubectl exec -n live-streaming deploy/redis -- redis-cli SMEMBERS "lvs:room-viewers:<arn>"`. An empty set while viewers are connected means the writer side is broken; file a defect. The `MESH_FANOUT_FILTER_ENABLED` env flag was deleted on 2026-06-09 (`src/mesh/MeshPipeManager.js`); the filter is always on and cannot be switched off by env.
- **WHIP/WHEP race.** Producer arrives before any viewer has POSTed WHEP. Fix is for the gateway to admit viewers first, or for membership to seed on stage-join, not on WHEP. File a hub task with the WHIP/WHEP timing dump.

### 3. For `membership_unknown`: check Redis

```bash
kubectl exec -n live-streaming deploy/redis -- redis-cli ping
kubectl exec -n live-streaming deploy/redis -- redis-cli --latency -i 1
```

If Redis is up but `--latency` shows >50ms p99, the membership read is timing out. The filter is correctly failing safe (fan-to-all), but you should still chase the Redis health issue — it will hurt other subsystems too. Cross-check `sfu_redis_command_duration_seconds` if exported.

## Recovery actions

- **Immediate (any reason)**: none by configuration. `fallback_all` already is the safe unfiltered fan-out (expensive, not broken); the old `MESH_FANOUT_FILTER_ENABLED=false` switch no longer exists.
- **`fallback_all` from missing membership writes**: find why the WHEP admission path is not calling `RoomMembership.markPodHasViewerForArn` fix it, and verify `lvs:room-viewers:<arn>` keys appear in Redis.
- **`membership_unknown` from Redis**: page Redis owner; the filter will self-recover when Redis health is restored. No SFU action needed beyond watching the rate.

## Escalation

- If both alerts fire simultaneously, treat as a critical incident — the filter is fully degraded and you're carrying full N×N traffic. Page on-call SFU + Redis owners.
- If `fallback_all` clears within 5 minutes of a deploy, suspect the deploy. Roll back as the first move.
- If the rate is steady and low (e.g. one fallback every few minutes), it's a long-tail race; file a hub task with the producer arn + timing dump, don't page.

## Stale series

`sfu_mesh_pipe_open_total` is a counter; series persist across pod lifetimes inside Prometheus. If the alert fires on a `reason="fallback_all"` increase that lines up with the last pod restart, the count is real but the cause may be a single startup window where the filter ran before membership warmed. Acceptable below 1 event per pod-restart; file a hub task if it's more.

## Related

- `RUNBOOK-PIPE-ORPHAN-TARGETS.md` — receiver-side complement (pods receiving piped producers they shouldn't).
- `RUNBOOK-FANOUT-SKEW.md` — per-pod consumer-wiring completeness (the user-visible failure mode if the filter is wrong AND piping breaks too).
