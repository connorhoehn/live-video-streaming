#!/usr/bin/env bash
# Cluster validation for Wave 8.7 — recording crash recovery.
#
# Proves that RecordingSessionRegistry + recording-sweeper (shipped at bb15835)
# correctly adopt an orphaned recording session after the owner pod is
# force-killed mid-recording.
#
# What this does:
#   1. Enable RECORDING_CRASH_RECOVERY_ENABLED=true on the sfu sts and wait
#      for rollout.
#   2. Discover wcli + sfu pods; pick sfu-2 as the kill target. Falls back
#      to sfu-1 if sfu-2 does not exist (clusters with <3 replicas).
#   3. Create a recording-enabled channel on the target pod; start a wcli
#      WHIP publish so a recording session is active.
#   4. Wait for recording:active:* keys to appear in Redis (confirms
#      RecordingSessionRegistry.register() fired).
#   5. Force-kill the target pod (--grace-period=0 --force) to simulate a
#      crash. The registry lease expires in ~30s; the sweeper runs every 30s,
#      so max MTTR is 60s.
#   6. Wait up to 90s, then assert:
#      a) The killed pod has restarted.
#      b) The recording:active:<sessionId> key is gone from Redis.
#      c) The recordings:<arn> list contains a record with
#         state=failed:incomplete and crashRecovery=true.
#      d) The metric lvs_recording_orphan_adopted_total{reason="pod_died"}
#         incremented on a sibling pod.
#   7. Cleanup: revert RECORDING_CRASH_RECOVERY_ENABLED=false, delete channel.
#
# DO NOT run in production against live recording sessions without scheduling
# a maintenance window — step 5 force-kills a pod.

set -uo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-60}
ORPHAN_WAIT_SECS=${ORPHAN_WAIT_SECS:-90}
METRICS_PORT=${METRICS_PORT:-9091}

