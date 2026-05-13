# Integration Guide

This guide walks an external project through consuming `distributed-core`. For the curated map of public APIs see [`API.md`](./API.md). For every exported symbol with full type signatures, generate the TypeDoc reference (`npm run docs:api`) and open `docs/api/index.html`.

## 1. Install

```bash
npm install distributed-core
```

Peer requirements: Node.js ≥ 18, TypeScript ≥ 5 (if you consume types). The package ships dual CJS + ESM builds and per-subpath types.

## 2. Subpath imports

`distributed-core` exposes six entrypoints. Pick the smallest one that covers your use case — narrower imports give better tree-shaking and a smaller mental footprint.

| Subpath | Use when you want… |
|---|---|
| `distributed-core` | Anything. Re-exports all public symbols. |
| `distributed-core/frontdoor` | Just the ergonomic factories: `createNode`, `createCluster`, `createAgent`. |
| `distributed-core/gateway` | Real-time gateway primitives: PubSub, Presence, Channels, Queues, MessageRouter. |
| `distributed-core/routing` | Resource ownership & forwarding: `ResourceRouter`, `ForwardingRouter`, placement strategies. |
| `distributed-core/applications/pipeline` | Pipeline application module: `PipelineModule`, `PipelineExecutor`, `LLMClient`. |
| `distributed-core/testing` | Test-only fixtures: `FixtureCluster`, `FixtureEventBus`, `FixtureLLMClient`. Use under `devDependencies`. |

Examples:

```ts
import { createNode } from 'distributed-core/frontdoor';
import { ResourceRouter, HashPlacement } from 'distributed-core/routing';
import { PubSubManager } from 'distributed-core/gateway';
import { PipelineModule } from 'distributed-core/applications/pipeline';
import { FixtureCluster } from 'distributed-core/testing';
```

## 3. Pick your entrypoint

There are three layered entrypoints. Start with the highest one that fits and drop down only when you need control.

> **Naming convention.** The public surface uses `*Config` as the canonical
> form. A few legacy `*Options` names — `NodeOptions`, `ClusterOptions`,
> `AgentOptions`, `ClaimOptions`, `CrdtRegistryOptions`, `StoreSnapshotOptions`
> — remain exported as soft-`@deprecated` aliases through v0.4.x; their
> `*Config` counterparts (`NodeConfig`, `ClusterFactoryConfig`, `AgentConfig`,
> `ClaimConfig`, `CrdtRegistryConfig`, `StoreSnapshotConfig`) are functionally
> identical and preferred. Note: the `createCluster` types use
> `ClusterFactoryConfig` (not `ClusterConfig`) because `ClusterConfig` is
> reserved for the lower-level `Cluster` facade.

### 3a. `createNode` — single-process node

The fastest path. Boots a node with all subsystems wired (cluster, router, pubsub, presence, channels, queues, connections).

```ts
import { createNode } from 'distributed-core/frontdoor';

const node = await createNode({ autoStart: true });

const pubsub = node.getPubSub();
await pubsub.subscribe('events', (msg) => console.log(msg));
await pubsub.publish('events', { hello: 'world' });

await node.stop();
```

Common options on `NodeConfig` (preferred; the legacy `NodeOptions` name is a soft-`@deprecated` alias retained through v0.4.x — both are functionally identical):

- `transport: 'in-memory' | 'websocket' | 'tcp' | 'udp' | 'http'` — default `'in-memory'`.
- `port`, `address` — bind for non-in-memory transports.
- `seedNodes: string[]` — for cluster discovery.
- `persistence: 'memory' | 'wal'` — default `'memory'`.
- `metrics`, `diagnostics`, `chaos`, `logging` — toggle subsystems.
- `autoStart: boolean` — call `.start()` for you.
- `id?: string` — explicit node id; auto-generated if omitted.
- `identityFile?: string` — path to a file that persists this node's id across restarts. The file is created on first boot and read thereafter, so a node restarting under the same `identityFile` rejoins the cluster under its previous identity. Use this in production to enable safe rolling deploys. Mutually exclusive with `id`; `id` wins if both are provided.

#### Stable identity across restarts

```ts
const node = await createNode({
  identityFile: '/var/lib/social-api/node-id',
  transport: 'tcp',
  autoStart: true,
});
```

