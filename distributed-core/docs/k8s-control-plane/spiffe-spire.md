# SPIFFE/SPIRE + Service Mesh — opt-in mTLS

Distributed-core currently uses bearer-token auth and TLS terminated at the
ingress. This document describes the opt-in path to **workload identity
(SPIFFE/SPIRE) + a service mesh (Linkerd or Istio)** for zero-trust mTLS
between every Pod.

## Motivation

| Today | With SPIFFE/SPIRE |
|---|---|
| Auth: bearer tokens from K8s SA | Auth: X.509 SVIDs rotated every 1h |
| mTLS: ingress-only | mTLS: every Pod-to-Pod call |
| Rotation: manual / cert-manager | Rotation: automatic via SPIRE agent |
| Workload proof: SA token (audience-bound) | Workload proof: attestable SVID bound to Pod UID |

## Architecture overview

```
SPIRE Server  ←─ attests ─→  SPIRE Agent (DaemonSet)
                                   │
                             workload API (Unix socket)
                                   │
                    ┌──────────────┴──────────────┐
              App Pod (SVID issued)        Sidecar / Envoy (reads SVID)
```

1. **SPIRE Server** — manages SVID issuance and the workload trust bundle.
   Deployed as a StatefulSet in `spire` namespace.
2. **SPIRE Agent** — DaemonSet; one per node. Attests each Pod via K8s PSAT
   (Projected Service Account Token) and serves the Workload API on a Unix socket.
3. **Service mesh** (Linkerd or Istio) — injects a sidecar proxy (Envoy / linkerd2-proxy)
   that fetches the SVID from the Workload API and terminates mTLS.

## Enabling SPIRE (opt-in steps)

```sh
# 1. Install SPIRE via Helm (SPIFFE/SPIRE project charts)
helm repo add spiffe https://spiffe.github.io/helm-charts-hardened/
helm install spire spiffe/spire -n spire --create-namespace \
  --set global.spire.trustDomain="distributed-core.cluster.local"

# 2. Register workload entries for each Workload CR
kubectl exec -n spire spire-server-0 -- \
  spire-server entry create \
    -spiffeID "spiffe://distributed-core.cluster.local/ns/dcore-system/sa/my-workload" \
    -parentID  "spiffe://distributed-core.cluster.local/spire/agent/k8s_psat/..." \
    -selector  "k8s:ns:dcore-system" \
    -selector  "k8s:sa:my-workload"

# 3. Annotate Pods to request SVID injection (Linkerd example)
kubectl annotate deploy my-workload linkerd.io/inject=enabled
```

## Distributed-core integration points

- **WorkloadController** can auto-annotate generated Deployments/StatefulSets with
  `linkerd.io/inject=enabled` when `spec.mtls.enabled: true` is set on the
  Workload CR (not yet implemented — open task hub#1553).
- **ResourceClaimController** will need an SPIRE entry per claim SA so that
  consumer Pods can prove their identity when accessing the provisioned resource.
- **NetworkPolicy** (see `k8s/webhooks/`) should be tightened to allow only
  SVID-attested peers once the mesh is active.

## Linkerd vs Istio

| | **Linkerd** | **Istio** |
|---|---|---|
| Sidecar proxy | linkerd2-proxy (Rust, ~10 MiB) | Envoy (C++, ~50 MiB) |
| Config surface | Minimal (CRDs: ServiceProfile, Server) | Large (VirtualService, DestinationRule, …) |
| SPIFFE support | Native — uses the cluster trust bundle | Via SPIRE CSI driver or Istio CA |
| Recommended for | Low-overhead mTLS, simple policy | Advanced traffic management, multi-cluster |

For most distributed-core deployments, **Linkerd** is the simpler choice.
Install with [linkerd CLI](https://linkerd.io/2.15/getting-started/) and
follow `docs/dev/local-setup.md` to add it to the Colima dev cluster.

## Current status

mTLS is **not enabled by default**. All distributed-core Helm charts and CRDs
work without a service mesh. This document describes the future opt-in path.
The `spec.mtls.enabled` field on the Workload CRD is reserved for hub#1553.
