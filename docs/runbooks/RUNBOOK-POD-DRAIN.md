# RUNBOOK — Draining an SFU pod

**Use this when:** a rolling restart, a node drain or eviction, a manual pod delete, or a worker restart loop where you want the pod gone. Also covers `MediasoupWorkerRestarting` (`lvs_worker_restart_total` rising).

**What a drain does today, in one paragraph.** The pod stops taking new WHIP and WHEP sessions, leaves load-balancer rotation, tells stage-socket clients to reconnect elsewhere, gives up channel ownership, waits up to 20 s for connected clients and recordings to finish on their own, then finalizes whatever recordings are left and exits. **Live media is not moved.** Publishers and viewers still connected when the wait ends lose their WebRTC session when the workers close, and must publish or subscribe again (their next request lands on another pod). Plan drains for quiet periods, or stop busy streams first (below).

Source: `src/cluster/lifecycle.js` (`createShutdownController`, `gracefulShutdown`), `src/server.js`, `src/api/health.js`, `src/app.js` (`shutdown`), `k8s/base/sfu.yaml`.

---

## The sequence and its timings

`k8s/base/sfu.yaml` sets `terminationGracePeriodSeconds: 60`. Kubernetes counts that from the start of the preStop hook.

| t (s) | Step | Detail |
|---|---|---|
| 0 | **preStop** | `curl -X POST -H "Authorization: Bearer ${OPS_TOKEN:-$ADMIN_TOKEN}" http://localhost:3001/api/admin/lifecycle/drain` then `sleep 5`. The drain route only sets the draining flag. The curl ends in `\|\| true`, so a failed call is silent and the pod still drains at SIGTERM, just without the 5 s head start. |
| 0 | draining flag on | New WHIP POSTs get `503` with `Retry-After: 15`; new WHEP POSTs get `503` with `Retry-After: 5` (body `{"error":"pod draining"}`). Readiness fails with reason `draining`, so the pod leaves Service endpoints. Existing sessions keep running. |
| 5 | **SIGTERM** | A force-exit timer is armed at `DRAIN_TIMEOUT_MS + SHUTDOWN_TEARDOWN_MS` (20 s + 25 s = 45 s, i.e. t≈50). A second SIGTERM/SIGINT exits immediately with code 1. |
| 5 | going-away | Every subscribed stage socket gets `{"type":"server.going-away","reason":"draining","reconnect":true,"retryAfterMs":1000}`. `lvs-client` re-subscribes on another pod when it sees this. |
| 5 | release ownership | Every channel this pod owns is released in the dcore registry and its Redis lease (`lvs:lock:channel-owner:<arn>`) is dropped, so the next WHIP/WHEP for those channels is claimed by another pod instead of being redirected here. |
| 5–25 | wait | Polls every 500 ms until there are no client transports (WHIP publisher and WHEP viewer transports; recording, HLS and tap transports do not count) and no active recordings, or `DRAIN_TIMEOUT_MS` (20 s) passes. Nothing disconnects clients during this wait, and a recording stays active as long as its publisher is connected, so **any live stream makes the wait run the full 20 s.** |
| ≤25 | leave cluster | Releases dcore router claims, deposes singleton elections, releases locks and sends a gossip "leaving" message so peers drop the pod at once instead of after the ~6 s failure-detector timeout. Logs `drain complete`. |
| ≤25 | close stage sockets | Remaining stage sockets are closed with code 1001. |
| ≤25 | `Application.shutdown()` | Stops background loops, stops taps (their Redis records are kept), stops the upload-retry drain (the queue stays in Redis), **finalizes every remaining recording in parallel** (`RecordingManager.stopAll`: SIGTERM ffmpeg, flush, probe, upload, persist), stops HLS muxers one by one, stops the rebalancer and peer-load gossip, stops singletons, releases ownership again, shuts down the dcore cluster, disconnects Redis, closes all mediasoup workers (this is where remaining WebRTC sessions die), closes the HTTP server. Exit code 0. |
| 50 | force exit | If the steps above are not done 45 s after SIGTERM, the process logs `Shutdown exceeded budget, forcing exit` and exits with code 1. |
| 60 | SIGKILL | Kubernetes' backstop. |

An uncaught exception follows a shorter path: draining flag, `Application.shutdown()`, exit 1, with a force exit after `SHUTDOWN_TEARDOWN_MS` (25 s).

### Tuning