Or use the helper directly when you want full control:

```ts
import { loadOrCreateNodeId } from 'distributed-core';

const id = await loadOrCreateNodeId('/var/lib/social-api/node-id');
const node = await createNode({ id, autoStart: true });
```

### 3b. `createCluster` — multi-node in one process

For local demos and tests. Boots N nodes with sequential ports and shared `clusterId`.

```ts
import { createCluster } from 'distributed-core/frontdoor';

const cluster = await createCluster({
  size: 3,
  transport: 'websocket',
  basePort: 8000,
  autoStart: true,
});

const [a, b, c] = cluster.nodes;
await cluster.stop();
```

### 3c. `Cluster.createSingleNode` — single-node `Cluster` shortcut (v0.6.6+)

For consumers that want the lower-level `Cluster` facade (router, registry, lock, pubsub, clusterManager, failureDetector all surfaced as readonly fields) but are running in single-process / single-node mode. Defaults `pubsub` to `{ type: 'memory' }`, `transport` to `{ type: 'in-memory' }`, and auto-generates `topic` as `cluster-${nodeId}` — saves ~10 lines of boilerplate over `Cluster.create()`.

```ts
import { Cluster } from 'distributed-core';

const cluster = await Cluster.createSingleNode({
  nodeId: 'node-A',
  registry: { type: 'memory' }, // 'memory' | 'wal' | 'crdt' | 'raft'
});
await cluster.start();
// cluster.router, cluster.registry, cluster.lock, cluster.pubsub, ... are wired
await cluster.stop();
```

Use this when:
- Single-process / single-node deployments (the common consumer case today).
- You want the `Cluster` facade's primitives (router/lock/election/scope) without filling out `pubsub`, `transport`, and `topic` boilerplate.

