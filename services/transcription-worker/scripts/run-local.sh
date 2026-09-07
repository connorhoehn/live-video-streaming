#!/usr/bin/env bash
#
# Run the transcription worker as a plain host process, with no Tilt and no
# containers.
#
# WHY THIS EXISTS
#   The worker and the message-queue it consumes from are both Tilt
#   resources. Nothing else starts them. So on a laptop running the usual
#   `node src/server.js` + platform-api + vite stack, a recording that opts
#   into transcription gets a job published to a queue that is not listening,
#   and the recording sits on "Generating summary" until the transcript
#   endpoint's stall timer gives up roughly twenty minutes later. Every part
#   of that chain works; only the last two processes are missing. This script
#   starts them.
#
# WHAT IT CHECKS, AND WHY EACH CHECK IS HERE
#   Each precondition below has its own failure mode that is silent or
#   misleading if you don't check it first:
#     - MQ not listening        → the worker retries forever, logging
#                                 `mq_receive_failed_retrying`, and looks busy.
#     - ffmpeg missing          → every leg dies in audio extraction and the
#                                 job is redelivered until it hits the DLQ.
#     - OpenSuperWhisper missing→ the engine only fails at warmup, after the
#                                 worker has already claimed to be `ready`.
#     - recording dir wrong     → `local read miss`, one line, per leg.
#
# USAGE
#   scripts/run-local.sh                # worker only; MQ must already be up
#   scripts/run-local.sh --with-mq      # also start message-queue if absent
#   scripts/run-local.sh --once         # drain a single job, then exit
#
# ENV OVERRIDES (all optional — the defaults match the host-process stack)
#   MQ_URL           default http://127.0.0.1:3004  (platform-api's default
#                    MESSAGE_QUEUE_URL is http://localhost:3004; they must match
#                    or the producer and the consumer are on different queues)
#   MQ_REPO          default ~/Projects/message-queue  (only for --with-mq)
#   RECORDING_DIR    default /tmp/recordings  (LVS's own default)
#   LVS_BASE_URL     default http://127.0.0.1:3901
#   TRANSCRIPTION_ENGINE  default opensuperwhisper (the macOS host engine;
#                    faster-whisper is the in-container one and wants a
#                    multi-GB model cache this script does not fetch)

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$(cd "$HERE/.." && pwd)"

MQ_URL="${MQ_URL:-http://127.0.0.1:3004}"
MQ_REPO="${MQ_REPO:-$HOME/Projects/message-queue}"
RECORDING_DIR="${RECORDING_DIR:-/tmp/recordings}"
LVS_BASE_URL="${LVS_BASE_URL:-http://127.0.0.1:3901}"
TRANSCRIPTION_ENGINE="${TRANSCRIPTION_ENGINE:-opensuperwhisper}"
OPENSUPERWHISPER_BIN="${OPENSUPERWHISPER_BIN:-/Applications/OpenSuperWhisper.app/Contents/MacOS/opensuperwhisper}"

WITH_MQ=0
MAX_MESSAGES="${MAX_MESSAGES_BEFORE_EXIT:-0}"
for arg in "$@"; do
  case "$arg" in
    --with-mq) WITH_MQ=1 ;;
    --once)    MAX_MESSAGES=1 ;;
    -h|--help) sed -n '2,45p' "$0"; exit 0 ;;
    *) echo "unknown flag: $arg (try --help)" >&2; exit 2 ;;
  esac
done

die() { echo "run-local: $*" >&2; exit 1; }
note() { echo "run-local: $*" >&2; }

# ---------------------------------------------------------------------------
# 1. Python venv. A prior pass confirmed the deps import; this only checks it
#    is there, because the failure otherwise is a bare ModuleNotFoundError.
# ---------------------------------------------------------------------------
PY="$WORKER_DIR/.venv/bin/python"
[ -x "$PY" ] || die "no venv at $WORKER_DIR/.venv — create one with:
    python3 -m venv .venv && ./.venv/bin/pip install -r requirements.txt"

# ---------------------------------------------------------------------------
# 2. ffmpeg/ffprobe. Used for the audio demux and the has-audio probe.
# ---------------------------------------------------------------------------
command -v ffmpeg  >/dev/null 2>&1 || die "ffmpeg not on PATH (brew install ffmpeg)"
command -v ffprobe >/dev/null 2>&1 || die "ffprobe not on PATH (brew install ffmpeg)"

