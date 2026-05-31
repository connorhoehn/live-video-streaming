# RUNBOOK — Correlate a Failed Join Across SFU Logs

**Target MTTR: 30 seconds from FE error report to identified failure
hop.**

The websocket-gateway injects a W3C `traceparent` on every outbound SFU
call (HTTP + WS upgrade). LVS reads it on entry and binds a child
logger so every downstream record — WHIP offer parse, DTLS state, fan
out, Stage-WS subscribe, WHEP answer, recording finalize — carries the
same `traceparent` field. To debug a single user join, you ONLY need
that one string.

This runbook is the 4-step process: FE error → `traceparent` → `jq`
filter → root-cause hop.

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
kubectl logs -n live-video-streaming -l app=lvs --tail=-1 --since=30m \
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

## See also

- `src/middleware/traceContext.js` — parser + Express middleware
  factory + WS upgrade helper.
- `src/app.js` — mount point (before `/api`).
- `websocket-gateway/src/services/pipeline-service.ts` — outbound
  injection (axios interceptor + WS upgrade headers).
