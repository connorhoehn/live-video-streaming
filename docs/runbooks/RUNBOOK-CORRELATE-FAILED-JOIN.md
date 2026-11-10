# RUNBOOK — Correlate a Failed Join Across SFU Logs

**Target MTTR: 30 seconds from FE error report to identified failure
hop.**

The websocket-gateway injects a W3C `traceparent` on every outbound SFU
call (HTTP + WS upgrade). LVS reads it on entry and binds a child
logger so every downstream record — WHIP offer parse, DTLS state, fan
out, Stage-WS subscribe, WHEP answer, transport observer events,
cleanup — carries the same `traceparent` field. To debug a single user
join, you ONLY need that one string.

This runbook is the 4-step process: FE error → `traceparent` → `jq`
filter → root-cause hop. It also covers the 5 hangout failure classes
that `sfu_channel_ready` and the consumer-wiring gauges can distinguish
before you even open a log line.

---

## Step 1 — Pull the `traceparent` from the FE error report

The websocket-gateway's `pipeline-service.ts` axios interceptor
includes the request's `traceparent` in the structured error it
surfaces to the consumer app. Find it in:

- The FE bug report payload (`error.traceparent` / `error.context.traceparent`)
- Sentry / Datadog event tags (look for `traceparent` or `traceId`)
- The WSG access log row for the failing request

Format is `00-<32 hex>-<16 hex>-<2 hex>`. Copy the full string.

If the FE report does NOT carry a traceparent (older client, direct
curl, etc.), skip to Step 4 — you can still grep by `arn` + tight
timestamp window, but expect a longer MTTR.

## Step 2 — Filter SFU pod logs

Across every SFU pod the join could have landed on (channel ownership
can migrate mid-session — assume all of them):

```sh
kubectl logs -n live-streaming -l app=sfu --tail=-1 --since=30m \
  | jq -c 'select(.traceparent == "<paste traceparent here>")'
```

Add `| sort -t'"' -k4` if you want strict timestamp order across pods.

What you get is every structured record bound to that one request:
WHIP offer, claim acquire, DTLS state-change, producer create, mesh
fan-out, Stage-WS subscribe, WHEP answer, transport observer events,
cleanup. Each carries `{traceparent, requestId, arn, transportId,
sessionId, participantId, msg, ...}`.

## Step 3 — Read the trail backwards

Scan top-down for the FIRST record with `level: "error"` or a
non-success response code. Common patterns:

| Trail end                                       | Failure hop                       |
|-------------------------------------------------|-----------------------------------|
| `WHIP failed` + stack frame                     | Offer parse / capability mismatch |
| `WHEP no producers available — returning 409`   | Publisher hadn't connected yet    |
| `WHEP transport stuck in connecting state`     | Client ICE / DTLS firewall        |
| `WHIP fan-out failed` (with `producerId`)       | Cross-pod pipe transport          |
| `redirect-skipped — owner not in alive-set`     | Stale ownership — Redis split     |
| `subscribed` log absent on Stage-WS             | Token expired / capability deny   |
| `recording.finalize.stage` stuck on `upload`    | S3 outage / multi-part orphan    |

The hop just before the error is the one to chase.

## Step 4 — Fallback when no `traceparent` is available

If the FE report has no traceparent (pre-instrumented client, direct
curl, third-party encoder), the next-best correlation key is
`{arn, requestId}` then `{arn, participantId}`:

```sh
kubectl logs ... | jq -c 'select(.arn == "<arn>" and .participantId == "<pid>")'
```

If the user only knows the channel and approximate time, broaden to
the time window:

```sh
kubectl logs ... --since-time=2026-01-01T12:34:00Z | jq -c 'select(.arn == "<arn>")'
```

Open a follow-up to make sure that client emits `traceparent` next
time — every closed loop here costs 5x more MTTR than a tagged one.

---

## Hangout Failure Classes — Prometheus + Redis triage

The `sfu_channel_ready` gauge and consumer-wiring metrics can often
identify the failure class before you dig into raw logs. There are 5
documented hangout failure classes (source of truth:
`realtime-examples/e2e/tests/hangout/FAILURE-MODES.md` and
`src/observability/metrics.js:380-395`).

