# RUNBOOK — HLS segments not rolling

**Page**: `SfuHlsSegmentsNotRolling` — `sfu_hls_segment_seconds_since_last_roll > 6` for 1m. (6s = 3× the default `-hls_time` of 2s.)

**What it means**: On at least one pod, an active HLS session's `playlist.m3u8` mtime hasn't advanced in >6 seconds. ffmpeg is still alive (otherwise the gauge would be removed by `_cleanupSession`), but it's not closing segments. In user terms: "HLS playback cut off after the first few seconds" — the player sees one segment in the playlist, plays it, requests the next, gets 404, gives up.

This metric is **distinct** from:
- `sfu_recording_finalize_seconds` — post-stop recording tail (see [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md))
- `sfu_whip_duration_seconds_count{outcome=...}` — WHIP publish path (see [RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md))

## Symptoms a user reports

- "The studio is publishing but the HLS player only shows the first 2 seconds, then stalls."
- "DVR shows one segment and nothing further."
- "I can hear audio but the video stops on a single frame."
- "Recording is fine but HLS is frozen."

If the user has the channel ARN, fastest triage path:

```bash
kubectl exec -n live-streaming sfu-0 -- ls -la \
  -R /tmp/hls/$(echo "<arn>" | tr ':/' '__')/
```

Each session has its own `s-*` directory; the newest is the live one. A 70MB+ `seg_00000.ts` with mtime > 10s old is the smoking gun.

## Triage — 3 steps

### 1. Confirm ffmpeg is alive but stuck

```bash
# Find the HLS ffmpeg process for this arn
POD=$(kubectl get pods -n live-streaming -l app=sfu -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n live-streaming "$POD" -- ps auxf \
  | grep -E "ffmpeg.*hls" | grep "<arn-hash>"
```

If you see a process with high CPU but `proc/$pid/io` shows `wchar` not advancing, ffmpeg is computing but not writing. This is the classic hub#1354 symptom.

### 2. Check the PLI loop is running

The hub#1354 fix (commit `f017ac9`) added a sustained `setInterval(2s)` PLI loop at `src/hls/HlsMuxer.js:542-548`. If this alert is firing, either:
- the fix isn't deployed (rolling restart needed), OR
- `videoConsumer.requestKeyFrame()` is throwing or the consumer is in a weird state.

Check the consumer state:
```bash
kubectl exec -n live-streaming "$POD" -- curl -s \
  -H 'Authorization: Bearer '"$ADMIN_TOKEN" \
  "http://localhost:3001/api/channels/$ARN_ENC/diagnostics"
```

(If `/diagnostics` doesn't exist on the running image, fall back to log inspection — the PLI loop closure logs nothing by design; consumer-close events are at level=info.)

### 3. Decide: restart or escalate

If the bug class matches hub#1354 and the fix is deployed but firing:
- Restart the affected pod (`kubectl delete pod -n live-streaming $POD`). Lose the in-flight session but recover the rest.
- File a new hub task with the consumer state from step 2 + the proc/$pid/io snapshot.

If the bug is **NOT** matching hub#1354 (e.g. ffmpeg is hung waiting on a write, not on input):
- Disk full? `kubectl exec -n live-streaming $POD -- df -h /tmp`
- I/O errors? Check `dmesg` on the node.

## Common causes

1. **hub#1354 — encoder back-off raised IDR interval past `-hls_time`**. The fix at commit `f017ac9` (sustained PLI loop) + `2109457` (K15 pause-spawn-resume dance) should prevent this. If alert fires despite both fixes deployed, the consumer's `requestKeyFrame()` is failing silently — check `mediasoup-worker` logs.
2. **Disk full** — `/tmp/hls/` fills up; ffmpeg blocks on write. Symptom: `wchar` frozen but `df -h /tmp` shows 100% used.
3. **ffmpeg process orphaned by pod restart** — parent SFU process gone, ffmpeg lives. Symptom: `ps` shows ffmpeg owned by PID 1 instead of the node process. Kill manually.
4. **Mediasoup worker wedged** — PLI requests succeed at the JS layer but never reach the producer. Symptom: `sfu_whip_duration_seconds_count{outcome="server_error"}` is also rising (a failed `produce()` is a 5xx) and `lvs_worker_restart_total` may be increasing. Restart pod.
5. **HLS_LOW_LATENCY=true conflict** — LL-HLS partial segments have different mtime cadence; the watchdog threshold may be too aggressive. Lower the alert sensitivity or set `HLS_TIME_SEC=1` if running LL-HLS.

## Escalation

- If multiple pods fire simultaneously, suspect a cluster-wide issue (Redis blip, gossip partition). Check `scripts/validate-dcore-gossip.sh`.
- If a single pod fires repeatedly after restart, suspect a sticky issue with that node — drain and replace.
- If the alert clears immediately on PLI restart but recurs every few minutes, the producer's RTCP path is broken. File hub task for "publisher not honoring PLIs."

## Related

- hub#1354 (root cause + initial fix — sustained PLI loop)
- hub#1356 (this SLI + the watchdog)
- hub#1255 (the analogous recording finalize SLI — same observability pattern)