# ── colour helpers ────────────────────────────────────────────────────────────
if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASSC=0; FAILC=0
ok()   { printf "  ${G}✓${N} %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}✗${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }
warn() { printf "  ${Y}!${N} %s\n" "$1"; }

# ── pre-flight ────────────────────────────────────────────────────────────────
for cmd in kubectl jq python3; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    printf "ERROR: %s not found in PATH\n" "$cmd" >&2
    exit 2
  fi
done

# ── state for cleanup ─────────────────────────────────────────────────────────
ARN=""
ARN_ENC=""
WCLI=""
TARGET_POD=""        # pod we kill (sfu-2 or sfu-1)
TARGET_IP=""         # podIP of the kill target
SIBLING_IP=""        # sfu-0 — always present, used as fallback API target
ALL_SFU_IPS=""       # space-separated IPs of ALL sfu pods (filled at step 2)
REVERTED_FLAG=0

cleanup() {
  set +e
  hdr "cleanup"

  # Stop any stray publishers
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1
    note "killed stray wcli publisher in $WCLI"
  fi

  # Delete the test channel
  if [ -n "$ARN" ] && [ -n "$WCLI" ]; then
    # Try sibling first (target pod may still be restarting)
    for ip in "$SIBLING_IP" "$TARGET_IP"; do
      [ -z "$ip" ] && continue
      kubectl -n "$NS" exec "$WCLI" -- \
        curl -sS --max-time 5 -X DELETE \
        "http://$ip:3001/api/channels/$ARN_ENC" \
        -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null 2>/dev/null && break
    done
    note "deleted channel $ARN"
  fi

  # Revert feature flag
  if [ "$REVERTED_FLAG" -eq 0 ]; then
    kubectl set env sts/sfu RECORDING_CRASH_RECOVERY_ENABLED=false \
      -n "$NS" >/dev/null 2>&1 && note "reverted RECORDING_CRASH_RECOVERY_ENABLED=false" \
      || warn "could not revert RECORDING_CRASH_RECOVERY_ENABLED — revert manually"
  fi

  hdr "summary"
  if [ "$FAILC" -eq 0 ]; then
    printf "  ${G}ALL %d CHECKS PASSED${N}\n" "$PASSC"
  else
    printf "  ${R}%d PASSED / %d FAILED${N}\n" "$PASSC" "$FAILC"
  fi
}
trap cleanup EXIT

# ── 1. enable feature flag + rollout ─────────────────────────────────────────
hdr "1. enable RECORDING_CRASH_RECOVERY_ENABLED=true"

kubectl set env sts/sfu RECORDING_CRASH_RECOVERY_ENABLED=true -n "$NS" >/dev/null 2>&1
if [ $? -ne 0 ]; then
  bad "kubectl set env failed — check cluster context"
  exit 1
fi
ok "flag set on sts/sfu"

note "waiting for rollout (up to 120s) ..."
kubectl rollout status statefulset/sfu -n "$NS" --timeout=120s >/dev/null 2>&1
if [ $? -ne 0 ]; then
  bad "rollout did not complete in 120s"
  exit 1
fi
ok "rollout complete"

# ── 2. discover wcli + sfu pods ──────────────────────────────────────────────
hdr "2. discover cluster topology"

WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
if [ -z "$WCLI" ]; then
  bad "wcli pod not found (label app=wcli)"
  exit 1
fi
ok "wcli=$WCLI"

# Prefer sfu-2 as kill target (leaves sfu-0 and sfu-1 as healthy siblings).
# Fall back to sfu-1 if the cluster only has 2 replicas.
TARGET_POD="sfu-2"
TARGET_IP=$(kubectl -n "$NS" get pod sfu-2 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$TARGET_IP" ]; then
  warn "sfu-2 not found — falling back to sfu-1 as kill target"
  TARGET_POD="sfu-1"
  TARGET_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
fi
if [ -z "$TARGET_IP" ]; then
  bad "could not find sfu-1 or sfu-2 podIP — need ≥2 sfu replicas"
  exit 1
fi
ok "kill target: $TARGET_POD ($TARGET_IP)"

# Sibling = sfu-0 (always present in a healthy cluster)
SIBLING_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SIBLING_IP" ]; then
  bad "sfu-0 not found — need sfu-0 as sibling"
  exit 1
fi
ok "sibling: sfu-0 ($SIBLING_IP)"

# Collect IPs of ALL sfu pods so metric checks can sum across the whole cluster.
# The recording-sweeper is singleton-elected — it runs on whichever pod won the
# LeasedKVLock election, which may be any pod (not necessarily sfu-0).
# We capture the full list here, before the kill, so we can poll all of them
# post-kill (the target pod will have restarted but won't have the old counter).
ALL_SFU_IPS=$(kubectl -n "$NS" get pods -l app=sfu \
  -o jsonpath='{range .items[*]}{.status.podIP}{"\n"}{end}' 2>/dev/null \
  | tr -d '[:space:]' | tr '\n' ' ' || true)
note "all sfu pod IPs: $ALL_SFU_IPS"

# Confirm the flag is live on the target pod
FLAG_VAL=$(kubectl -n "$NS" exec "$TARGET_POD" -- printenv RECORDING_CRASH_RECOVERY_ENABLED 2>/dev/null | tr -d '[:space:]')
if [ "$FLAG_VAL" != "true" ]; then
  bad "RECORDING_CRASH_RECOVERY_ENABLED=$FLAG_VAL on $TARGET_POD (expected 'true')"
  exit 1
fi
ok "flag confirmed true on $TARGET_POD"

# ── 3. create recording-enabled channel on target pod ────────────────────────
hdr "3. create recording-enabled channel on $TARGET_POD"

CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$TARGET_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"crash-recovery-validate","recordingConfiguration":{"enabled":true,"destination":"local"}}' \
  2>/dev/null)
ARN=$(echo "$CHAN" | jq -r '.arn // empty')
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty')
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed: $CHAN"
  exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel arn=$ARN"

# ── 4. start wcli WHIP publish on target pod ─────────────────────────────────
hdr "4. start WHIP publish on $TARGET_POD"

kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/crash-recovery-pub.ivf /tmp/crash-recovery-pub.log
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=320x240:rate=15' -t $((PUBLISH_SECS + 10)) \
    -c:v libvpx -b:v 200k -deadline realtime \
    /tmp/crash-recovery-pub.ivf 2>/dev/null
  nohup wcli publish \
    --url 'http://$TARGET_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/crash-recovery-pub.ivf \
    </dev/null >>/tmp/crash-recovery-pub.log 2>&1 &
  sleep 0.5
" >/dev/null 2>&1
ok "wcli publisher launched"

# Wait for producer to register (confirms recording session started)
PROD_OK=0
for i in $(seq 1 15); do
  N=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$TARGET_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null \
    | jq '.producers | length' 2>/dev/null || echo 0)
  if [ "${N:-0}" -ge 1 ]; then PROD_OK=1; break; fi
  sleep 1