`arn_hash` below is the first 8 hex chars of `sha256(arn)` — check the
alert label or resolve it from logs:

```sh
kubectl logs -n live-streaming -l app=sfu --tail=2000 \
  | jq -r 'select(.msg=="session.first_media") | "\(.arn) \(.arn_hash // "N/A")"' \
  | sort -u
```

---

### Failure class 1 — Announce-race

**Symptom:** First joiner hits 404 on WHIP, or the overlay attaches
briefly then collapses. The SFU channel isn't registered yet when the
gateway advertises the hangout in presence / the room-index broadcast.

**Prometheus query:**

```promql
# Should be 0 during a race (channel not yet joinable)
sfu_channel_ready{arn_hash="<hash>"}
```

A value of `0` at the moment the FE tried WHIP confirms the race.
Cross-check the timestamp of the first `sfu_channel_ready == 1` flip
against the gateway's room-broadcast timestamp.

**Log correlation:**

```sh
kubectl logs -n live-streaming -l app=sfu --since=5m \
  | jq -c 'select(.arn == "<arn>") | select(.msg == "channel ready for join (first WHIP publisher DTLS-connected)" or .msg == "WHIP failed")'
```

The `channel ready for join` event (`event: "channel-ready-for-join"`)
fires the moment the first publisher's DTLS handshake completes. If
this appears AFTER the FE's WHIP request timestamp, the race is
confirmed.

**Redis inspection:**

Not directly inspectable for the race itself, but you can check
whether RoomMembership already has the publisher's pod registered:

```sh
kubectl exec -n live-streaming deploy/redis -- redis-cli SMEMBERS "lvs:room-viewers:<arn>"
```

An empty set at the time of the failed join confirms the publisher
hadn't registered with RoomMembership yet.

**Mitigation:** The gateway must not broadcast the hangout join signal
until it receives a `channel-ready` WS push from the SFU. If that push
never arrives, increase `CHANNEL_READY_TIMEOUT_MS` on the gateway or
file an LVS hub task if the DTLS handshake is hanging.

---

### Failure class 2 — ARN / channel-id mismatch

**Symptom:** `expectVideoIsRendering` reports "never produced a
sampleable frame" or "below variance threshold." The WS connection
looks established but no media flows. The FE thinks it joined one ARN;
the SFU holds the channel under a different ARN.

**Prometheus query:**

```promql
# channel_ready exists for the ARN the SFU knows about — absent for
# the ARN the FE expects
sfu_channel_ready
```

If `sfu_channel_ready` appears for a hash that doesn't match the FE's
`arn_hash`, the two sides disagree on the ARN.

**Log correlation:**

```sh
# Filter WHIP + WHEP requests to find the ARN the SFU actually saw
kubectl logs -n live-streaming -l app=sfu --since=10m \
  | jq -c 'select(.msg | test("WHIP|WHEP")) | {arn, traceparent, msg, statusCode}'
```

Compare the `arn` field in SFU logs with the ARN the FE used. A
mismatch in prefix / namespace format is the most common root cause
(e.g. `arn:ivs:us-east-1:...` vs plain channel UUID).

**Redis inspection:**

```sh
# Check all active channel ownership keys
kubectl exec -n live-streaming deploy/redis -- redis-cli KEYS "lvs:lock:channel-owner:*" | head -20
```

If the key for the expected ARN is absent but a similar-looking key
exists, a naming convention mismatch is confirmed.

**Mitigation:** Fix the ARN mapping in the gateway's
`LiveVideoStreamingService` call chain. The SFU ARN format is the
primary contract.

---

### Failure class 3 — Capacity-counter drift

**Symptom:** The second (or Nth) joiner's overlay-attach times out
even though the channel is live. The gateway and SFU disagree on
whether the channel is at capacity — either over-admitting past the
viewer cap OR wrongly rejecting within-cap joiners.

**Prometheus query:**

```promql
# Per-pod viewer-wiring completeness — should approach 1.0 for healthy fan-out
sfu_session_consumer_wiring_skew{arn_hash="<hash>"}

# Consumers actually wired vs expected — skew here means capacity drift
sfu_session_fanout_actual_consumers{arn_hash="<hash>"}
  /
sfu_session_fanout_expected_consumers{arn_hash="<hash>"}

# WHEP rejections per pod (no arn label): viewer limit is client_error
# (429), pod/gate capacity is rejected_capacity (503)
sum by (pod, outcome) (rate(sfu_whep_duration_seconds_count{outcome=~"client_error|rejected_capacity"}[5m]))
```

