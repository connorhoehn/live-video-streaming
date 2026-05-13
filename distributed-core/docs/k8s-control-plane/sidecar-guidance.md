# Sidecar Container Guidance

## Sidecar vs separate Pod — decision matrix

| Signal | Use a sidecar | Use a separate Pod |
|---|---|---|
| **Shared filesystem** | Logs, temp files, Unix sockets the containers exchange | No shared volume needed |
| **Lifecycle coupling** | Container must start before / stop after the main app | Independent lifecycle acceptable |
| **Network namespace** | Must reach `localhost` (e.g. agent on fixed port) | Can reach via K8s Service DNS |
| **Scaling** | Sidecar must scale 1-for-1 with the main container | Can scale independently |
| **Resource isolation** | Resource quotas are combined in the same Pod | Need separate resource limits/requests |
| **Failure blast radius** | Sidecar crash should terminate the Pod | Sidecar crash should not affect main app |
| **Deployment cadence** | Both containers release together | Different release cycles |

**Heuristic**: if you answered "sidecar" in two or more rows, use a sidecar.
If you answered "separate Pod" in two or more rows, keep them apart.

## Recommended sidecar patterns in distributed-core

### 1. Cluster-join init container

The node-bootstrap init container (`dcorectl-init`) runs cluster-join handshake
before the main application container starts.

```yaml
initContainers:
  - name: dcore-init
    image: dcore/node-bootstrap:latest
    env:
      - name: DCORE_SEED_NODES
        valueFrom:
          configMapKeyRef:
            name: dcore-cluster-config
            key: seedNodes
    volumeMounts:
      - name: cluster-token
        mountPath: /var/run/dcore
```

See `src/controlplane/k8s/workload/PodSpecBuilder.ts` for how `initContainers`
is wired into the generated PodSpec.

### 2. Log shipping sidecar

A Fluent Bit or Vector sidecar reads from a shared `/var/log/app` volume and
ships to the aggregator. The main container only writes; the sidecar only reads.

```yaml
containers:
  - name: app
    volumeMounts:
      - name: logs
        mountPath: /var/log/app
  - name: log-shipper
    image: fluent/fluent-bit:3
    volumeMounts:
      - name: logs
        mountPath: /var/log/app
        readOnly: true
volumes:
  - name: logs
    emptyDir: {}
```

### 3. Metrics scrape proxy

When a legacy app exposes a non-Prometheus metrics format, a sidecar adapter
translates it to the Prometheus text format on `:9090/metrics`. The ServiceMonitor
scrapes the sidecar port, not the app port.

## Anti-patterns to avoid

- **Fat Pod** — more than 3 containers in a Pod with no clear lifecycle coupling.
  Split into microservices.
- **Sidecar with independent rollout** — if you ever `kubectl set image` the
  sidecar independently from the main container, they belong in separate Pods.
- **Sidecar doing business logic** — sidecars should handle infrastructure
  concerns (logging, metrics, secrets rotation, service mesh). Business logic
  belongs in the main container or a separate service.

## Kubernetes native sidecar containers (K8s 1.29+)

Kubernetes 1.29 introduced native init containers with `restartPolicy: Always`
that run for the lifetime of the Pod without blocking subsequent init containers.
When the cluster is >= 1.29, prefer this pattern over the classic sidecar pattern
for daemonised sidecars:

```yaml
initContainers:
  - name: log-shipper
    image: fluent/fluent-bit:3
    restartPolicy: Always   # native sidecar — runs alongside app containers
```

This guarantees the sidecar starts before and stops after the main containers,
avoiding the startup-race inherent in the classic approach.