done
if [ "$PROD_OK" -eq 1 ]; then
  ok "producer registered on $TARGET_POD"
else
  bad "no producer after 15s — recording may not have started"
  exit 1
fi

# ── 5. wait for recording:active:* key in Redis ──────────────────────────────
hdr "5. wait for recording:active:* lease key in Redis"

# Find the redis pod (try common names: redis-0, redis)
REDIS_POD=$(kubectl -n "$NS" get pod -l app=redis -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$REDIS_POD" ]; then
  REDIS_POD=$(kubectl -n "$NS" get pod redis-0 -o name 2>/dev/null | sed 's|pod/||' || true)
fi
if [ -z "$REDIS_POD" ]; then
  warn "could not find redis pod — skipping Redis key assertion (check NS=$NS)"
  REDIS_POD=""
fi

SESSION_KEY=""
if [ -n "$REDIS_POD" ]; then
  for i in $(seq 1 20); do
    SESSION_KEY=$(kubectl exec -n "$NS" "$REDIS_POD" -- \
      redis-cli KEYS 'recording:active:*' 2>/dev/null | head -1 | tr -d '[:space:]')
    if [ -n "$SESSION_KEY" ]; then break; fi
    sleep 1
  done
  if [ -n "$SESSION_KEY" ]; then
    ok "Redis lease key present: $SESSION_KEY"
    SESSION_PAYLOAD=$(kubectl exec -n "$NS" "$REDIS_POD" -- \
      redis-cli GET "$SESSION_KEY" 2>/dev/null | tr -d '\r')
    SESSION_NODE=$(echo "$SESSION_PAYLOAD" | jq -r '.nodeId // empty' 2>/dev/null || true)
    note "lease owner nodeId=$SESSION_NODE"
  else
    bad "no recording:active:* key in Redis after 20s"
    note "RecordingSessionRegistry.register() may not have fired — check RECORDING_CRASH_RECOVERY_ENABLED on $TARGET_POD"
    exit 1
  fi
else
  note "Redis pod not found — Redis assertions will be skipped"
fi

# ── 6. force-kill the target pod ─────────────────────────────────────────────
hdr "6. force-kill $TARGET_POD"

# Note: --grace-period=0 skips the preStop hook and SIGTERM drain,
# simulating a kubelet crash / OOMKill / node failure.
kubectl -n "$NS" delete pod "$TARGET_POD" --grace-period=0 --force >/dev/null 2>&1 || true
KILL_TIME=$(date +%s)
ok "$TARGET_POD force-killed at T0=$KILL_TIME"
note "TTL=30s + sweep interval=30s → expect adoption within 60s; budget=${ORPHAN_WAIT_SECS}s"

# ── 7. wait for adoption ──────────────────────────────────────────────────────
hdr "7. wait for sweeper to adopt orphan (budget ${ORPHAN_WAIT_SECS}s)"

# Metric baseline: read the counter on sfu-0 before adoption completes.
METRIC_BEFORE=0
if [ -n "$SIBLING_IP" ]; then
  METRIC_BEFORE=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS --max-time 4 \
    "http://$SIBLING_IP:$METRICS_PORT/metrics" 2>/dev/null \
    | grep '^lvs_recording_orphan_adopted_total{' \
    | grep 'reason="pod_died"' \
    | awk '{print $2}' | head -1 | tr -d '[:space:]' || echo 0)
  METRIC_BEFORE=${METRIC_BEFORE:-0}
  note "metric baseline on sfu-0: lvs_recording_orphan_adopted_total{reason=\"pod_died\"}=$METRIC_BEFORE"
