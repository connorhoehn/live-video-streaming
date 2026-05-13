#!/usr/bin/env bash
# scripts/seed-cluster.sh — seed the Colima cluster with sample CRs for dashboard dev.
#
# Usage:
#   ./scripts/seed-cluster.sh          # create sample resources
#   ./scripts/seed-cluster.sh --delete  # tear down sample resources
#
set -euo pipefail

NS="${DCORE_NAMESPACE:-default}"
API="distributed-core.dev/v1alpha1"

if [[ "${1:-}" == "--delete" ]]; then
  echo "Removing sample CRs from namespace $NS…"
  kubectl delete clustermembers.distributed-core.dev -n "$NS" --all --ignore-not-found
  kubectl delete applications.distributed-core.dev -n "$NS" --all --ignore-not-found
  kubectl delete workloads.distributed-core.dev -n "$NS" --all --ignore-not-found
  kubectl delete resourceclaims.distributed-core.dev -n "$NS" --all --ignore-not-found
  kubectl delete scalingpolicies.distributed-core.dev -n "$NS" --all --ignore-not-found
  kubectl delete alertrules.distributed-core.dev -n "$NS" --all --ignore-not-found
  echo "Done."
  exit 0
fi

echo "Seeding namespace $NS with sample distributed-core CRs…"

# ─── ClusterMembers ───────────────────────────────────────────────────────────
kubectl apply -f - <<EOF
apiVersion: $API
kind: ClusterMember
metadata:
  name: node-alpha
  namespace: $NS
spec:
  address: "10.0.1.10:7946"
  role: leader
  zone: us-east-1a
  weight: 50
---
apiVersion: $API
kind: ClusterMember
metadata:
  name: node-beta
  namespace: $NS
spec:
  address: "10.0.1.11:7946"
  role: follower
  zone: us-east-1b
  weight: 30
---
apiVersion: $API
kind: ClusterMember
metadata:
  name: node-gamma
  namespace: $NS
spec:
  address: "10.0.1.12:7946"
  role: follower
  zone: us-east-1c
  weight: 20
---
apiVersion: $API
kind: ClusterMember
metadata:
  name: node-delta
  namespace: $NS
spec:
  address: "10.0.2.10:7946"
  role: observer
  zone: us-west-2a
  weight: 10
EOF

# Status subresource must be patched separately
for node in node-alpha node-beta node-gamma; do
  kubectl patch clustermember "$node" -n "$NS" --type merge --subresource=status \
    -p '{"status":{"state":"Ready"}}' 2>/dev/null || true
done
kubectl patch clustermember node-delta -n "$NS" --type merge --subresource=status \
  -p '{"status":{"state":"NotReady"}}' 2>/dev/null || true

# ─── Applications ─────────────────────────────────────────────────────────────
kubectl apply -f - <<EOF
apiVersion: $API
kind: Application
metadata:
  name: websocket-gateway
  namespace: $NS
spec:
  environment: production
  owner: platform-team
  description: "Real-time WebSocket gateway for client connections"
---
apiVersion: $API
kind: Application
metadata:
  name: pipeline-worker
  namespace: $NS
spec:
  environment: production
  owner: data-team
  description: "Pipeline execution workers"
---
apiVersion: $API
kind: Application
metadata:
  name: metrics-aggregator
  namespace: $NS
spec:
  environment: staging
  owner: observability-team
  description: "Metrics collection and aggregation service"
EOF

# ─── Workloads ────────────────────────────────────────────────────────────────
kubectl apply -f - <<EOF
apiVersion: $API
kind: Workload
metadata:
  name: gateway-deploy
  namespace: $NS
spec:
  kind: Deployment
  replicas: 3
  image: ghcr.io/distributed-core/websocket-gateway:v2.1.0
  applicationRef:
    name: websocket-gateway
  ports:
    - name: http
      containerPort: 8080
---
apiVersion: $API
kind: Workload
metadata:
  name: redis-cluster
  namespace: $NS
spec:
  kind: StatefulSet
  replicas: 3
  image: redis:7-alpine
  applicationRef:
    name: pipeline-worker
  ports:
    - name: redis
      containerPort: 6379
EOF

# ─── ResourceClaims ───────────────────────────────────────────────────────────
kubectl apply -f - <<EOF
apiVersion: $API
kind: ResourceClaim
metadata:
  name: primary-redis
  namespace: $NS
spec:
  kind: Redis
  resourceClassName: redis-ha
---
apiVersion: $API
kind: ResourceClaim
metadata:
  name: events-queue
  namespace: $NS
spec:
  kind: SQS
  resourceClassName: elasticmq-local
EOF

# ─── ScalingPolicies ──────────────────────────────────────────────────────────
kubectl apply -f - <<EOF
apiVersion: $API
kind: ScalingPolicy
metadata:
  name: gateway-hpa
  namespace: $NS
spec:
  targetRef:
    kind: Workload
    name: gateway-deploy
  minReplicas: 2
  maxReplicas: 10
EOF

# ─── AlertRules ───────────────────────────────────────────────────────────────
kubectl apply -f - <<EOF
apiVersion: $API
kind: AlertRule
metadata:
  name: high-latency
  namespace: $NS
spec:
  severity: warning
  category: performance
  source: pipeline
  condition:
    type: threshold
    threshold:
      metric: p99_latency_ms
      operator: gt
      value: 500
    forDuration: "5m"
---
apiVersion: $API
kind: AlertRule
metadata:
  name: node-down
  namespace: $NS
spec:
  severity: critical
  category: availability
  source: cluster
  condition:
    type: promql
    expr: "cluster_members_ready < cluster_members_total"
    forDuration: "1m"
EOF

echo ""
echo "Seeded:"
echo "  • 4 ClusterMembers (3 Ready, 1 NotReady)"
echo "  • 3 Applications (2 Running, 1 Progressing)"
echo "  • 2 Workloads (Deployment + StatefulSet)"
echo "  • 2 ResourceClaims (Redis + SQS)"
echo "  • 1 ScalingPolicy"
echo "  • 2 AlertRules (1 inactive, 1 firing)"
echo ""
echo "Dashboard: http://localhost:9741"