| Env var | Default | Effect |
|---|---|---|
| `DRAIN_TIMEOUT_MS` | `20000` | How long to wait for clients and recordings to leave. |
| `SHUTDOWN_TEARDOWN_MS` | `25000` | Extra budget for teardown; the force exit is at the sum of the two. |

Neither is set in any manifest. If you raise them, raise `terminationGracePeriodSeconds` so that `5 + DRAIN_TIMEOUT_MS/1000 + SHUTDOWN_TEARDOWN_MS/1000` stays below it with a few seconds' margin; otherwise Kubernetes sends SIGKILL during recording finalization and the recordings are truncated. A longer wait only helps if clients actually leave during it; it does not move them.

---

## What clients see

- **Publishers (WHIP):** an existing session keeps flowing until the workers close, then ICE fails. A new publish to this pod gets `503 Retry-After: 15`. A publish for a channel owned by another pod is still redirected (307) before the drain check.
- **Viewers (WHEP):** the same; new requests get `503 Retry-After: 5`.
- **Stage socket:** `server.going-away`, then close code 1001.
- **Chat socket:** no notice; it drops when the process exits. Chat clients reconnect to any pod (chat does not depend on channel ownership).
- **HLS:** the playlist on this pod stops updating when its ffmpeg is stopped.
- **Recordings:** finalized and uploaded at shutdown. A failed upload stays in the pod's retry queue (`recording-upload-retry:<nodeId>` in Redis) and the file stays on the pod's `emptyDir`, which is deleted with the pod, so for a pod that is not coming back that file is lost.

---

## Probe endpoints

All unauthenticated, all answer `{"status":"ok"}` or `503 {"status":"unavailable","reason":"<code>"}`. Worker and Redis checks are cached for 2 s; the draining flag is read on every call.

| Endpoint | Used by | Checks |
|---|---|---|
| `GET /api/health/live` | livenessProbe (every 10 s, 3 failures) | Every mediasoup worker answers `getResourceUsage` and `getDump` within 1 s; no worker slot has exhausted its respawn retries or been down past `WORKER_RESPAWN_DEADLINE_MS`. Redis is deliberately not checked. |
| `GET /api/health/ready` | readinessProbe (every 2 s) | Not draining; boot finished; all worker slots live; dcore cluster joined; Redis connected and answering PING within 1 s. |
| `GET /api/health` | legacy callers | Liveness semantics. |
| `GET /api/health/detailed` | operators (admin token) | CPU, memory, transport counts. |

Reason codes: `no_workers`, `worker_failed`, `worker_unresponsive`, `worker_respawning`, `starting`, `draining`, `cluster_not_joined`, `redis_unavailable`, `probe_error`.

---

## Draining a pod by hand

Namespace is `live-streaming`, pods are `sfu-N` from the `sfu` StatefulSet (label `app=sfu`), port 3001.

```sh
# 1. What is on the pod? (admin token)
kubectl -n live-streaming port-forward pod/sfu-1 3901:3001 &
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3901/api/health/detailed | jq .transports
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3901/api/debug/state \
  | jq '{rooms: (.rooms|length), producers: .producers.total, consumers: .consumers.total, hls: .hls.activeSessions}'
# Active recordings: the sfu_recording_active{node_id="sfu-1"} gauge, or
#   curl -s -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3901/api/metrics | grep '^sfu_recording_active'

# 2. Optional: take it out of rotation now, without stopping anything.
#    Use OPS_TOKEN if it is set, otherwise the admin token. There is no un-drain:
#    once set, the flag stays until the process exits.
curl -sX POST -H "Authorization: Bearer ${OPS_TOKEN:-$ADMIN_TOKEN}" localhost:3901/api/admin/lifecycle/drain

# 3. Optional: end busy streams first so their recordings finalize while you
#    watch, instead of inside the shutdown budget. StopStream needs the ops
#    credential (OPS_TOKEN, or ADMIN_TOKEN while OPS_TOKEN is unset; the admin
#    token gets 401 once OPS_TOKEN is set). It acts on the channel owner's
#    state: if this pod does not own the channel it answers 307 to
#    /api/proxy/<owner>/..., which -L follows (curl keeps POST on a 307).
#    404 if no owner is known, 409 if the channel is already offline.
curl -sLX POST -H "Authorization: Bearer ${OPS_TOKEN:-$ADMIN_TOKEN}" \
  "localhost:3901/api/channels/$(printf %s "$ARN" | jq -sRr @uri)/stream/stop"

# 4. Delete the pod (preStop + SIGTERM follow), or roll the whole set.
kubectl -n live-streaming delete pod sfu-1
kubectl -n live-streaming rollout restart statefulset/sfu
```