fi

# 7a. Wait for target pod to restart
POD_RESTARTED=0
for i in $(seq 1 "$ORPHAN_WAIT_SECS"); do
  PHASE=$(kubectl -n "$NS" get pod "$TARGET_POD" -o jsonpath='{.status.phase}' 2>/dev/null || true)
  READY=$(kubectl -n "$NS" get pod "$TARGET_POD" -o jsonpath='{.status.containerStatuses[0].ready}' 2>/dev/null || true)
  if [ "$PHASE" = "Running" ] && [ "$READY" = "true" ]; then
    POD_RESTARTED=1
    RESTART_ELAPSED=$(($(date +%s) - KILL_TIME))
    ok "$TARGET_POD restarted and Ready (T+${RESTART_ELAPSED}s)"
    break
  fi
  sleep 1
done
if [ "$POD_RESTARTED" -eq 0 ]; then
  bad "$TARGET_POD did not return to Running+Ready within ${ORPHAN_WAIT_SECS}s"
  FAILC=$((FAILC+1))
fi

# 7b. Wait for recording:active:* key to disappear from Redis (sweeper DELed it)
KEY_GONE=0
if [ -n "$REDIS_POD" ] && [ -n "$SESSION_KEY" ]; then
  for i in $(seq 1 "$ORPHAN_WAIT_SECS"); do
    REMAINING=$(kubectl exec -n "$NS" "$REDIS_POD" -- \
      redis-cli EXISTS "$SESSION_KEY" 2>/dev/null | tr -d '[:space:]')
    if [ "$REMAINING" = "0" ]; then
      KEY_ELAPSED=$(($(date +%s) - KILL_TIME))
      KEY_GONE=1
      ok "Redis lease key $SESSION_KEY deleted (T+${KEY_ELAPSED}s)"
      break
    fi
    sleep 1
  done
  if [ "$KEY_GONE" -eq 0 ]; then
    bad "Redis lease key $SESSION_KEY still exists after ${ORPHAN_WAIT_SECS}s"
    note "sweeper may not be running or election is vacant — check dcore_election_leader{group=\"recording-sweeper\"}"
    FAILC=$((FAILC+1))
  fi
else
  note "Redis assertion skipped (no redis pod)"
fi

