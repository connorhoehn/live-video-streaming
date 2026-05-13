#!/usr/bin/env bash
# Phase G6 chat validation. Runs the node validator inside an SFU pod via kubectl exec.
# Falls back to local node execution if KUBE_NAMESPACE/POD are unset.
set -euo pipefail

NAMESPACE="${KUBE_NAMESPACE:-live-streaming}"
POD_SELECTOR="${POD_SELECTOR:-app=sfu}"
POD="${POD:-}"
SCRIPT_PATH="${SCRIPT_PATH:-/app/scripts/validate-chat.js}"

# Always try to find an SFU pod — running locally only works if the local
# machine has node + can reach the SFU. In CI / dev with kubectl context
# set, prefer running inside a pod (localhost:3001 reaches SFU directly).
if [[ -z "${POD}" ]]; then
  POD="$(kubectl -n "${NAMESPACE}" get pods -l "${POD_SELECTOR}" -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)"
fi

if [[ -n "${POD}" ]]; then
  echo "▶️  kubectl exec ${POD} (ns=${NAMESPACE}) node ${SCRIPT_PATH}"
  kubectl -n "${NAMESPACE}" exec "${POD}" -- node "${SCRIPT_PATH}"
  rc=$?
else
  echo "ℹ️  no pod context, running locally"
  HERE="$(cd "$(dirname "$0")" && pwd)"
  node "${HERE}/validate-chat.js"
  rc=$?
fi

if [[ ${rc} -eq 0 ]]; then
  echo "PASS"
else
  echo "FAIL (rc=${rc})"
fi
exit ${rc}