The SFU PodDisruptionBudget (`k8s/base/sfu-pdb.yaml`, `maxUnavailable: 1`) lets `kubectl drain` evict one SFU pod at a time.

Do not use `--force --grace-period=0` on a pod with active recordings: ffmpeg is killed mid-file and the recording is truncated.

---

## Is the drain stuck?

**Logs** (`kubectl -n live-streaming logs -f sfu-1`, JSON lines). A healthy drain prints, in order:

1. `Received shutdown signal, draining` (`subsystem: server`, with `drainTimeoutMs`, `forceExitMs`)
2. `drain: sent server.going-away to stage sockets` (`subsystem: stage-ws`; absent if there were none)
3. `drain started` then `drain complete` (`subsystem: lifecycle`) with `released`, `releaseFailures`, `recordingsRemaining`, `sessionsRemaining`, `timedOut`, `kernelReleased`, `durationMs`
4. `shutting down application` … `closing worker pool` … `application shutdown complete` (`subsystem: app` and others)

How to read `drain complete`:

- `timedOut: false` — every client and recording left within the wait.
- `timedOut: true` with `sessionsRemaining > 0` — normal for a pod with live streams; those clients will be cut off at worker close.
- `recordingsRemaining > 0` — those are finalized during `Application.shutdown()`; look for `stopAll — finalize failed` (`subsystem: recording`) afterwards.
- `releaseFailures > 0` — some ownership releases failed (usually Redis). The leases expire on their own within 30 s; until then requests for those channels may be redirected to a pod that is going away and get 503.
- `kernelReleased: false` — the pod did not send the cluster "leaving" message; peers notice after the ~6 s failure-detector timeout instead.

Signs of a stuck drain:

- `Shutdown exceeded budget, forcing exit` — teardown took more than 45 s; usually a recording finalize or upload. Check which recordings were in progress and their `uploadStatus`.
- `Drain failed, continuing teardown` — an exception in the drain step; teardown still ran.
- No `drain complete` at all, and the pod is past t≈50 s — the force exit should have fired; if the container is still running, Kubernetes will SIGKILL it at 60 s.
- The pod stays `Terminating` with `0/1 Ready` past 60 s — a kubelet or node problem, not the app.

**Metrics** (Prometheus discovers pods directly, so a terminating pod is still scraped while its HTTP server is up):

```promql
sfu_recording_active{node_id="sfu-1"}          # should reach 0 before exit
sfu_active_transports{node_id="sfu-1"}         # by type; producer/consumer are the client sessions
sum by (outcome) (rate(sfu_whip_duration_seconds_count{node_id="sfu-1"}[1m]))   # outcome="unavailable" = refused while draining
dcore_election_leader                           # singletons should move to another pod within ~15 s
```

After the pod is gone, its channels should have new owners as soon as clients re-publish: `redis-cli GET lvs:lock:channel-owner:<arn>` names the owner (the old pod's lease is released at drain, or expires within 30 s).

---

## Not handled yet

- **Media sessions are not migrated.** Clients still connected at the end of the wait are cut off when the workers close. `server.going-away` only reaches stage sockets; WHIP and WHEP clients get no signal before their session dies, and must re-publish or re-subscribe themselves.
- **Clients are not asked to leave during the wait.** The 20 s wait therefore only shortens drains of pods that were already idle.
- **Recording files are pod-local.** Recordings are finalized and uploaded at shutdown (in parallel), but a failed upload's file lives on the pod's `emptyDir` and its retry queue is keyed to this pod's node id; a pod that does not come back with the same name leaves both behind.
- **HLS stops with the pod.** HLS viewers of channels owned here see the playlist stop until the channel is re-published on another pod.
- **The preStop call can fail silently** (`|| true`). The drain then starts at SIGTERM and the pod stays in endpoints until readiness notices.
- **`OPS_TOKEN` is not set by any manifest**, so the preStop hook authenticates with `ADMIN_TOKEN`, and the drain route logs a fallback warning each time.

## Related

- `RUNBOOK-ADMISSION-GATE-SATURATED.md` — pods at capacity, often the reason for scaling out before a drain
- `RUNBOOK-RECORDING-FINALIZE.md` and `RUNBOOK-RECORDING-NOT-PLAYABLE.md` — recordings truncated or stuck after a drain
- `RUNBOOK-WHIP-SUCCESS-RATE-LOW.md` — if a rolling restart shows up as WHIP failures
- [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) section 9 — pod lifecycle in context