# 7c. Check recordings list for failed:incomplete record with crashRecovery=true
CRASH_RECORD_FOUND=0
if [ -n "$REDIS_POD" ] && [ -n "$ARN" ]; then
  for i in $(seq 1 30); do
    CRASH_RECORD=$(kubectl exec -n "$NS" "$REDIS_POD" -- \
      redis-cli LRANGE "recordings:$ARN" 0 -1 2>/dev/null \
      | tr '\r' '\n' \
      | while IFS= read -r line; do
          echo "$line" | jq -e 'select(.state=="failed:incomplete" and .crashRecovery==true)' 2>/dev/null && break
        done || true)
    if [ -n "$CRASH_RECORD" ]; then
      CRASH_RECORD_FOUND=1
      RECORD_ELAPSED=$(($(date +%s) - KILL_TIME))
      ok "recordings:$ARN contains state=failed:incomplete + crashRecovery=true (T+${RECORD_ELAPSED}s)"
      RECORD_POD=$(echo "$CRASH_RECORD" | jq -r '.lastKnownPodId // "?"' 2>/dev/null || true)
      # lastKnownPodId must equal the nodeId stored in the Redis lease (SESSION_NODE),
      # which is the singleton-elected pod running RecordingManager/ffmpeg.
      # It is NOT the WHIP-producer's owner pod (TARGET_POD): the producer's pod
      # only receives the inbound WHIP stream; the elected pod manages ffmpeg/recording.
      # SESSION_NODE was captured from the recording:active:* HASH in step 5.
      if [ -n "$SESSION_NODE" ] && [ "$RECORD_POD" = "$SESSION_NODE" ]; then
        ok "lastKnownPodId=$RECORD_POD matches lease owner SESSION_NODE=$SESSION_NODE"
      elif [ -n "$SESSION_NODE" ]; then
        bad "lastKnownPodId=$RECORD_POD does not match lease owner SESSION_NODE=$SESSION_NODE"
        note "lastKnownPodId should be the singleton-elected recording pod, not the WHIP-producer's pod ($TARGET_POD)"
      else
        note "lastKnownPodId=$RECORD_POD (SESSION_NODE unknown — Redis step 5 was skipped)"
      fi
      break
    fi
    sleep 2
  done
  if [ "$CRASH_RECORD_FOUND" -eq 0 ]; then
    bad "no failed:incomplete + crashRecovery=true record in recordings:$ARN after ${ORPHAN_WAIT_SECS}s"
    note "check sweeper logs: kubectl logs -n $NS -l app=sfu --tail=500 | jq 'select(.subsystem==\"recording-sweeper\")'"
    FAILC=$((FAILC+1))
  fi
else
  note "recordings list assertion skipped (no redis pod)"
fi

# 7d. Check metric incremented on ANY alive pod.
#
# The recording-sweeper is singleton-elected via LeasedKVLock — only ONE pod
# runs the sweeper at a time, and it can be any pod in the cluster.  The
# prom-client Counter only appears in /metrics output AFTER its first .inc()
# call, and only on the pod that incremented it.
#
# Strategy: capture the per-pod baseline BEFORE the kill, then after adoption
# sum lvs_recording_orphan_adopted_total{reason="pod_died"} across ALL alive
# pods.  If the cluster-wide sum increased, the metric fired somewhere.
# (The restarted target pod starts with zero counters, so it's safe to include
# it in the after-sum — it won't inflate the delta.)
#
# Helper: sum the metric across a space-separated list of pod IPs.
sum_orphan_metric() {
  local total=0
  for ip in $ALL_SFU_IPS; do
    local val
    val=$(kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 \
      "http://$ip:$METRICS_PORT/metrics" 2>/dev/null \
      | grep '^lvs_recording_orphan_adopted_total{' \
      | grep 'reason="pod_died"' \
      | awk '{print $2}' | head -1 | tr -d '[:space:]' || true)
    val=${val:-0}
    total=$((total + ${val:-0}))
  done
  echo "$total"
}