**Log correlation:**

```sh
kubectl logs -n live-streaming -l app=sfu --since=5m \
  | jq -c 'select(.arn == "<arn>") | select(.msg | test("WHEP rejected|viewer limit|capacity"))'
```

Look for `WHEP rejected — viewer limit exceeded` (429) or `WHEP
rejected — pod at capacity` (503).

**Redis inspection:**

```sh
# Check how many viewer pods are registered for this arn
kubectl exec -n live-streaming deploy/redis -- redis-cli SMEMBERS "lvs:room-viewers:<arn>"

# Cross-check the tombstone for each registered pod
kubectl exec -n live-streaming deploy/redis -- redis-cli GET "lvs:room-viewer:<arn>:<podId>"
```

A pod ID in the viewer-set without a live tombstone is a stale entry.
Run:

```sh
kubectl exec -n live-streaming deploy/redis -- redis-cli TTL "lvs:room-viewer:<arn>:<podId>"
```

A `-2` (key does not exist) or very low TTL means the pod's presence
has expired but the SET entry hasn't been GC'd yet. The RoomMembership
sweeper clears these within ~30s — if they persist longer, the sweeper
leader may have lost its election.

**Mitigation:** Wait for the sweeper GC cycle (~30s) or manually
remove the stale SREM entry. If the sweeper is stuck, check singleton
leader election: `dcore_election_leader{group="room-membership-sweeper"}`.

---

### Failure class 4 — Stale presence after SFU GC

**Symptom:** A hangout row still appears in the sidebar after the
channel was garbage-collected. Clicking "Join" hits a ghost channel —
`sfu_channel_ready` flipped to 0 but gateway presence hasn't evicted
the row.

**Prometheus query:**

```promql
# Has the channel been GC'd on the SFU?
sfu_channel_ready{arn_hash="<hash>"}
# Should be 0 (or absent) if the room was closed
```

If the metric is 0 (or the series is absent), the SFU already cleaned
up. Confirm by checking when it last flipped:

```promql
changes(sfu_channel_ready{arn_hash="<hash>"}[1h])
```

**Log correlation:**

```sh
# Find the room-close event
kubectl logs -n live-streaming -l app=sfu --since=30m \
  | jq -c 'select(.arn == "<arn>") | select(.subsystem == "channel-router" or .msg | test("room.*clos|close.*room|GC|reap"))'
```

The `ChannelReaper` logs a structured `channel reaped` event. Its
timestamp is the authoritative close time.

**Redis inspection:**

```sh
# Viewer-set should be empty after GC
kubectl exec -n live-streaming deploy/redis -- redis-cli SMEMBERS "lvs:room-viewers:<arn>"

# Ownership key should be absent
kubectl exec -n live-streaming deploy/redis -- redis-cli GET "lvs:lock:channel-owner:<arn>"
```

If both are empty but gateway presence still shows the channel, the
gateway's presence TTL is lagging. Check `websocket-gateway`
`PresenceService` TTL config and whether the `channel.closed` WS push
was delivered (look for `recording.state.changed` + `stream.closed`
frames in gateway logs).

**Mitigation:** Manually emit a `channel.closed` WS event via the LVS
admin API, or let the presence TTL expire naturally (default 60s after
last heartbeat). For recurring occurrences, check that the
`ChannelReaper` singleton is electing a leader:
`dcore_election_leader{group="channel-reaper"}`.

---

### Failure class 5 — Join-while-empty (first joiner, lazy-create failure)

**Symptom:** The first user joining an empty hangout sees solid color
on their local tile or the local `<video>` never gets a stream. The
SFU must create the router and producer transport on-demand; if
lazy-create is broken, the first joiner's WHIP returns 201 but media
never flows.

**Prometheus query:**

```promql
# Publisher-side first-media SLI — should observe within 2s for healthy joins
histogram_quantile(0.95,
  rate(sfu_session_first_media_seconds_bucket{role="publisher", kind="video"}[5m]))

# channel_ready should flip to 1 within ~500ms of the WHIP 201
sfu_channel_ready{arn_hash="<hash>"}
```

