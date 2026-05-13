# Dashboard RBAC Requirements

The distributed-core dashboard ServiceAccount needs read-only access to the
CRDs it queries plus core Kubernetes resources for the overview pages.

## Minimal ClusterRole

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: dcore-dashboard
  labels:
    app.kubernetes.io/component: dashboard
    app.kubernetes.io/part-of: distributed-core
rules:
  # distributed-core custom resources
  - apiGroups: ["distributed-core.dev"]
    resources:
      - applications
      - workloads
      - scalingpolicies
      - resourceclaims
      - alertrules
      - anomalyrules
      - alerts
      - policies
      - policyexecutions
      - runbooks
      - runbookexecutions
    verbs: ["get", "list", "watch"]

  # Core Kubernetes resources shown on overview pages
  - apiGroups: [""]
    resources: ["pods", "nodes", "events", "services", "namespaces"]
    verbs: ["get", "list", "watch"]

  # Deployment / StatefulSet / Job / CronJob status
  - apiGroups: ["apps"]
    resources: ["deployments", "statefulsets", "replicasets"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["batch"]
    resources: ["jobs", "cronjobs"]
    verbs: ["get", "list", "watch"]

  # PodDisruptionBudgets
  - apiGroups: ["policy"]
    resources: ["poddisruptionbudgets"]
    verbs: ["get", "list", "watch"]

  # HorizontalPodAutoscalers (ScalingPolicy HPA mode)
  - apiGroups: ["autoscaling"]
    resources: ["horizontalpodautoscalers"]
    verbs: ["get", "list", "watch"]
```

## ServiceAccount + ClusterRoleBinding

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: dcore-dashboard
  namespace: dcore-system
  labels:
    app.kubernetes.io/component: dashboard
    app.kubernetes.io/part-of: distributed-core
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: dcore-dashboard
  labels:
    app.kubernetes.io/component: dashboard
    app.kubernetes.io/part-of: distributed-core
subjects:
  - kind: ServiceAccount
    name: dcore-dashboard
    namespace: dcore-system
roleRef:
  kind: ClusterRole
  name: dcore-dashboard
  apiGroup: rbac.authorization.k8s.io
```

## Notes

- The dashboard only needs `get/list/watch`. It never writes back to the cluster.
- The `events` resource is read at the cluster level to surface alert/reconcile
  history on detail pages.
- If you enable the optional [impersonation feature](./architecture.md), add:
  ```yaml
  - apiGroups: ["authentication.k8s.io"]
    resources: ["tokenreviews"]
    verbs: ["create"]
  - apiGroups: ["authorization.k8s.io"]
    resources: ["subjectaccessreviews"]
    verbs: ["create"]
  ```
- Apply with:
  ```sh
  kubectl apply -f deploy/rbac/dashboard-clusterrole.yaml
  ```
  A ready-to-apply copy lives at `deploy/rbac/dashboard-clusterrole.yaml`.
