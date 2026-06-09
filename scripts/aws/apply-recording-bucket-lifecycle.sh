#!/usr/bin/env bash
# Apply the recording-bucket lifecycle policy from
# scripts/aws/recording-bucket-lifecycle.json. Idempotent — re-running
# overwrites the rule set in place.
#
# Policy summary (Wave-5 cost audit, agent 9):
#   - Day 0: transition all objects to INTELLIGENT_TIERING. AWS handles
#     warm/cold tier moves automatically based on access patterns. ~30%
#     storage cost reduction vs STANDARD for write-mostly recordings.
#   - Day 7: abort stale multipart uploads. With the new @aws-sdk/lib-storage
#     migration, a crashed upload leaves orphan parts billed at STANDARD
#     rate until cleaned up — this rule reaps them.
#   - Day 7: expire anything under tmp/ (debug dumps, half-written segments
#     left behind by ffmpeg crashes).
#
# Usage:
#   ./apply-recording-bucket-lifecycle.sh <bucket-name> [aws-region]
#
# Requires: aws cli configured with s3:PutLifecycleConfiguration on the bucket.

set -euo pipefail

BUCKET="${1:-}"
REGION="${2:-${AWS_REGION:-us-east-1}}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
POLICY_FILE="${SCRIPT_DIR}/recording-bucket-lifecycle.json"

if [[ -z "${BUCKET}" ]]; then
  echo "usage: $0 <bucket-name> [aws-region]" >&2
  exit 1
fi

if [[ ! -f "${POLICY_FILE}" ]]; then
  echo "policy file not found: ${POLICY_FILE}" >&2
  exit 1
fi

echo "applying lifecycle to s3://${BUCKET} (region=${REGION})"
aws s3api put-bucket-lifecycle-configuration \
  --bucket "${BUCKET}" \
  --region "${REGION}" \
  --lifecycle-configuration "file://${POLICY_FILE}"

echo "verifying:"
aws s3api get-bucket-lifecycle-configuration \
  --bucket "${BUCKET}" \
  --region "${REGION}" \
  --output table
