# RUNBOOK — pipe orphan targets

**Page**: `PipeOrphanTargets` — `max by (node_id) (sfu_pipe_orphan_targets) > 0` for 90s.

**What it means**: This pod is the *receiver* of one or more cross-pod producer pipes (mesh fan-out) for an arn that has **zero local consumer transports**. The producer-side pod thought a viewer for the arn lived here and opened a PipeTransport accordingly. The result is RTP arriving on this pod with nowhere to go — wasted CPU and bandwidth, and a small per-producer memory footprint that grows until the filter is corrected.

The root cause is almost always a `RoomMembership` leak on the producer-side pod: stale viewer entries that weren't tombstoned when the viewer left or moved, or dead-pod entries that weren't GC'd after a peer pod exited unclean.

This is **distinct** from:
- `MeshFilterFallbackAll` / `MeshFilterMembershipUnknownRate` ([RUNBOOK-MESH-FILTER-FALLBACK.md](RUNBOOK-MESH-FILTER-FALLBACK.md)) — producer-side filter failing OPEN (fan to all). This runbook is for the filter failing CLOSED (targeting a stale pod).
- `SfuConsumerWiringSkew` ([RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md)) — viewers on this pod not wired to a producer that DID arrive. Orphan-targets is the inverse: producer arrived, viewers don't exist.

## Symptoms a user reports

- Usually none directly — this is an internal-health page.
- Indirect: "Cluster bandwidth is higher than expected for the active session count."
- Indirect: `sfu_pod_transport_count` rising on a pod that isn't admitting new WHEP requests.

## Triage — 3 steps

### 1. Identify the orphaned arns on the firing pod

```bash
POD=<node_id from alert>
kubectl exec -n live-streaming "$POD" -- curl -s \
  -H 'Authorization: Bearer admin' \
  http://localhost:3001/api/debug/pipes \
  | jq '.[] | select(.localConsumers == 0) | {arn, producerId, sourceNodeId, openedAtMs}'
```

(If `/api/debug/pipes` is not exposed on the running image, fall back to logs: filter `msg=="piped producer received"` for the firing pod over the alert window and group by arn.)

Each entry tells you which **source pod** sent the orphan pipe. That source pod is where the membership leak lives.

### 2. Inspect the source pod's RoomMembership for the leaked entry

```bash
SOURCE=<sourceNodeId from step 1>
kubectl exec -n live-streaming "$SOURCE" -- redis-cli -h redis \
  ZRANGE "room:viewers:<arn>" 0 -1 WITHSCORES
```

Each entry is `<pod_id> <unix_ms_last_seen>`. The leak is whichever entry points at the *firing* pod (the orphan target). If the score is far in the past (>5 minutes), the entry was never tombstoned on viewer leave. If the entry's pod_id corresponds to a pod that no longer exists, dead-pod GC didn't run.

### 3. Decide: mitigate or escalate

- **Mitigate (transient leak)**: delete the offending membership entry manually.
  ```bash
  kubectl exec -n live-streaming "$SOURCE" -- redis-cli -h redis \
    ZREM "room:viewers:<arn>" "<stale_pod_id>"
  ```
  The next producer event will re-evaluate the membership set; orphan pipes already open will close on their next idle sweep (default 60s).
- **Escalate (systemic)**: if multiple arns are leaking simultaneously, or the firing-pod gauge climbs back up within minutes of manual cleanup, the tombstone path is broken. File a hub task with the producer-side `WHEP session cleanup triggered` log search (its absence is the smoking gun) and page the SFU owner.

## Recovery actions

- **Manual cleanup**: see step 3 mitigation above. Resolves a single leaked entry.
- **Force close orphan pipes**: `POST /api/debug/pipes/close-orphans` on the firing pod (if exposed). Closes all PipeTransports where `localConsumers == 0`. Producer-side will reopen on demand once membership is correct.
- **Rolling restart of the source pod**: nuclear option — drops the source pod's in-memory membership cache, forces a re-read from Redis. Use only if many arns are affected on a single source.

## Escalation

- If the gauge is high (>10) on a single pod, the source pod's membership table is severely stale. Restart the source.
- If the gauge bounces between several pods, dead-pod GC on the cluster scheduler is broken. Cross-check `sfu_node_total_*` (cluster-metrics) for pods that show "removed" but still appear in any membership set.
- If the gauge stays at exactly 1 for hours and resists manual cleanup, suspect a sticky producer that's continuously republishing. Look at `sfu_whip_duration_seconds_count` for the arn — a steady WHIP refresh loop will keep re-creating the orphan pipe.

## Stale series

`sfu_pipe_orphan_targets` is a gauge; it's recomputed each scrape from live pipe state. There should be no "stale series" — if the alert fires, the count is currently >0. If it self-resolves before you finish triage, that's the source pod's idle sweep closing the pipe; no action needed beyond logging the incident.

## Related

- `RUNBOOK-MESH-FILTER-FALLBACK.md` — the producer-side complement (filter failing open vs. this runbook's filter failing closed).
- `RUNBOOK-FANOUT-SKEW.md` — what users see when the filter targets the *wrong* pod and viewers on the *right* pod see black tiles.