# ---------------------------------------------------------------------------
# 3. The ASR engine. OpenSuperWhisper must be the binary INSIDE the app
#    bundle — the brew shim at /opt/homebrew/bin/opensuperwhisper is the bare
#    binary copied out of the bundle, so its resources don't resolve and it
#    fails instantly with contextInitializationFailed.
# ---------------------------------------------------------------------------
if [ "$TRANSCRIPTION_ENGINE" = "opensuperwhisper" ]; then
  [ -x "$OPENSUPERWHISPER_BIN" ] || die "OpenSuperWhisper not found at $OPENSUPERWHISPER_BIN
    Install it, or run with TRANSCRIPTION_ENGINE=faster-whisper (which will
    download a multi-GB model on first use)."
fi

# ---------------------------------------------------------------------------
# 4. Recording dir. LVS writes per-peer mp4s here and the worker writes
#    transcript.json alongside them, so both processes must agree on it.
# ---------------------------------------------------------------------------
[ -d "$RECORDING_DIR" ] || note "recording dir $RECORDING_DIR does not exist yet \
(it appears when LVS finalizes its first recording)"

# ---------------------------------------------------------------------------
# 5. message-queue. Optionally start it, then wait for it to answer.
#
#    Started with `npm run dev` (tsx) rather than `npm start`: the committed
#    dist/ in that repo goes stale on src-only commits, and building it here
#    would write build artifacts into a repo this script has no business
#    touching. tsx reads src directly, so what runs is what is checked out.
#
#    MESSAGE_QUEUE_STORE is left unset — the default in-memory store needs no
#    DynamoDB. Queues therefore do not survive an MQ restart; the worker
#    re-creates both of them on any 404, so that self-heals.
# ---------------------------------------------------------------------------
mq_up() { curl -sf -m 2 -o /dev/null "$MQ_URL/api/v1/queues"; }

if ! mq_up; then
  if [ "$WITH_MQ" = "1" ]; then
    [ -d "$MQ_REPO" ] || die "no message-queue checkout at $MQ_REPO (set MQ_REPO)"
    MQ_PORT="$(printf '%s' "$MQ_URL" | sed -E 's#.*:([0-9]+).*#\1#')"
    note "starting message-queue on port $MQ_PORT from $MQ_REPO"
    (
      cd "$MQ_REPO"
      PORT="$MQ_PORT" SCHEMA_VALIDATION_ENABLED=false npx tsx src/server/index.ts \
        >/tmp/message-queue.local.log 2>&1 &
      echo $! > /tmp/message-queue.local.pid
    )
    for _ in $(seq 1 40); do mq_up && break; sleep 0.25; done
    mq_up || die "message-queue did not come up — see /tmp/message-queue.local.log"
    note "message-queue up (pid $(cat /tmp/message-queue.local.pid), log /tmp/message-queue.local.log)"
  else
    die "message-queue is not answering at $MQ_URL.
    Start it in another shell:
        cd $MQ_REPO && PORT=3004 SCHEMA_VALIDATION_ENABLED=false npm run dev
    or re-run this script with --with-mq.

    The port matters: platform-api publishes to MESSAGE_QUEUE_URL, which
    defaults to http://localhost:3004. A worker on a different port is a
    worker on a different queue, and the recording will still stall."
  fi
fi

# ---------------------------------------------------------------------------
# 6. Run. The worker creates both queues itself at startup, so it does not
#    matter whether it or the producer goes first.
# ---------------------------------------------------------------------------
note "worker: engine=$TRANSCRIPTION_ENGINE mq=$MQ_URL dir=$RECORDING_DIR lvs=$LVS_BASE_URL"
cd "$WORKER_DIR"
exec env \
  MQ_URL="$MQ_URL" \
  TRANSCRIPTION_ENGINE="$TRANSCRIPTION_ENGINE" \
  OPENSUPERWHISPER_BIN="$OPENSUPERWHISPER_BIN" \
  RECORDING_DESTINATION="${RECORDING_DESTINATION:-local}" \
  RECORDING_DIR="$RECORDING_DIR" \
  LVS_BASE_URL="$LVS_BASE_URL" \
  LVS_ADMIN_TOKEN="${LVS_ADMIN_TOKEN:-}" \
  MAX_MESSAGES_BEFORE_EXIT="$MAX_MESSAGES" \
  LOG_LEVEL="${LOG_LEVEL:-INFO}" \
  "$PY" -m src.worker