METRIC_OK=0
if [ -n "$ALL_SFU_IPS" ]; then
  # Baseline: sum across all pods before kill (captured now; kill already happened
  # but adoption hasn't finished yet — baseline reflects pre-adoption state).
  METRIC_BEFORE_TOTAL=$(sum_orphan_metric)
  note "metric cluster baseline (pre-adoption): lvs_recording_orphan_adopted_total{reason=\"pod_died\"} sum=$METRIC_BEFORE_TOTAL"

  for i in $(seq 1 20); do
    METRIC_AFTER_TOTAL=$(sum_orphan_metric)
    MB_INT=$(printf '%d' "${METRIC_BEFORE_TOTAL:-0}" 2>/dev/null || echo 0)
    MA_INT=$(printf '%d' "${METRIC_AFTER_TOTAL:-0}" 2>/dev/null || echo 0)
    if [ "$MA_INT" -gt "$MB_INT" ]; then
      METRIC_OK=1
      ok "lvs_recording_orphan_adopted_total{reason=\"pod_died\"} incremented cluster-wide: $MB_INT → $MA_INT"
      break
    fi
    sleep 2
  done
  if [ "$METRIC_OK" -eq 0 ]; then
    bad "lvs_recording_orphan_adopted_total{reason=\"pod_died\"} did not increment on any pod (cluster sum before=$METRIC_BEFORE_TOTAL, after=${METRIC_AFTER_TOTAL:-?})"
    note "possible causes: metrics endpoint not on port $METRICS_PORT, sweeper not elected, flag not enabled"
    note "check elected sweeper pod: kubectl logs -n $NS -l app=sfu --tail=200 | grep recording-sweeper"
    FAILC=$((FAILC+1))
  fi
elif [ -n "$SIBLING_IP" ]; then
  # Fallback: ALL_SFU_IPS was empty (older kubectl or label mismatch); fall back
  # to the original sfu-0-only check with a warning.
  warn "ALL_SFU_IPS not populated — metric check falls back to sfu-0 only (sweeper may be on another pod)"
  for i in $(seq 1 20); do
    METRIC_AFTER=$(kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 \
      "http://$SIBLING_IP:$METRICS_PORT/metrics" 2>/dev/null \
      | grep '^lvs_recording_orphan_adopted_total{' \
      | grep 'reason="pod_died"' \
      | awk '{print $2}' | head -1 | tr -d '[:space:]' || echo 0)
    METRIC_AFTER=${METRIC_AFTER:-0}
    MB_INT=$(printf '%d' "${METRIC_BEFORE:-0}" 2>/dev/null || echo 0)
    MA_INT=$(printf '%d' "${METRIC_AFTER:-0}" 2>/dev/null || echo 0)
    if [ "$MA_INT" -gt "$MB_INT" ]; then
      METRIC_OK=1
      ok "lvs_recording_orphan_adopted_total{reason=\"pod_died\"} incremented on sfu-0: $MB_INT → $MA_INT"
      break
    fi
    sleep 2
  done
  if [ "$METRIC_OK" -eq 0 ]; then
    bad "lvs_recording_orphan_adopted_total{reason=\"pod_died\"} did not increment on sfu-0 (before=$METRIC_BEFORE, after=${METRIC_AFTER:-0})"
    note "possible causes: metrics endpoint not on port $METRICS_PORT, sweeper elected on different pod, flag not enabled"
    FAILC=$((FAILC+1))
  fi
else
  note "metric assertion skipped (no sfu IPs available)"
fi

# ── 8. revert feature flag ────────────────────────────────────────────────────
hdr "8. revert RECORDING_CRASH_RECOVERY_ENABLED=false"

kubectl set env sts/sfu RECORDING_CRASH_RECOVERY_ENABLED=false -n "$NS" >/dev/null 2>&1
if [ $? -eq 0 ]; then
  REVERTED_FLAG=1
  ok "flag reverted to false on sts/sfu"
  note "rollout will begin; cleanup trap will not revert again"
else
  warn "flag revert failed — revert manually: kubectl set env sts/sfu RECORDING_CRASH_RECOVERY_ENABLED=false -n $NS"
fi

# ── result ────────────────────────────────────────────────────────────────────
hdr "result"
if [ "$FAILC" -eq 0 ]; then
  printf "\n${G}ALL %d CHECKS PASSED — Wave 8.7 crash recovery validated${N}\n\n" "$PASSC"
  exit 0
else
  printf "\n${R}%d check(s) FAILED — see output above${N}\n\n" "$FAILC"
  exit 1
fi