If `sfu_session_first_media_seconds` p95 is > 5s on the publisher
role, the producer transport is hanging after DTLS connect.

**Log correlation:**

```sh
# Find publisher DTLS state transitions for this arn
kubectl logs -n live-streaming -l app=sfu --since=5m \
  | jq -c 'select(.arn == "<arn>") | select(.msg | test("DTLS|dtls|first_media|channel ready"))'
```

A `channel ready for join` log (`event: "channel-ready-for-join"`)
confirms the publisher reached DTLS=connected. Its absence means the
WHIP transport stalled in `connecting` state — look for DTLS timeout
or ICE negotiation failure immediately before.

**Redis inspection:**

```sh
# Viewer-set should be empty before the first join (not a bug, just expected state)
kubectl exec -n live-streaming deploy/redis -- redis-cli SMEMBERS "lvs:room-viewers:<arn>"

# Check for any stale ownership from a prior session
kubectl exec -n live-streaming deploy/redis -- redis-cli GET "lvs:lock:channel-owner:<arn>"
```

A stale ownership key pointing at a dead pod means the channel router
is redirecting the WHIP to a non-responsive pod. The liveness check
in `ChannelRouter` should catch this, but a very recently dead pod
(within the FailureDetector deadTimeout ~6s) can slip through.

```sh
# Check which pod owns the channel and whether it's alive
kubectl exec -n live-streaming deploy/redis -- redis-cli GET "lvs:lock:channel-owner:<arn>"
kubectl get pod <pod-name> -n live-streaming
```

**Mitigation:** If ownership is stale, delete the key to force
re-claim on the next WHIP:

```sh
kubectl exec -n live-streaming deploy/redis -- redis-cli DEL "lvs:lock:channel-owner:<arn>"
```

Caution: only do this if you have confirmed the owning pod is dead.
Deleting a live ownership key will cause the current session to
temporarily lose its owner-routed requests.

---

## Verification — the traceparent is round-tripped

Sanity-test the round trip with curl:

```sh
TP=00-00112233445566778899aabbccddeeff-0011223344556677-01
curl -sv -H "Content-Type: application/sdp" \
     -H "traceparent: $TP" \
     -d "<offer sdp>" \
     "$LVS/api/channels/<arn>/whip" | grep -i traceparent
```

The response header `traceparent` MUST echo `$TP`. Pod logs for the
same request MUST contain `"traceparent":"$TP"` on every row.

If echo or log emission is missing, the `traceContext` middleware is
not mounted on the path you hit — open a hub task against
`live-video-streaming`.

---

## Related runbooks

- [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md) — if join succeeds but some viewers on the same pod see black tiles (consumer-wiring skew)
- [RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md) — publisher-side failure triage when the `traceparent` trail ends at WHIP
- [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md) — if the `traceparent` trail ends at `recording.finalize.stage stuck on upload`
- [RUNBOOK-ADMISSION-REDIRECT-CHAIN.md](RUNBOOK-ADMISSION-REDIRECT-CHAIN.md) — if the trail shows multiple hop redirects before a successful or failed claim

## See also

- `src/middleware/traceContext.js` — parser + Express middleware
  factory + WS upgrade helper.
- `src/app.js` — mount point (before `/api`).
- `src/cluster/RoomMembership.js` — Redis key layout for viewer-set
  inspection (`lvs:room-viewers:<arn>`, `lvs:room-viewer:<arn>:<podId>`).
- `src/observability/metrics.js:380-403` — `sfu_channel_ready` gauge
  definition and failure-class commentary.
- `src/managers/TransportManager.js:126-143` — `channel-ready-for-join`
  log event emission site.
- `realtime-examples/src/services/pipeline-service.ts` — outbound
  injection (axios interceptor + WS upgrade headers).
- `realtime-examples/e2e/tests/hangout/FAILURE-MODES.md` — Playwright
  spec failure-mode catalog (the canonical upstream reference for the
  5 classes).
- `RUNBOOK-FANOUT-SKEW.md` — if the join succeeds but some viewers see
  black tiles (consumer-wiring skew after join).
