# Deploying distributed-core on Kubernetes

This guide covers the K8s-specific wiring decisions that differ from a
bare-metal or local deployment. The library ships cluster primitives; this
recipe is the consumer-side glue that makes them work inside a StatefulSet.

Related patterns:
- Graceful drain on pod termination → `docs/patterns/k8s-prestop-drain.md`
- Job-queue composition → `docs/patterns/job-queue.md`

## Table of contents

1. [StatefulSet vs Deployment decision matrix](#statefulset-vs-deployment-decision-matrix)
2. [Headless Service + per-Pod DNS](#headless-service--per-pod-dns)
3. [announceAddress mapping](#announceaddress-mapping)
4. [NODE\_ID derivation from Pod ordinal](#node_id-derivation-from-pod-ordinal)
5. [Seed discovery: Pattern A — headless Service DNS](#seed-discovery-pattern-a--headless-service-dns)
6. [Liveness vs readiness probe semantics](#liveness-vs-readiness-probe-semantics)
7. [Graceful shutdown on SIGTERM](#graceful-shutdown-on-sigterm)
8. [terminationGracePeriodSeconds budgeting](#terminationgraceperiodseconds-budgeting)
9. [StatefulSet rolling update for Raft clusters](#statefulset-rolling-update-for-raft-clusters)
10. [PVC volumeClaimTemplates for Raft log and KVStore](#pvc-volumeclaimtemplates-for-raft-log-and-kvstore)
11. [Port allocation and naming convention](#port-allocation-and-naming-convention)
12. [Pod anti-affinity and topology spread](#pod-anti-affinity-and-topology-spread)
13. [NetworkPolicy for node-to-node traffic](#networkpolicy-for-node-to-node-traffic)
14. [Seed discovery: Pattern B — EndpointSlice watch](#seed-discovery-pattern-b--endpointslice-watch)

---

## StatefulSet vs Deployment decision matrix

| Workload characteristic | Use StatefulSet | Use Deployment |
|---|---|---|
| Holds Raft log or KVStore | ✅ required | ✗ |
| Uses WAL (write-ahead log) | ✅ required | ✗ |
| Has sticky entity ownership via `EntityRegistry` | ✅ required | ✗ |
| Participates in gossip/cluster membership | ✅ required | ✗ |
| Uses `ForwardingRouter` peer table | ✅ required | ✗ |
| Uses `QuorumDistributedLock` | ✅ required | ✗ |
| Stateless edge/gateway (no local state) | ✗ | ✅ preferred |
| Pure consumer pulling from a queue (no sticky ownership) | ✗ | ✅ preferred |

**Rule of thumb:** if the node holds any state that must survive a pod restart
or that other nodes need to address by stable name, use StatefulSet. If the
node is truly stateless (it re-derives all state from an external store on
start), use Deployment.

Most distributed-core consumers fall into the StatefulSet category. The
`EntityRegistry` assigns entity ownership to specific node IDs; a Deployment's
randomly-named pod cannot claim consistent ownership. The `ForwardingRouter`
dials peers by address; stable per-pod DNS is required.

The only distributed-core use case that fits a Deployment is a **pure
gateway** node: one that holds no local entity ownership, uses only an
in-memory `PubSubManager` fed by an external bus, and reconnects from scratch
on each restart. Even then, prefer StatefulSet — the extra guarantees cost
nothing for small clusters.

---

## Headless Service + per-Pod DNS

A **headless Service** (`clusterIP: None`) is the canonical way to expose
a StatefulSet so that each pod gets a stable DNS name that other pods (and
the library's gossip/join code) can resolve.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: distributed-core-svc
  namespace: distributed-core
spec:
  clusterIP: None                      # headless — no virtual IP, just DNS
  publishNotReadyAddresses: true       # include pods before readiness probe passes
  selector:
    app: distributed-core
  ports:
    - name: cluster
      port: 8080
      protocol: TCP
```

**Why `publishNotReadyAddresses: true`?** On first-start, pods need to
discover each other to bootstrap gossip *before* their readiness probe turns
green. Without this flag, unready pods are excluded from DNS, which creates a
chicken-and-egg deadlock where no pod can join until they're all ready — and
they can't become ready until they've joined.

With the headless Service in place, each StatefulSet pod gets a stable FQDN:

```
<pod-name>.<svc-name>.<namespace>.svc.cluster.local
# e.g. distributed-core-0.distributed-core-svc.distributed-core.svc.cluster.local
```

This FQDN is stable across pod restarts (StatefulSet ordinal is preserved)
and is the address peers use to reconnect after a node bounce.

---

## announceAddress mapping

When the library binds a transport listener it needs to know two addresses:

| Field | Purpose |
|---|---|
| `address` | Local bind address. Use `'0.0.0.0'` inside a container — you don't know the pod IP at config time and binding to `0.0.0.0` is correct. |
| `announceAddress` | Address advertised to remote peers so they can open inbound connections back. Must be the pod's routable name — **not** `'0.0.0.0'` (introduced in commit b591127). |

```ts
import { createCluster } from 'distributed-core';

const POD_NAME = process.env.POD_NAME!;               // from downward API
const NAMESPACE = process.env.NAMESPACE!;              // from downward API
const SVC = 'distributed-core-svc';

const cluster = await createCluster({
  nodeId: POD_NAME,
  topic: 'distributed-core',
  transport: {
    type: 'tcp',
    address: '0.0.0.0',                               // listen on all interfaces
    port: 8080,
    announceAddress:                                   // FQDN peers dial back to
      `${POD_NAME}.${SVC}.${NAMESPACE}.svc.cluster.local`,
    seedNodes: await resolveSeeds(SVC, NAMESPACE),
  },
  // ...
});
```

Without `announceAddress`, the library defaults to the bind `address`
(`'0.0.0.0'`). Peers receive `0.0.0.0` as the join-response address and
cannot open a return connection — membership converges only in one direction
and the cluster appears partially joined.

### Wiring via downward API

Expose `POD_NAME` and `NAMESPACE` using the K8s downward API so the
application code doesn't have to hardcode them:

```yaml
# in your StatefulSet container spec
env:
  - name: POD_NAME
    valueFrom:
      fieldRef:
        fieldPath: metadata.name
  - name: NAMESPACE
    valueFrom:
      fieldRef:
        fieldPath: metadata.namespace
```

---

## NODE_ID derivation from Pod ordinal

Each cluster member needs a stable, unique `nodeId`. For StatefulSet pods the
**pod name** is already stable and encodes the ordinal:

```
distributed-core-0   distributed-core-1   distributed-core-2
```

Pass it directly as `nodeId`:

```ts
const cluster = await createCluster({
  nodeId: process.env.POD_NAME!,   // 'distributed-core-0' etc.
  // ...
});
```

Why pod name rather than pod IP?

- Pod IPs change on restart; pod names (StatefulSet ordinal) are preserved.
- The pod name matches the FQDN stem used for `announceAddress`, so logs,
  metrics, and membership lists all refer to the same identifier.
- `ClusterTransportConfig.announceAddress` encodes the pod name, so
  `nodeId` and the peer-visible address share the same human-readable token.

**Persist across restarts** — no extra work needed. Because the pod name is
stable and the FQDN is stable, a restarted pod rejoins with the same identity
that peers have already registered. Failure-detector reconciles the churn
automatically.

---

## Seed discovery: Pattern A — headless Service DNS

At startup each pod needs a list of peers to dial for the initial join. The
default recommendation is **DNS lookup on the headless Service** — K8s
publishes one A record per pod, so a single DNS query yields all current pod
addresses.

### Using `seedNodes` (simple)

`ClusterTransportConfig.seedNodes` accepts an array of `host:port` strings:

```ts
import { promises as dns } from 'node:dns';

async function resolveSeeds(
  svc: string,
  namespace: string,
  port = 8080,
): Promise<string[]> {
  const fqdn = `${svc}.${namespace}.svc.cluster.local`;
  const addresses = await dns.resolve4(fqdn).catch(() => []);
  return addresses.map((ip) => `${ip}:${port}`);
}

const cluster = await createCluster({
  nodeId: process.env.POD_NAME!,
  topic: 'distributed-core',
  transport: {
    type: 'tcp',
    address: '0.0.0.0',
    port: 8080,
    announceAddress: `${process.env.POD_NAME}.distributed-core-svc.${process.env.NAMESPACE}.svc.cluster.local`,
    seedNodes: await resolveSeeds('distributed-core-svc', process.env.NAMESPACE!),
  },
});
```

On pod-0 startup, `resolveSeeds` returns nothing (no peers yet); on pod-1+
it returns the addresses of already-running pods. The library retries join
with backoff, so timing is not critical.

### Using `SeedNodeRegistry` (structured, with health monitoring)

For larger deployments or when you want health-aware seed selection, use
`SeedNodeRegistry` directly:

```ts
import { promises as dns } from 'node:dns';
import { SeedNodeRegistry } from 'distributed-core';

async function buildSeedRegistry(
  svc: string,
  namespace: string,
  port = 8080,
): Promise<SeedNodeRegistry> {
  const registry = new SeedNodeRegistry();

  const fqdn = `${svc}.${namespace}.svc.cluster.local`;
  const addresses = await dns.resolve4(fqdn).catch(() => []);

  for (const [index, ip] of addresses.entries()) {
    registry.addSeed({
      id: `seed-${index}`,
      address: ip,
      port,
      priority: 100 - index,   // prefer lower-index pods (usually pod-0)
      isPermanent: true,
      health: { isAvailable: true, lastSeen: Date.now(), failures: 0 },
    });
  }

  return registry;
}
```

`SeedNodeRegistry` tracks health (failure counts, last-seen timestamps) and
surfaces `getHealthStatus()` for observability. Pass the registry to your
cluster bootstrap where `SeedNodeInfo`-shaped objects are accepted.

### Timing note

On a brand-new cluster, `resolve4` returns an empty list because no pods are
ready yet. Pod-0 bootstraps as a single-node cluster; pod-1 resolves pod-0's
IP and joins; pod-2 resolves pod-0 and pod-1, and so on. This is correct
K8s StatefulSet rolling-start behavior. `publishNotReadyAddresses: true` on
the Service ensures DNS A records appear as soon as pods are scheduled, not
only after their readiness probe passes.

---

## Putting it all together — minimal StatefulSet

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: distributed-core
  namespace: distributed-core
spec:
  serviceName: distributed-core-svc     # must match the headless Service name
  replicas: 3
  selector:
    matchLabels:
      app: distributed-core
  template:
    metadata:
      labels:
        app: distributed-core
    spec:
      terminationGracePeriodSeconds: 45
      containers:
        - name: node
          image: my-app:1.0.0
          ports:
            - containerPort: 8080
              name: cluster
          env:
            - name: POD_NAME
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
            - name: NAMESPACE
              valueFrom:
                fieldRef:
                  fieldPath: metadata.namespace
          readinessProbe:
            httpGet:
              path: /readyz
              port: 8081
            initialDelaySeconds: 5
            periodSeconds: 5
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8081
            initialDelaySeconds: 10
            periodSeconds: 10
          lifecycle:
            preStop:
              exec:
                command: ['/bin/sh', '-c', 'kill -TERM 1; sleep 40']
```

---

## Liveness vs readiness probe semantics

Kubernetes distinguishes two health checks with different consequences:

| Probe | Action on failure | Meaning for distributed-core |
|---|---|---|
| **liveness** | Kill container + restart | Process is stuck or crashed. K8s should restart it. |
| **readiness** | Remove from Service endpoints, no restart | Process is alive but not yet ready to serve traffic. |

For distributed-core nodes, map these to:

- **Liveness (`/healthz`)**: the Node.js process is up and the cluster object
  has been initialized. Probe passes as soon as the event loop is running.
  A failed liveness probe means the process is deadlocked or OOMKilled — a
  restart is correct.

- **Readiness (`/readyz`)**: the node has joined the cluster, completed its
  initial gossip sync, and elected or acknowledged a leader (if Raft is
  enabled). Traffic should not be routed to a node that has not yet joined —
  it will have a stale membership view and may route requests to dead peers.

### Minimal HTTP health server

```ts
import * as http from 'node:http';
import { Cluster } from 'distributed-core';

export function startHealthServer(cluster: Cluster, port = 8081): http.Server {
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      // Liveness: process is up
      res.writeHead(cluster.isStarted() ? 200 : 503);
      res.end();
      return;
    }

    if (req.url === '/readyz') {
      // Readiness: joined the cluster and gossip converged
      const ready = cluster.isStarted() && cluster.getMemberCount() > 0;
      res.writeHead(ready ? 200 : 503);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.listen(port);
  return server;
}
```

`cluster.getMemberCount() > 0` is the minimal convergence signal — gossip has
seen at least one other node (or the node is stable as a single-member cluster).
For stricter readiness (e.g., wait for full quorum), check against your expected
replica count: `cluster.getMemberCount() >= expectedQuorum`.

### K8s probe stanzas

```yaml
readinessProbe:
  httpGet:
    path: /readyz
    port: 8081          # separate port from the application port
  initialDelaySeconds: 5
  periodSeconds: 5
  failureThreshold: 3

livenessProbe:
  httpGet:
    path: /healthz
    port: 8081
  initialDelaySeconds: 15   # give the app time to start before first liveness check
  periodSeconds: 10
  failureThreshold: 3
```

**Why separate the health port from the application port?** The application
port (8080) serves cluster traffic; the health port (8081) serves probes.
Separating them means a saturated cluster port doesn't cause false liveness
failures that trigger unnecessary restarts.

**`initialDelaySeconds` tuning:**
- Readiness: set to ~your typical cold-start time. Failing readiness early is
  fine — traffic is withheld but the Pod isn't killed.
- Liveness: set to cold-start time + 5–10s margin. A false liveness failure
  triggers a restart loop, which amplifies the problem. Err on the high side.

---

## Graceful shutdown on SIGTERM

When Kubernetes terminates a Pod (rolling update, scale-down, eviction), it:

1. Removes the Pod from Service endpoints (readiness gating stops new traffic).
2. Sends `SIGTERM` to the container.
3. Waits up to `terminationGracePeriodSeconds`.
4. Sends `SIGKILL` if the process hasn't exited.

The correct distributed-core shutdown sequence on `SIGTERM`:

```
flip readiness false → drain in-flight work → cluster.leave() → stop transports
```

### Implementation

```ts
import { Cluster, drain, InMemoryPauseControl, InMemoryInflightTracker } from 'distributed-core';

let isReady = true;   // checked by /readyz handler

const pausable = new InMemoryPauseControl();
const inflight = new InMemoryInflightTracker();

async function handleSigterm(cluster: Cluster): Promise<void> {
  // Step 1: flip readiness so K8s removes us from Service endpoints.
  // New requests stop arriving; in-flight work continues.
  isReady = false;

  // Step 2: stop accepting new work and wait for in-flight handlers.
  // Budget: terminationGracePeriodSeconds - cluster.leave() budget - 5s safety.
  const drainResult = await drain({
    pausable,
    inflight,
    timeoutMs: 25_000,   // adjust for your terminationGracePeriodSeconds
    reason: 'k8s-shutdown',
  });

  if (drainResult.kind === 'timed-out') {
    console.warn('[shutdown] drain timed out', drainResult);
  }

  // Step 3: leave the cluster so peers update their membership tables
  // before the TCP connection drops. This avoids a failure-detector timeout
  // on the remaining nodes (typically 15–30s of false "dead" state).
  await cluster.leave().catch((err) =>
    console.warn('[shutdown] cluster.leave() error (non-fatal):', err),
  );

  // Step 4: clean exit. Node's event loop drains remaining timers/sockets.
  process.exit(0);
}

process.on('SIGTERM', () => handleSigterm(cluster));
process.on('SIGINT',  () => handleSigterm(cluster));
```

### Why call `cluster.leave()` explicitly?

If you skip `cluster.leave()`, the remaining nodes see the pod disappear via
TCP RST (instant) or failure-detector timeout (15–30s depending on
`heartbeatMs` + `deadTimeoutMs`). During that window:

- Raft may stall waiting for a quorum vote from the gone node.
- The `ForwardingRouter` still routes some traffic there until gossip converges.
- `ClusterLeaderElection` may not promote a new leader for the full timeout.

A clean `cluster.leave()` sends a leave message to peers immediately. Gossip
converges in milliseconds. Rolling updates that would otherwise cause
30-second stalls complete cleanly in under a second.

### terminationGracePeriodSeconds budgeting

```
gracePeriod = preStopSleep + drainBudget + cluster.leave() + 5s safety
```

| Component | Typical value | Notes |
|---|---|---|
| `preStopSleep` | 5–10s | Lets kube-proxy propagate the endpoint removal before traffic stops |
| `drainBudget` | 20–25s | Longest expected handler + ack round-trip |
| `cluster.leave()` | ~1s | Gossip message + ack |
| Safety margin | 5s | Logging, process.exit, K8s overhead |
| **Total** | **~45s** | Set `terminationGracePeriodSeconds: 45` |

See `docs/patterns/k8s-prestop-drain.md` for detailed drain configuration
(AbortSignal, InMemorySubscriber, hard-cancel mode).

---

## terminationGracePeriodSeconds budgeting

The full formula when Raft is enabled:

```
gracePeriod = preStopSleep + drainBudget + raftTransferBudget + cluster.leave() + safetyMargin
```

| Component | Typical value | Notes |
|---|---|---|
| `preStopSleep` | 5–10s | Time for kube-proxy to propagate endpoint removal; new traffic stops arriving |
| `drainBudget` | max-handler-duration | Longest in-flight handler; tune via `drain({ timeoutMs })` |
| `raftTransferBudget` | 5–10s | Time for the Raft leader to step down and a follower to win election; zero if this node is never leader |
| `cluster.leave()` | ~1s | Gossip leave propagation |
| Safety margin | 5s | process.exit, logging, K8s scheduler overhead |

**Example — Raft-enabled 3-node cluster, max handler 10s:**

```
preStopSleep (8s) + drainBudget (10s) + raftTransferBudget (8s) + leave (1s) + safety (5s) = 32s
→ terminationGracePeriodSeconds: 35
```

**Example — No Raft (gossip-only), max handler 30s:**

```
preStopSleep (8s) + drainBudget (30s) + raftTransferBudget (0s) + leave (1s) + safety (5s) = 44s
→ terminationGracePeriodSeconds: 45
```

**raftTransferBudget is non-zero only when this pod might be the Raft leader.**
Followers can be terminated immediately after drain — they don't hold any
leadership state. Only the leader needs the transfer budget. Because you can't
know at config time which pod will be leader, set the budget for all pods. A
wasted 8s on a follower is cheaper than a 15s leader-election timeout on the
cluster when a leader exits without stepping down.

---

## StatefulSet rolling update for Raft clusters

### Default: RollingUpdate + maxUnavailable: 1

```yaml
updateStrategy:
  type: RollingUpdate
  rollingUpdate:
    maxUnavailable: 1
podManagementPolicy: OrderedReady
```

`maxUnavailable: 1` ensures the cluster never drops below `replicas - 1` live
nodes during a rollout. For a 3-node Raft cluster this means at least 2 nodes
are always up — quorum is preserved throughout.

`OrderedReady` starts/stops pods in ordinal order and waits for each to become
ready before proceeding. This serializes the rollout so Raft has time to elect
a new leader before the next pod is terminated.

### Leadership transfer before terminating the leader

K8s doesn't know which pod holds the Raft leadership. To prevent a leader
election stall during rollout, trigger a leadership transfer in your preStop
hook or SIGTERM handler before calling `cluster.leave()`:

```ts
async function handleSigterm(cluster: Cluster): Promise<void> {
  isReady = false;

  // If this node is the Raft leader, step down before draining.
  // The follower with the most up-to-date log wins the next election.
  if (cluster.isRaftLeader?.()) {
    await cluster.raftStepDown?.().catch(() => {});
    // Wait briefly for the new leader to establish before disconnecting
    await new Promise((r) => setTimeout(r, 2_000));
  }

  await drain({ pausable, inflight, timeoutMs: 25_000, reason: 'k8s-shutdown' });
  await cluster.leave().catch(() => {});
  process.exit(0);
}
```

### Partition-based (OnDelete) strategy for large clusters

For clusters with 5+ nodes where you need explicit control over rollout order:

```yaml
updateStrategy:
  type: OnDelete
```

With `OnDelete`, K8s only replaces a pod when you manually delete it. Combine
with a partition rollout script that deletes pods one at a time and waits for
readiness:

```bash
for i in 2 1 0; do  # terminate followers before leader (highest ordinal first)
  kubectl delete pod distributed-core-$i -n distributed-core
  kubectl rollout status statefulset/distributed-core -n distributed-core --timeout=120s
done
```

Terminate highest ordinal first so pod-0 (often the bootstrap leader) goes
last, when the cluster has already settled on a new leader from higher ordinals.

### What NOT to do

- **Do not set `maxUnavailable: 2`** on a 3-node cluster — you lose quorum
  and reads/writes requiring majority consensus will block.
- **Do not use `Parallel` podManagementPolicy** during a rolling update with
  Raft — simultaneous terminations can drop quorum to 1 mid-rollout.
- **Do not skip `terminationGracePeriodSeconds`** — without it, K8s defaults
  to 30s which may not be enough for drain + leadership transfer + leave.

---

## PVC volumeClaimTemplates for Raft log and KVStore

StatefulSet pods that hold Raft log entries or KVStore data must have a
persistent volume that survives pod restarts and rescheduling. Use
`volumeClaimTemplates` — StatefulSet creates one PVC per pod and rebinds the
same PVC to the replacement pod when it's rescheduled.

### Sizing guidance

| Data stored | Starting size | Growth driver | Recommendation |
|---|---|---|---|
| Raft log only | 2 Gi | Entry rate × retention window | 5 Gi for moderate write workloads |
| KVStore (key-value only, no compaction offload) | 5 Gi | Key count × value size | 20 Gi for ≤ 1M keys at ~1 KB avg |
| Raft log + KVStore + WAL | 10 Gi | Both above | 30–50 Gi; enable compaction |
| Snapshot + log + WAL (full Raft state machine) | 20 Gi | Snapshot frequency × state size | 50 Gi; tune `snapshotIntervalEntries` |

Double the working-set estimate and add a 30% safety margin. PVC expansion
is possible on most storage classes but requires a brief pod bounce; it is
cheaper to over-provision initially.

### Storage class selection

| Cloud / environment | Recommended class | Notes |
|---|---|---|
| AWS EKS | `gp3` (via EBS CSI driver) | Decoupled IOPS/throughput; default for new clusters |
| GKE | `premium-rwo` | SSD-backed ReadWriteOnce |
| Azure AKS | `managed-premium` | Premium SSD |
| Bare-metal / local dev (Colima) | `local-path` | HostPath provisioner; not HA — dev only |
| Any cluster | `""` (empty) | Falls back to cluster default; safe for testing |

Use `ReadWriteOnce` access mode for all Raft/KVStore volumes — a PVC must be
mounted by exactly one pod at a time. `ReadWriteMany` (NFS/CephFS) adds
latency and is not recommended for low-latency consensus storage.

### Manifest

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: distributed-core
  namespace: distributed-core
spec:
  serviceName: distributed-core-svc
  replicas: 3
  selector:
    matchLabels:
      app: distributed-core
  template:
    metadata:
      labels:
        app: distributed-core
    spec:
      terminationGracePeriodSeconds: 45
      containers:
        - name: node
          image: my-app:1.0.0
          volumeMounts:
            - name: data
              mountPath: /var/lib/distributed-core   # path your app reads DATA_DIR from
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        storageClassName: gp3         # set to your cluster's preferred class
        resources:
          requests:
            storage: 20Gi
```

The `name: data` in `volumeClaimTemplates` must match the `volumeMounts[].name`
inside the container spec. Each pod (`distributed-core-0`, `distributed-core-1`,
…) gets its own PVC (`data-distributed-core-0`, `data-distributed-core-1`, …).

### Pointing distributed-core at the mount path

Pass the mount path via environment variable so the app code reads it at
runtime rather than hardcoding it:

```yaml
env:
  - name: DATA_DIR
    value: /var/lib/distributed-core
```

```ts
const cluster = await createCluster({
  nodeId: process.env.POD_NAME!,
  storage: {
    dataDir: process.env.DATA_DIR ?? './data',
  },
  // ...
});
```

### PVC lifecycle and deletion

StatefulSet `volumeClaimTemplates` PVCs are **not** deleted when you run
`kubectl delete statefulset`. This is intentional — it protects data from
accidental rollout errors. To fully decommission:

```bash
# Delete the StatefulSet first
kubectl delete statefulset distributed-core -n distributed-core

# Then manually delete each PVC
kubectl delete pvc data-distributed-core-0 data-distributed-core-1 data-distributed-core-2 \
  -n distributed-core
```

If you are using `helm uninstall`, add an `annotations` stanza to the
`volumeClaimTemplates` metadata to opt into automatic cleanup only if desired:

```yaml
volumeClaimTemplates:
  - metadata:
      name: data
      annotations:
        helm.sh/resource-policy: delete   # remove this line to keep PVCs on uninstall
```

The default (no annotation) keeps PVCs on `helm uninstall`, which is the safer
choice for production clusters.

---

## Port allocation and naming convention

Every distributed-core Pod exposes multiple ports, each with a distinct
protocol and consumer. Using a consistent naming convention lets Services,
NetworkPolicies, and probes reference ports by name rather than by number —
which makes manifests refactorable without hunting every numeric occurrence.

### Standard port table

| Port name | Number | Protocol | Consumer |
|-----------|--------|----------|---------|
| `gossip` | 7946 | TCP + UDP | Peer-to-peer gossip (membership, failure detection) |
| `rpc` | 8080 | TCP | Application-layer cluster RPC (ForwardingRouter, entity handoff) |
| `raft` | 8090 | TCP | Raft consensus (log replication, leader election) |
| `http` | 8081 | TCP | K8s liveness/readiness probes, admin endpoints |
| `metrics` | 9090 | TCP | Prometheus scrape endpoint (`/metrics`) |

These numbers are defaults; override via your cluster config if they
conflict with an existing allocation. Whatever numbers you choose, keep the
**names** stable — all manifests in this doc reference ports by name.

### Container spec

```yaml
containers:
  - name: node
    ports:
      - name: gossip
        containerPort: 7946
        protocol: TCP
      - name: gossip-udp
        containerPort: 7946
        protocol: UDP
      - name: rpc
        containerPort: 8080
        protocol: TCP
      - name: raft
        containerPort: 8090
        protocol: TCP
      - name: http
        containerPort: 8081
        protocol: TCP
      - name: metrics
        containerPort: 9090
        protocol: TCP
```

K8s requires separate port entries for TCP and UDP on the same number —
hence the `gossip` / `gossip-udp` split.

### Headless Service (gossip + RPC reachability)

The headless Service only needs to declare ports that other pods dial
directly. RPC and gossip are the primary peer-to-peer channels:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: distributed-core-svc
  namespace: distributed-core
spec:
  clusterIP: None
  publishNotReadyAddresses: true
  selector:
    app: distributed-core
  ports:
    - name: gossip
      port: 7946
      protocol: TCP
    - name: gossip-udp
      port: 7946
      protocol: UDP
    - name: rpc
      port: 8080
      protocol: TCP
    - name: raft
      port: 8090
      protocol: TCP
```

### Metrics Service (Prometheus scrape)

Prometheus discovers pods via a separate non-headless ClusterIP Service
(or a ServiceMonitor's `port:` reference):

```yaml
apiVersion: v1
kind: Service
metadata:
  name: distributed-core-metrics
  namespace: distributed-core
  labels:
    app: distributed-core
    component: metrics
spec:
  selector:
    app: distributed-core
  ports:
    - name: metrics
      port: 9090
      targetPort: metrics
```

For a worked ServiceMonitor example see
`docs/patterns/k8s-deployment.md#TODO-servicemonitor` (task 1437).

### Environment-variable wiring

Pass ports to the application via env so config files stay symbolic:

```yaml
env:
  - name: PORT_RPC
    value: "8080"
  - name: PORT_RAFT
    value: "8090"
  - name: PORT_GOSSIP
    value: "7946"
  - name: PORT_HTTP
    value: "8081"
  - name: PORT_METRICS
    value: "9090"
```

```ts
const cluster = await createCluster({
  transport: {
    type: 'tcp',
    port: Number(process.env.PORT_RPC ?? '8080'),
    gossipPort: Number(process.env.PORT_GOSSIP ?? '7946'),
    // ...
  },
});
```

---

## Pod anti-affinity and topology spread

Spreading distributed-core pods across failure domains (nodes, zones) is
critical for a Raft or gossip cluster: if two of three pods land on the
same host and that host fails, the cluster loses quorum. Use K8s
`topologySpreadConstraints` and `podAntiAffinity` to enforce separation.

### topologySpreadConstraints (recommended)

`topologySpreadConstraints` is the modern replacement for anti-affinity
for zone spread — it distributes pods as evenly as possible across a given
topology key:

```yaml
spec:
  template:
    spec:
      topologySpreadConstraints:
        # Spread across availability zones — hard requirement in prod
        - topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule   # hard: refuse to schedule if can't spread
          maxSkew: 1                          # allow at most 1-pod imbalance between zones
          labelSelector:
            matchLabels:
              app: distributed-core

        # Spread across physical nodes — soft preference
        - topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway  # soft: prefer spread but don't block
          maxSkew: 1
          labelSelector:
            matchLabels:
              app: distributed-core
```

**`whenUnsatisfiable` values:**
- `DoNotSchedule` (hard): Pod remains Pending if the constraint cannot be
  satisfied. Use for zone spread in production where losing quorum on a
  zone failure is unacceptable.
- `ScheduleAnyway` (soft): Pod is scheduled regardless, but the scheduler
  prefers placements that satisfy the constraint. Use for host spread and
  for dev clusters where fewer hosts make hard constraints impractical.

**`maxSkew: 1`** means the maximum difference between the busiest and
least-busy zone is 1 pod. For a 3-node cluster across 3 zones this
gives exactly 1 pod per zone.

### podAntiAffinity (alternative, still valid)

For clusters that don't have zone labels or for simple host-level
anti-affinity, `podAntiAffinity` is equivalent:

```yaml
spec:
  template:
    spec:
      affinity:
        podAntiAffinity:
          # Hard: block two pods from landing on the same host
          requiredDuringSchedulingIgnoredDuringExecution:
            - topologyKey: kubernetes.io/hostname
              labelSelector:
                matchLabels:
                  app: distributed-core

          # Soft: prefer spreading across availability zones
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              podAffinityTerm:
                topologyKey: topology.kubernetes.io/zone
                labelSelector:
                  matchLabels:
                    app: distributed-core
```

`requiredDuringSchedulingIgnoredDuringExecution` (hard) blocks two pods
from ever landing on the same host. `preferredDuringScheduling…` (soft)
scores zone spread as preferred but does not block scheduling.

### Prod vs dev posture

| Constraint | Production | Dev (Colima / local kind) |
|---|---|---|
| Zone spread | Hard (`DoNotSchedule`) | Omit or soft (`ScheduleAnyway`) — local clusters have one zone |
| Host spread | Hard (`DoNotSchedule`) | Soft (`ScheduleAnyway`) — fewer hosts available |
| Node pool targeting | Yes, via `nodeSelector` or `nodeAffinity` | Not needed |

In a dev cluster with fewer hosts than replicas, a hard zone constraint
leaves pods Pending indefinitely. Default dev manifests should use soft
constraints or omit topology constraints entirely.

### Complete StatefulSet snippet

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: distributed-core
  namespace: distributed-core
spec:
  replicas: 3
  serviceName: distributed-core-svc
  selector:
    matchLabels:
      app: distributed-core
  template:
    metadata:
      labels:
        app: distributed-core
    spec:
      topologySpreadConstraints:
        - topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          maxSkew: 1
          labelSelector:
            matchLabels:
              app: distributed-core
        - topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          maxSkew: 1
          labelSelector:
            matchLabels:
              app: distributed-core
      containers:
        - name: node
          image: my-app:1.0.0
          # ... ports, env, probes, volumeMounts
```

### Why this matters for quorum

A 3-node Raft cluster tolerates **one** node failure (`floor(3/2) = 1`).
If two pods co-locate on one host and that host fails, both pods disappear
simultaneously — quorum drops from 3 to 1 and the cluster becomes
unavailable. Hard zone + soft host spread guarantees a single host failure
removes at most one pod, keeping quorum at 2/3.

---

## NetworkPolicy for node-to-node traffic

By default, all pods in a namespace can reach each other on any port. A
`NetworkPolicy` restricts inbound traffic so that cluster ports (gossip, RPC,
Raft) are only reachable from other distributed-core pods in the same
namespace — not from arbitrary workloads or external clients.

### Deny-by-default baseline

Before adding allow rules, install a default-deny policy for the namespace.
This ensures any port not explicitly allowed is blocked:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-ingress
  namespace: distributed-core
spec:
  podSelector: {}        # applies to all pods in the namespace
  policyTypes:
    - Ingress
```

A matching egress deny-all is also recommended but left to the operator —
egress rules must allow DNS (UDP 53) and any external service the app calls.

### Allow node-to-node cluster traffic

Permit gossip, RPC, and Raft traffic between pods that share the
`app: distributed-core` label:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: distributed-core-cluster-ingress
  namespace: distributed-core
spec:
  podSelector:
    matchLabels:
      app: distributed-core
  policyTypes:
    - Ingress
  ingress:
    # Gossip TCP — membership, failure detection
    - from:
        - podSelector:
            matchLabels:
              app: distributed-core
      ports:
        - protocol: TCP
          port: 7946

    # Gossip UDP
    - from:
        - podSelector:
            matchLabels:
              app: distributed-core
      ports:
        - protocol: UDP
          port: 7946

    # RPC — ForwardingRouter, entity handoff
    - from:
        - podSelector:
            matchLabels:
              app: distributed-core
      ports:
        - protocol: TCP
          port: 8080

    # Raft — log replication, leader election
    - from:
        - podSelector:
            matchLabels:
              app: distributed-core
      ports:
        - protocol: TCP
          port: 8090
```

### Allow K8s probes and metrics scrape

K8s health probes originate from the node's kubelet IP, not from a pod.
Prometheus scrape comes from the Prometheus pod(s). Both need explicit allow
rules:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: distributed-core-probe-metrics-ingress
  namespace: distributed-core
spec:
  podSelector:
    matchLabels:
      app: distributed-core
  policyTypes:
    - Ingress
  ingress:
    # K8s liveness/readiness probes (kubelet → pod; source is node IP, not a pod)
    # Allow from any source on the health port — kubelet IPs vary per node.
    - ports:
        - protocol: TCP
          port: 8081

    # Prometheus scrape — allow from Prometheus pods (typically in monitoring ns)
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
          podSelector:
            matchLabels:
              app.kubernetes.io/name: prometheus
      ports:
        - protocol: TCP
          port: 9090
```

Adjust the Prometheus namespace/label selectors to match your actual
Prometheus installation. For kube-prometheus-stack the default selector is
`app.kubernetes.io/name: prometheus`.

### Allow cross-namespace consumer access (optional)

If consumer pods (e.g., `websocket-gateway`) live in a different namespace
and need to call the distributed-core RPC port, add a namespaced ingress rule:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: distributed-core-consumer-ingress
  namespace: distributed-core
spec:
  podSelector:
    matchLabels:
      app: distributed-core
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: websocket-gateway
          podSelector:
            matchLabels:
              app: websocket-gateway
      ports:
        - protocol: TCP
          port: 8080   # RPC only; consumers do not need gossip or Raft ports
```

### Verification

After applying policies, verify that traffic is correctly gated:

```bash
# From a distributed-core pod — should succeed (same-namespace peer)
kubectl exec -n distributed-core distributed-core-0 -- \
  nc -zv distributed-core-1.distributed-core-svc.distributed-core.svc.cluster.local 8080

# From an unrelated pod in a different namespace — should time out
kubectl run test --rm -it --image=busybox --restart=Never -n default -- \
  nc -zv -w3 distributed-core-0.distributed-core-svc.distributed-core.svc.cluster.local 8080
```

### Port number vs port name in NetworkPolicy

NetworkPolicy `ports[].port` accepts a number **or** a named port from the
target pod's container spec. Named ports are more resilient to port
remapping:

```yaml
ports:
  - protocol: TCP
    port: rpc      # resolves to containerPort named "rpc" on the target pod
```

Named port resolution requires the NetworkPolicy implementation to support
it (most CNI plugins do). Fall back to numeric ports if you observe
unexpected blocks.

---

## Seed discovery: Pattern B — EndpointSlice watch

Pattern A (DNS lookup on the headless Service) gives a snapshot of live pod
IPs at startup. Pattern B upgrades this to a **live membership feed**: the
node watches the K8s EndpointSlice API and feeds address changes directly
into the cluster as peers join or leave.

Use Pattern B when:
- You have a large cluster (10+ pods) where a single DNS snapshot at startup
  can miss recently-added pods before DNS TTL expires.
- You want near-instant seed refresh after a rolling update without waiting
  for DNS TTL.
- You need health-aware seed selection (EndpointSlice carries readiness per
  endpoint).

Pattern A is sufficient for most three-to-five node clusters and requires no
K8s RBAC. Pattern B adds a `ServiceAccount` + `ClusterRole` for
`endpointslices` read access.

### RBAC prerequisites

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: distributed-core
  namespace: distributed-core
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: distributed-core-endpointslice-reader
  namespace: distributed-core
rules:
  - apiGroups: ["discovery.k8s.io"]
    resources: ["endpointslices"]
    verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: distributed-core-endpointslice-reader
  namespace: distributed-core
subjects:
  - kind: ServiceAccount
    name: distributed-core
    namespace: distributed-core
roleRef:
  kind: Role
  name: distributed-core-endpointslice-reader
  apiGroup: rbac.authorization.k8s.io
```

Mount the service account in the StatefulSet:

```yaml
spec:
  template:
    spec:
      serviceAccountName: distributed-core
```

### EndpointSlice watcher implementation

The K8s in-cluster client uses the service account token mounted at
`/var/run/secrets/kubernetes.io/serviceaccount/`. The `@kubernetes/client-node`
package reads it automatically when `loadFromCluster()` is called.

```ts
import * as k8s from '@kubernetes/client-node';
import { SeedNodeRegistry } from 'distributed-core';

/**
 * Watches EndpointSlices for `svcName` and keeps `registry` in sync.
 * Resolves with the initial snapshot; updates arrive asynchronously.
 */
export async function watchEndpointSliceSeeds(
  svcName: string,
  namespace: string,
  port: number,
  registry: SeedNodeRegistry,
): Promise<void> {
  const kc = new k8s.KubeConfig();
  kc.loadFromCluster();

  const watch = new k8s.Watch(kc);
  const discoveryApi = kc.makeApiClient(k8s.DiscoveryV1Api);

  // Fetch initial snapshot before starting the watch stream
  const { body } = await discoveryApi.listNamespacedEndpointSlice(
    namespace,
    undefined,
    undefined,
    undefined,
    `kubernetes.io/service-name=${svcName}`,
  );

  for (const slice of body.items) {
    syncSlice(slice, port, registry);
  }

  // Open a long-running watch for delta updates
  await watch.watch(
    `/apis/discovery.k8s.io/v1/namespaces/${namespace}/endpointslices`,
    { labelSelector: `kubernetes.io/service-name=${svcName}` },
    (type, slice: k8s.V1EndpointSlice) => {
      if (type === 'DELETED') {
        removeSeedsFromSlice(slice, registry);
      } else {
        // ADDED or MODIFIED
        syncSlice(slice, port, registry);
      }
    },
    (err) => {
      if (err) console.error('[seed-watch] watch error:', err);
      // Re-start the watch after a brief back-off
      setTimeout(() => watchEndpointSliceSeeds(svcName, namespace, port, registry), 5_000);
    },
  );
}

function syncSlice(
  slice: k8s.V1EndpointSlice,
  port: number,
  registry: SeedNodeRegistry,
): void {
  for (const ep of slice.endpoints ?? []) {
    const ready = ep.conditions?.ready ?? false;
    const address = ep.addresses?.[0];
    if (!address) continue;

    const id = ep.targetRef?.name ?? address;   // pod name or IP fallback
    registry.upsertSeed({
      id,
      address,
      port,
      priority: 100,
      isPermanent: false,
      health: {
        isAvailable: ready,
        lastSeen: ready ? Date.now() : 0,
        failures: ready ? 0 : 1,
      },
    });
  }
}

function removeSeedsFromSlice(
  slice: k8s.V1EndpointSlice,
  registry: SeedNodeRegistry,
): void {
  for (const ep of slice.endpoints ?? []) {
    const id = ep.targetRef?.name ?? ep.addresses?.[0];
    if (id) registry.removeSeed(id);
  }
}
```

### Bootstrap integration

```ts
import { createCluster, SeedNodeRegistry } from 'distributed-core';

const registry = new SeedNodeRegistry();

// Start the watch before bootstrapping the cluster.
// The initial snapshot populates `registry` before createCluster resolves.
await watchEndpointSliceSeeds(
  'distributed-core-svc',
  process.env.NAMESPACE!,
  Number(process.env.PORT_RPC ?? '8080'),
  registry,
);

const cluster = await createCluster({
  nodeId: process.env.POD_NAME!,
  topic: 'distributed-core',
  transport: {
    type: 'tcp',
    address: '0.0.0.0',
    port: Number(process.env.PORT_RPC ?? '8080'),
    announceAddress: `${process.env.POD_NAME}.distributed-core-svc.${process.env.NAMESPACE}.svc.cluster.local`,
    seedNodes: registry.getHealthySeeds().map((s) => `${s.address}:${s.port}`),
  },
});

// After initial join, the watch keeps registry current.
// Periodic re-joins (if the cluster supports them) can call
// cluster.refreshPeers(registry.getHealthySeeds()) as addresses change.
```

### Pattern A vs Pattern B comparison

| Dimension | Pattern A (DNS) | Pattern B (EndpointSlice watch) |
|---|---|---|
| RBAC required | None | `endpointslices` read in namespace |
| Staleness | DNS TTL (typically 5–30s) | Near-real-time (watch delta) |
| Readiness awareness | No (DNS includes unready IPs if `publishNotReadyAddresses: true`) | Yes (`conditions.ready` per endpoint) |
| Complexity | Low | Medium |
| Recommended for | ≤5 nodes, simple setups | 5+ nodes, fast rolling updates, health-aware join |

Both patterns are correct — choose based on your cluster size and how
quickly you need seed freshness after membership changes.