For multi-node deployments use [`Cluster.create`](#3d-clustercreate--full-control) directly so you can supply real `transport` / `pubsub` configs. Optional fields (`metrics`, `logger`, `autoReclaim`, `locks`, `failureDetection`) are passed through unchanged.

### 3d. `Cluster.create` — full control

The lowest-level facade. Same surface as `createSingleNode` but you supply `topic`, `pubsub`, and (optionally) `transport` yourself — required for multi-node deployments and for Redis-backed pubsub.

```ts
import { Cluster } from 'distributed-core';

const cluster = await Cluster.create({
  nodeId: 'node-A',
  topic: 'app.events',
  pubsub: { type: 'redis', url: 'redis://localhost:6379' },
  transport: { type: 'tcp', port: 9100, seedNodes: ['node-B@10.0.0.2:9100'] },
  registry: { type: 'wal', walPath: '/var/lib/app/registry.wal' },
});
await cluster.start();
```

### 3e. `createAgent` — node + range coordinator

For partition-aware workloads (KV stores, queues, sharded pipelines). You provide a `RangeHandler`; the framework owns range placement.

```ts
import { createAgent, createRangeHandler } from 'distributed-core';

const handler = createRangeHandler({
  onRangeAssigned: async (rangeId) => { /* ... */ },
  onRangeRevoked: async (rangeId) => { /* ... */ },
  onMessage: async (rangeId, msg) => { /* ... */ },
});

const agent = await createAgent({
  rangeHandler: handler,
  coordinator: 'gossip',
  ringId: 'my-ring',
  autoStart: true,
});
```

## 4. Composing primitives directly

When the front-door factories are too opinionated, compose primitives yourself. This is what `createNode` does internally.

```ts
import {
  EntityRegistryFactory,
  EntityRegistrySyncAdapter,
  ResourceRouter,
  HashPlacement,
  DistributedLock,
  ClusterLeaderElection,
} from 'distributed-core';

const registry = EntityRegistryFactory.createMemory('node-A');
await registry.start();

const sync = new EntityRegistrySyncAdapter(registry, pubsub, 'node-A', { topic: 'entities' });
await sync.start();

const router = new ResourceRouter('node-A', registry, clusterManager, {
  placement: new HashPlacement(),
});
await router.start();

const lock = new DistributedLock(registry, 'node-A');
const election = new ClusterLeaderElection('my-group', 'node-A', lock, router);
await election.start();
```

See `examples/cluster-collab` and `examples/live-video` in the repo for nine- and twelve-primitive compositions.

## 5. Routing with `ForwardingRouter`

If a request hits a node that doesn't own the resource, forward it to the owning node over HTTP.

```ts
import {
  ForwardingRouter,
  HttpForwardingTransport,
  ForwardingServer,
} from 'distributed-core/routing';

const transport = new HttpForwardingTransport({ /* ... */ });
const forwarder = new ForwardingRouter(router, transport);

// On the server side that receives forwarded calls:
const server = new ForwardingServer({ router, port: 9000, handler: async (req) => { /* ... */ } });
await server.start();

try {
  const result = await forwarder.forward(resourceId, '/path', body);
} catch (e) {
  if (e instanceof LocalResourceError) {
    // we own it — handle locally
  }
}
```

For TLS / mTLS use `HttpsForwardingTransport` + `HttpsForwardingServer` (identical wire protocol).

## 6. Lifecycle contract

Every stateful primitive implements `LifecycleAware`:

```ts
interface LifecycleAware {
  start(): Promise<void>;
  stop(): Promise<void>;
  isStarted(): boolean;
}
```

Rules of thumb:
- Always `await start()` before use; always `await stop()` on shutdown.
- Stop in reverse dependency order (e.g. stop the router before the registry).
- Never reuse a stopped instance — create a new one.

## 7. Errors

All errors extend `CoreError`. Catch the specific type when you can:

```ts
import {
  NotStartedError,
  AlreadyStartedError,
  ConflictError,
  CoreTimeoutError,
  EntityNotFoundError,
  EntityAlreadyExistsError,
  NotOwnedByNodeError,
} from 'distributed-core';
```

Routing-specific errors live in `distributed-core/routing`: `LocalResourceError`, `UnroutableResourceError`, `MisdirectedError`, `TimeoutError`.

## 8. Observability

```ts
import { MetricsRegistry } from 'distributed-core';

const metrics = new MetricsRegistry('node-A');
const counter = metrics.counter('events_total', { label: 'value' });
counter.inc();

const snapshot = metrics.getSnapshot();
```

Toggle Prometheus-format export via `PrometheusHttpExporter`. For richer cluster-wide views see `ClusterIntrospection`, `StateAggregator`, `ObservabilityManager` in the root export.

## Metrics and Prometheus

### Prometheus label conventions

`MetricsRegistry` is unopinionated about labels. For a multi-service deployment, set three canonical labels once via `defaultLabels` so every metric is queryable by service / node / cluster without per-call boilerplate:

| Label | Meaning | Example |
|---|---|---|
| `service` | Logical service name (the consuming app) | `social-api` |
| `node_id` | Stable per-process id (same value passed to `createNode({ id })`) | `node-A` |
| `cluster_id` | Cluster-wide id; same on every node in a cluster | `prod-us-east` |

Set them at registry construction:

```ts
const metrics = new MetricsRegistry(nodeId, {
  defaultLabels: {
    service: 'social-api',
    node_id: nodeId,
    cluster_id: process.env.CLUSTER_ID ?? 'dev',
  },
});
```

Or pass labels per-metric (merged on top of `defaultLabels`; call-site labels win on key collision):

```ts
const counter = metrics.counter('requests_total', { endpoint: '/health' });
counter.inc();
```

Use `metrics.child(namespace, extraLabels)` for sub-component scoping -- child registries share the parent's underlying metric instances so counters incremented on the child are visible in the parent's snapshot.

### Histogram semantics

`Histogram` is a fixed-size **ring buffer**, not a sliding time window. Each histogram retains the most recent `maxObservations` samples (default **1000**). Older observations are overwritten in FIFO order; there is no time-based eviction.

**No pre-defined bucket boundaries at the registry level.** Snapshots compute `min`, `max`, `mean`, `p50`, `p90`, `p99` by sorting the retained samples. Override the buffer size per histogram via the third argument:

```ts
// Keep the last 10,000 observations for fine-grained tail latency
const h = metrics.histogram('http.request.duration_ms', { route: '/health' }, 10_000);
h.observe(elapsedMs);

// Read percentiles from the snapshot
const snap = h.getSnapshot();
// snap => { count, sum, min, max, mean, p50, p90, p99 }
console.log(`p99 latency: ${snap.p99} ms`);
```

**When p99 is reliable.** If the histogram receives `>> maxObservations` samples per scrape interval, p99 reflects only the most recent `maxObservations` samples -- i.e. recent traffic. If the rate is low (e.g. 50 samples/min on a default 1000-slot buffer), p99 can be dominated by stale data minutes old; size up `maxObservations` or scrape more frequently.

**PrometheusExporter bucket boundaries.** When `PrometheusHttpExporter` renders a histogram for Prometheus scrape, it maps the snapshot onto cumulative `_bucket` series using these default upper bounds (milliseconds):

```
0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, +Inf
```

Override them via `formatOptions.histogramBuckets` on the exporter. For hard SLA reporting, prefer external aggregation (`histogram_quantile` over `_bucket` series) rather than the in-process p99.

### PrometheusHttpExporter `path` option

`PrometheusHttpExporter` serves a Prometheus scrape endpoint over HTTP. The `path` option defaults to `'/metrics'` but can be customized. Constructor signature:

```ts
new PrometheusHttpExporter(registry: MetricsRegistry, options?: {
  port?: number;    // default 9464
  host?: string;    // default '0.0.0.0'
  path?: string;    // default '/metrics'
  formatOptions?: FormatPrometheusOptions;
});
```

Example:

```ts
import { PrometheusHttpExporter } from 'distributed-core';

const exporter = new PrometheusHttpExporter(metrics, {
  port: 9090,
  path: '/custom/metrics',
});
await exporter.start();
// Scrape at http://host:9090/custom/metrics
await exporter.stop();
```

Use this when mounting the scrape endpoint behind a sidecar that already owns `/metrics`, or when co-locating multiple exporters on one port via different paths.

## 8a. Write-Ahead Log (WAL)

When `persistence: 'wal'` is set on `NodeConfig`, `EventBus` durably appends every published event to a write-ahead log before broadcasting. On restart, the WAL is streamed once to restore the version counter.

### WAL file layout

There is no enforced layout -- each consumer picks a path via `WALConfig.filePath`. Recommended convention:

```
<dataDir>/wal/<nodeId>.log          # active segment
<dataDir>/wal/<nodeId>.log.0001     # oldest rotated segment
<dataDir>/wal/<nodeId>.log.0002     # next rotated segment
...
```

Defaults consumers should adopt:

| Environment | `<dataDir>` |
|---|---|
| Docker / k8s | `/var/lib/distributed-core` (mount a `PersistentVolume` here) |
| Local dev | `./data` (gitignore it) |

So a node with `id: 'node-A'` in production writes to `/var/lib/distributed-core/wal/node-A.log`. Co-locating WAL with `identityFile` (section 3a) keeps a node's full durable state under one mount.

**Segment rotation.** The active segment is always `<filePath>` (no suffix). When it exceeds `maxFileSize`, `WALWriter` closes it and `WALSegmentManager` renames it to `<filePath>.NNNN` (zero-padded 4-digit suffix starting at `0001`). A fresh active segment is opened in its place. The rename is atomic on POSIX filesystems, so a crash mid-rotation leaves either the old or rotated file intact -- never both, never neither. The next suffix is derived from the directory listing, not in-memory state, so it is crash-safe.

On replay, segments are read in ascending suffix order, then the active segment -- which is also LSN order for an append-only WAL.

**`WALConfig` options:**

| Option | Default | Effect |
|---|---|---|
| `filePath` | `'./data/entity.wal'` | Path to the active WAL segment |
| `maxFileSize` | `100 MB` | Active segment rotates when it exceeds this size |
| `syncInterval` | `1000` (ms) | Periodic `fsync` interval; `0` disables the timer |
| `checksumEnabled` | `true` | Validate entry checksums on append |
| `compressionEnabled` | `false` | Reserved; not yet implemented |

**Interaction with EventBus compaction.** `EventBus.compact()` rewrites the WAL, keeping only the last N events per event type (default 100). During compaction the writer is closed and reopened; concurrent `publish()` calls are serialized behind the compaction promise so they never observe the writer as `null`. Auto-compaction can be configured via `autoCompactIntervalMs` and `autoCompactOptions` in `EventBusConfig`.

### fsync-failure semantics

**Atomic writes.** `atomicWriteFile` follows write-temp, fsync, rename, dir-fsync. If the temp-file fsync fails, the error propagates to the caller and the temp file is cleaned up; the original file is left untouched. The directory fsync is best-effort -- it logs a warning on failure but does not throw.

**Per-append durability.** `WALFileImpl.flush()` calls `fileHandle.sync()` (a real `fsync(2)`) on the open WAL fd. There is no write batching -- each `append()` writes immediately via `fileHandle.write()`, and `EventBus.publish()` calls `sync()` after every append.

**What a successful `publish()` guarantees.** `EventBus.publish()` awaits `walWriter.append()` then `walWriter.sync()` before broadcasting to subscribers. When `publish()` resolves, the event bytes have been fsync'd to stable storage. A crash after resolution will not produce a WAL gap.

**What happens if fsync fails.** Any write or fsync failure (`ENOSPC`, `EIO`, checksum mismatch) rejects the `publish()` promise. The event is not broadcast to subscribers, so the failure is atomic -- callers should catch the rejection and treat it as a durability failure.

**Background sync path.** `WALWriter` runs a periodic sync (default every 1 s, configurable via `syncInterval`). Errors in the periodic sync are logged with `console.error` and swallowed -- they do not propagate to EventBus consumers. There is no `'persist-error'` event today. Since the default code path fsyncs synchronously on every `publish()`, the periodic sync is a safety net, not the primary durability mechanism. **Known limitation:** a process that publishes infrequently and relies on the periodic sync may discover failures only via stderr logs.

**Recommendations for high-durability deployments:**

1. Always `try/catch` around `publish()` and treat rejections as durability failures -- fail the upstream request rather than retrying blindly.
2. Use a filesystem that supports `fsync` reliably (ext4, XFS, ZFS). Avoid NFS or FUSE mounts for WAL directories.
3. Monitor disk space; `ENOSPC` is the most common real-world fsync failure.
4. Set `autoCompactIntervalMs` to bound WAL growth and keep replay times short after restarts.

## 8b. Application modules

`ApplicationModule` is the base class for pluggable modules hosted by `ApplicationRegistry`. The canonical reference implementation is `examples/chat/src/ChatApplicationModule.ts` — it is heavily annotated and is **the template** for third-party module authors. Read it before writing your own.

### 8b.1 Cross-module event routing

Modules share a single `EventBus` via `ApplicationModuleContext.pubsub`. Any module can publish or subscribe to any topic, so collisions are possible.

**Convention:** prefix every topic with the module name:

```
<module-name>.<event-name>
```

Examples: `chat.room-created`, `pipeline.run-completed`, `presence.heartbeat`. Modules subscribing to another module's events depend on its public topic surface; treat that surface as part of the module's API contract.

### 8b.2 Wire-format versioning (limitation)

There is **no built-in wire-format versioning** for inter-module or inter-node messages. During a rolling deploy the cluster runs mixed module versions simultaneously: every event payload published by a new node must be deserializable by an old node and vice versa.

Practical rules:

- Add fields, never remove or rename them.
- New required fields = breaking change → ship as a stop-the-world deploy, not a rolling deploy.
- Bump a `schemaVersion` field inside the payload so consumers can branch on it; old consumers ignoring an unknown version is preferable to crashing.

This is an acknowledged gap, not a design choice — see DC-6.2 in `ROADMAP.md`.

## 8c. Test fixtures (`distributed-core/testing`)

Drop-in fixtures for jest / vitest / mocha. Listed under `devDependencies` only — they pull no extra runtime weight into your production bundle.

```ts
import { FixtureCluster, FixtureEventBus } from 'distributed-core/testing';

const cluster = new FixtureCluster({ size: 3 });
await cluster.start();
await cluster.waitForConvergence();

await cluster.kill(1);                     // graceful node.stop()
expect(cluster.allReady()).toBe(false);
await cluster.stop();
```

`FixtureEventBus` exposes a `waitForMessage(topic, predicate, timeoutMs?)` so tests assert on observed traffic without timing tricks. `FixtureLLMClient` is re-exported from the pipeline module for tests that exercise pipeline runs without hitting a real LLM.

All three implement `LifecycleAware` so `await cluster.stop()` in `afterEach` is enough.

## 9. Reference workloads (`examples/`)

Each subfolder is a self-contained, runnable demo. Use them as integration templates.

| Example | Demonstrates |
|---|---|
| `kv-database` | `RangeCoordinator`, `RangeHandler`, `StateStore` |
| `queue-worker` | `RangeCoordinator` for work partitioning |
| `api-server` | `Node` + `Router` + `ConnectionManager` |
| `management-agent` | `DiagnosticTool`, `MetricsTracker`, `ChaosInjector` |
| `cluster-collab` | Nine-primitive composition with failover |
| `live-video` | Twelve-primitive high-frequency stub |
| `pipelines` | `PipelineModule` end-to-end |
| `cluster-multinode` | Real two-process `tcp` / `websocket` cluster with `loadOrCreateNodeId` for stable identity across restarts |
| `room-ownership` | `RebalanceManager` + `HashPlacement` + `ownership:gained` / `ownership:lost` hooks |
| `chat`, `cluster-redis`, `cluster-facade` | Gateway + transport variants |

## 10. Versioning & stability

Pre-1.0. Public surface is the symbols re-exported from `src/index.ts` and the five subpath `index.ts` files (`frontdoor`, `gateway`, `routing`, `applications/pipeline`, `testing`). Internal modules (anything imported via deeper paths) may break between minor versions. See `CHANGELOG.md` for the per-release contract.

## 11. Generating API docs locally

```bash
npm run docs:api          # one-shot HTML in docs/api/
npm run docs:api:watch    # rebuild on save
```

Open `docs/api/index.html` in a browser. The TypeDoc output is the authoritative reference for every exported symbol — these handwritten docs only cover the integration shape.

## Graceful leave semantics

When a node calls `node.stop()`, the cluster performs a **graceful leave**: the departing node announces its intent before tearing down. Surviving peers observe the following event sequence on their `ClusterManager` (or equivalently on a `NodeHandle`, which delegates to `ClusterManager`).

### Event sequence on a surviving peer

| Time | Event | Payload | What happened |
|---|---|---|---|
| t=0 | _(none)_ | | `node.stop()` called on the leaving node |
| t + ~1 gossip interval | `member:updated` | `NodeInfo` with `status: 'LEAVING'` | `ClusterLifecycle.leave()` marked the local node LEAVING, bumped its version, and fired an immediate gossip round. The peer's `MembershipTable.updateNode()` accepted the higher version and emitted `member:updated`. |
| t + ~`deadTimeout` (default 6 s) | `member:left` | `nodeId: string` | After transport teardown, heartbeats from the departed node stop arriving. The peer's `FailureDetector` marks it DEAD after `deadTimeout` ms of silence, which triggers `MembershipTable.markDead()` and emits `member:left`. |

Key details:

- **No immediate removal.** The departed node's entry stays in the membership table with status `DEAD`. It is only removed when `pruneDeadNodes(maxAge)` runs (default 30 s). This is intentional: it allows late-arriving gossip messages that reference the departed node to be processed correctly.
- **`member:updated` fires first, not `member:left`.** During the LEAVING window (between the gossip landing and the failure detector timeout), the surviving peer sees the node in LEAVING status via `member:updated`. The `member:left` event fires later when the failure detector marks the node DEAD.
- **ResourceRouter reacts to LEAVING (v0.3.2 fix).** Since v0.3.2, `ResourceRouter` listens for `member:updated` and treats any ALIVE-to-non-ALIVE transition as a departure. This means resource reclaim (`AutoReclaimPolicy`) fires during the LEAVING window -- within one gossip interval -- rather than waiting 3-6 seconds for the failure detector to mark the node DEAD.

### Timing expectations

| Parameter | Default | Effect |
|---|---|---|
| `gossipInterval` | 1000 ms | How often gossip rounds fire. The immediate gossip in `leave()` bypasses this, so peers typically learn within milliseconds on in-memory transport and within one interval on network transports. |
| `maxShutdownWait` | 5000 ms | How long the leaving node waits after gossiping LEAVING before tearing down transport. This gives peers time to learn about the departure. |
| `failureTimeout` | 3000 ms | Failure detector marks a silent node as SUSPECT after this duration. Not relevant during graceful leave because the LEAVING gossip arrives first. |
| `deadTimeout` | 6000 ms | Failure detector marks a silent node as DEAD after this duration. This is when `member:left` fires on the surviving peer. |

### Handling `member:updated` with LEAVING status

```ts
import { createNode } from 'distributed-core/frontdoor';
import { NodeInfo } from 'distributed-core';

const node = await createNode({ autoStart: true });
const cluster = node.getCluster();

cluster.on('member:updated', (info: NodeInfo) => {
  if (info.status === 'LEAVING') {
    console.log(`Peer ${info.id} is leaving gracefully`);
    // React immediately: stop routing traffic to this peer,
    // drain in-flight requests, trigger resource reclaim, etc.
  }
});

cluster.on('member:left', (nodeId: string) => {
  console.log(`Peer ${nodeId} fully departed (marked DEAD)`);
  // Final cleanup: remove from UI, close persistent connections, etc.
});
```

### Note on the v0.3.2 fix

Before v0.3.2, `ResourceRouter` only listened for `member:left` (DEAD). This meant that on graceful leave, resources owned by the departing node were orphaned for the full failure-detector timeout (3-6 seconds) before `AutoReclaimPolicy` could reclaim them. The v0.3.2 fix added a `member:updated` listener in `ResourceRouter` that triggers `_handleNodeLeft` when any peer transitions from ALIVE to a non-ALIVE state (LEAVING, SUSPECT, or DEAD). This collapses the ownership-vacuum window from ~5-6 seconds to ~one gossip round. See `test/integration/auto-reclaim-graceful-stop.test.ts` for the pinning test.

---

## Application modules

### Writing a custom ApplicationModule (DC-6.1)

The canonical template for a non-pipeline `ApplicationModule` is `examples/chat/src/ChatApplicationModule.ts`. It demonstrates every lifecycle hook and integration pattern:

| Hook / Pattern | What the chat example does |
|---|---|
| `initialize(ctx)` | Stores `ApplicationModuleContext`, wires up `ChatTopologyManager` and `ChatRoomCoordinator` |
| `start()` | Starts topology manager, registers resource types, begins periodic health checks |
| `stop()` | Stops health checks, drains active rooms, stops topology manager |
| `getMetrics()` | Returns `ApplicationModuleMetrics` with room count, participant count, message rate |
| `getDashboardData()` | Returns `ApplicationModuleDashboardData` with per-room breakdowns |
| Resource registration | Calls `ctx.resourceRegistry.registerType()` with a `ResourceTypeDefinition` |
| EventBus consumption | Subscribes to domain topics via `ctx.configuration.pubsub.subscribe()` |
| Error handling | Wraps async operations with try/catch, emits error events, degrades gracefully |

To build your own module: copy `ChatApplicationModule.ts`, replace the chat-specific logic, and keep the lifecycle structure. The `ApplicationModuleContext` fields (`clusterManager`, `resourceRegistry`, `topologyManager`, `moduleRegistry`, `configuration`, `logger`) are your integration surface.

### Module wire-format versioning (DC-6.2)

There is no built-in wire-format versioning story for application modules. Messages published via `EventBus` or `PeerMessaging` carry the library-level wire version (see `docs/WIRE-VERSIONS.md`), but the application-level payload schema is opaque to the library.

**Recommendation for rolling deploys:** keep payload schemas backward-compatible across versions. If a breaking change is required, use a stop-the-world deploy. If you need per-module versioning, add a `version` field to your payload and handle it in your module's message handler:

```ts
interface MyPayload {
  version: 1 | 2;
  // ... fields
}

function handleMessage(msg: MyPayload) {
  if (msg.version === 1) { /* old path */ }
  else { /* new path */ }
}
```

### Cross-module event routing (DC-6.3)

Modules share an `EventBus` via `ApplicationModuleContext.configuration.pubsub`. Any module can publish to any topic, and any module can subscribe. There is no built-in topic namespace enforcement.

**Recommended convention:** prefix topic names with your module name to avoid collisions:

```
<module-name>.<event-name>
```

Examples: `chat.room.created`, `pipeline.run.completed`, `presence.user.joined`.

Modules that need to react to events from other modules subscribe to the foreign prefix explicitly. This keeps coupling visible and avoids accidental topic collisions.
