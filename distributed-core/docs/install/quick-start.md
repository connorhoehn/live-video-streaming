# Quick start

Get the distributed-core dashboard running in under five minutes using a local
Kubernetes cluster (Colima, Docker Desktop, or kind).

## Prerequisites

- `kubectl` pointing at a cluster with API access
- Helm 3.12+
- A running Kubernetes cluster (Colima + `colima start --kubernetes` is the
  recommended local setup — see the Tiltfile for dev workflow)

## 1. Install CRDs

CRDs must be installed before the operator or dashboard can start:

```bash
helm install dcore-crds ./helm/distributed-core-crds
```

Verify:

```bash
kubectl get crds | grep distributed-core.dev
```

## 2. Install the operator

```bash
helm install dcore-operator ./helm/distributed-core-operator
```

Wait for the operator to become ready:

```bash
kubectl rollout status deployment/dcore-operator
```

## 3. Install the dashboard

```bash
helm install dcore-dashboard ./helm/distributed-core-dashboard \
  --set auth.tokenSecret=change-me
```

> **Production note:** Use `--set auth.existingSecret=<secret-name>` instead
> of an inline token. See [production-checklist.md](production-checklist.md).

## 4. Open the dashboard

Port-forward the dashboard service to your local machine:

```bash
kubectl port-forward svc/dcore-dashboard 9000:9000
```

Then open [http://localhost:9000](http://localhost:9000) in your browser.

## 5. Log in

Use the token you set in step 3 (`change-me`). The dashboard authenticates
against the Kubernetes API using the pod's ServiceAccount token — no separate
backend auth server is required.

## Umbrella chart (one-liner)

If you prefer a single release that manages CRDs, operator, and dashboard
together:

```bash
helm install dcore ./helm/distributed-core \
  --set dashboard.auth.tokenSecret=change-me
```

> The umbrella chart installs sub-charts in dependency order (crds → operator
> → dashboard). You still need to upgrade the `dcore-crds` release separately
> on version bumps — see [upgrade-guide.md](upgrade-guide.md).

## Uninstall

```bash
helm uninstall dcore-dashboard dcore-operator
# Delete CRDs separately (Helm does not remove CRDs on uninstall by default)
kubectl delete crds \
  alertrules.distributed-core.dev \
  applications.distributed-core.dev \
  clustermembers.distributed-core.dev \
  resourceclaims.distributed-core.dev \
  resourceclasses.distributed-core.dev \
  workloads.distributed-core.dev
helm uninstall dcore-crds
```

## Tilt (dev inner loop)

For local development with hot-reload, run Tilt instead of Helm:

```bash
tilt up
```

The Tiltfile builds and deploys all components automatically. See the Tiltfile
header comment for port assignments and the full dev workflow.
