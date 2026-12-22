#!/usr/bin/env bash
# apply-overlay.sh — `kubectl apply -k <overlay>` that preserves the
# currently-running image tag (task K5).
#
# Problem: `kubectl apply -k k8s/overlays/<name>/` resets the SFU image
# field to whatever the kustomize base specifies — typically
# `live-streaming/sfu` (no tag → `:latest`, which doesn't exist in the
# local Colima registry). The result: sfu-2 (the one rolled by the
# StatefulSet's partition strategy) gets ImagePullBackOff, the
# rollout wedges, and the operator has to manually `kubectl set image`
# to the Tilt-built tag before deleting the stuck pod.
#
# This wrapper does that automatically:
#   1. Read the currently-running image from sfu-0.
#   2. `kubectl apply -k <overlay>/`.
#   3. `kubectl set image statefulset/sfu sfu=<currently-running-image>`.
#   4. `kubectl rollout status statefulset/sfu --timeout=300s`.
#
# Usage:
#   scripts/apply-overlay.sh k8s/overlays/dcore/
#   scripts/apply-overlay.sh k8s/overlays/local/
#   ROLLOUT_TIMEOUT=600 scripts/apply-overlay.sh k8s/overlays/ec2/
#
# Env:
#   NS=live-streaming
#   IMAGE=<override>             # use this image instead of auto-detecting
#   ROLLOUT_TIMEOUT=300          # seconds to wait for rollout
#   SKIP_ROLLOUT_WAIT=0          # 1 to skip the rollout wait
#
# The ec2 overlay ships with placeholders: ACME_EMAIL_REPLACE_ME (your address),
# SFU_HOST_REPLACE_ME (the public host name) and TURN_HOST_REPLACE_ME (the
# coturn load balancer's name). This script stops before applying while one is left.
#
# Exit: 0 all green, 1 apply or rollout failed, 2 bad usage or an unedited overlay.

set -uo pipefail

NS=${NS:-live-streaming}
ROLLOUT_TIMEOUT=${ROLLOUT_TIMEOUT:-300}
SKIP_ROLLOUT_WAIT=${SKIP_ROLLOUT_WAIT:-0}

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

OVERLAY="${1:-}"
if [ -z "$OVERLAY" ]; then
  cat >&2 <<USAGE
usage: scripts/apply-overlay.sh <overlay-path>
   e.g. scripts/apply-overlay.sh k8s/overlays/dcore/
        scripts/apply-overlay.sh k8s/overlays/local/

env:
  NS=live-streaming
  IMAGE=<override>              # bypass auto-detect
  ROLLOUT_TIMEOUT=300
  SKIP_ROLLOUT_WAIT=0
USAGE
  exit 2
fi
if [ ! -d "$OVERLAY" ]; then
  printf "${R}ERROR${N}: overlay directory not found: %s\n" "$OVERLAY" >&2
  exit 2
fi

for tool in kubectl; do
  if ! command -v $tool >/dev/null 2>&1; then
    printf "${R}ERROR${N}: %s not in PATH\n" "$tool" >&2
    exit 2
  fi
done

RENDERED=$(kubectl kustomize "$OVERLAY") || { printf "${R}ERROR${N}: %s does not render\n" "$OVERLAY" >&2; exit 2; }
LEFT=0
unset_placeholder() { # <placeholder> <what to put there>
  grep -qE "^[^#]*$1" <<<"$RENDERED" || return 0
  LEFT=1
  printf "${R}ERROR${N}: %s still has the placeholder %s.\n  %s\n" "$OVERLAY" "$1" "$2" >&2
}
unset_placeholder ACME_EMAIL_REPLACE_ME "Set your own address in its ingress.yaml (Let's Encrypt sends expiry notices there)."
unset_placeholder SFU_HOST_REPLACE_ME "Set the public host name of the SFU in its ingress.yaml and sfu-env-patch.yaml."
unset_placeholder TURN_HOST_REPLACE_ME "Set the coturn load balancer's host name in its coturn-loadbalancer-patch.yaml and sfu-env-patch.yaml."
if [ "$LEFT" = 1 ]; then
  printf "  Then run this again. Nothing was applied.\n" >&2
  exit 2
fi

hdr "1. detect current image"
if [ -n "${IMAGE:-}" ]; then
  CURRENT_IMAGE="$IMAGE"
  printf "  using IMAGE override: %s\n" "$CURRENT_IMAGE"
else
  CURRENT_IMAGE=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.spec.containers[0].image}' 2>/dev/null)
  if [ -z "$CURRENT_IMAGE" ]; then
    printf "${Y}!${N} sfu-0 not running — falling back to current StatefulSet spec\n"
    CURRENT_IMAGE=$(kubectl -n "$NS" get statefulset sfu -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null)
  fi
  if [ -z "$CURRENT_IMAGE" ]; then
    printf "${R}ERROR${N}: cannot determine current image. Pass IMAGE=<tag> to override.\n" >&2
    exit 1
  fi
  printf "  detected: %s\n" "$CURRENT_IMAGE"
fi

hdr "2. kubectl apply -k $OVERLAY"
APPLY_OUT=$(mktemp)
kubectl apply -k "$OVERLAY" >"$APPLY_OUT" 2>&1
APPLY_RC=$?
tail -25 "$APPLY_OUT"
# Apply can return non-zero when optional CRD-backed resources fail to
# match (e.g., cert-manager not installed in dev clusters). Treat as
# success if the SFU StatefulSet was at least configured or unchanged
# — that's the only resource we actually depend on here.
if ! grep -qE 'statefulset\.apps/sfu (configured|unchanged|created)' "$APPLY_OUT"; then
  printf "${R}ERROR${N}: apply did not touch statefulset/sfu (rc=%d)\n" "$APPLY_RC" >&2
  rm -f "$APPLY_OUT"
  exit 1
fi
if [ "$APPLY_RC" -ne 0 ]; then
  printf "${Y}!${N} apply returned %d but statefulset/sfu was applied — continuing\n" "$APPLY_RC"
  printf "${D}(common cause: cert-manager CRDs not installed)${N}\n"
fi
rm -f "$APPLY_OUT"

hdr "3. re-pin image to $CURRENT_IMAGE"
if ! kubectl -n "$NS" set image statefulset/sfu "sfu=$CURRENT_IMAGE" 2>&1 | tail -5; then
  printf "${R}ERROR${N}: set image failed\n" >&2
  exit 1
fi

if [ "$SKIP_ROLLOUT_WAIT" = "1" ]; then
  printf "${Y}skipping rollout wait${N} (SKIP_ROLLOUT_WAIT=1)\n"
  exit 0
fi

hdr "4. wait for rollout (max ${ROLLOUT_TIMEOUT}s)"
if ! kubectl -n "$NS" rollout status statefulset/sfu --timeout="${ROLLOUT_TIMEOUT}s"; then
  printf "${R}ERROR${N}: rollout did not converge in ${ROLLOUT_TIMEOUT}s\n" >&2
  printf "  pod state:\n"
  kubectl -n "$NS" get pods -l app=sfu --no-headers | sed 's/^/    /'
  exit 1
fi

printf "\n${G}OK${N} overlay applied + rollout green at image=%s\n" "$CURRENT_IMAGE"
exit 0
