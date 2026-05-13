# Pattern: Metrics

**Primitives:** `MetricsRegistry`, `Counter`, `Gauge`, `Histogram`, `formatPrometheus`

**When to use:** You need per-node observability (queue depth, error rate,
latency) that Prometheus can scrape, and your app passes `metrics` to
distributed-core primitives (Cluster, ResourceRouter, FailureDetector, etc.)
so their internal counters land in the same registry as your own.

---

## Creating a registry

```typescript
import { MetricsRegistry } from 'distributed-core';

const metrics = new MetricsRegistry(
  nodeId,            // stamped as node_id label on every metric
  {
    namespace: 'dc', // prefix: dc_queue_depth, dc_error_total, …
                     // Convention: always use 'dc' for distributed-core library
                     // metrics; your app layer can use its own prefix.
  }
);
```

Pass the same `metrics` instance to `Cluster.create()`, `ResourceRouter`,
`FailureDetector`, `AutoReclaimPolicy`, etc. — they all accept an optional
`metrics?: MetricsRegistry` and emit to it when provided.

---

## Defining metrics

### Counter — monotonically increasing event totals

```typescript
const requestsTotal = metrics.counter(
  'requests_total',                    // → dc_requests_total
  { service: 'api', method: 'POST' }, // static labels
  'Total HTTP requests received'
);

requestsTotal.increment();      // +1
requestsTotal.increment(3);     // +3
```

### Gauge — point-in-time values that go up and down

```typescript
const queueDepth = metrics.gauge(
  'queue_depth',
  { queue: 'jobs' },
  'Current number of pending jobs'
);

queueDepth.set(pendingJobs.length);  // call each time depth changes
```

### Histogram — latency and size distributions

```typescript
const processingMs = metrics.histogram(
  'processing_duration_ms',
  [10, 50, 100, 250, 500, 1000, 5000],  // bucket boundaries in ms
  { handler: 'video-encode' },
  'Job processing time in milliseconds'
);

const start = Date.now();
await processJob(job);
processingMs.observe(Date.now() - start);
```

---

## Multi-AZ label stamping

Stamp all metrics with the local zone so dashboards can filter by AZ:

```typescript
// Call AFTER cluster bootstrap resolves the local zone.
// Only affects metrics created AFTER this call — define long-lived
// metrics before zone is known if you need zone on every metric.
metrics.setZone('us-east-1a');

// Equivalent:
metrics.setDefaultLabels({ zone: 'us-east-1a', env: 'prod' });
```

**Timing matters:** metrics created before `setZone()` are NOT retroactively
re-labeled. Either define metrics after zone resolves, or pass zone explicitly
as a static label in each `.counter()` / `.gauge()` / `.histogram()` call.

---

## Exposing /metrics for Prometheus

```typescript
import { formatPrometheus } from 'distributed-core';
import http from 'http';

const server = http.createServer((req, res) => {
  if (req.url === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(formatPrometheus(metrics));
    return;
  }
  res.writeHead(404).end();
});
server.listen(9090);
```

`formatPrometheus` returns a string in Prometheus text exposition format.
It is synchronous and safe to call from any request handler.

---

## Wiring into distributed-core primitives

```typescript
const cluster = await Cluster.create({
  nodeId,
  // ...
  metrics,  // library emits dc_cluster_*, dc_queue_*, dc_lock_* into this registry
});

// ResourceRouter also emits dc_resource_* when metrics is provided
const router = new ResourceRouter(nodeId, registry, cluster, { metrics });

// FailureDetector emits dc_failure_detector_* heartbeat counters
const detector = new FailureDetector(transport, membershipTable, config, zoneTopology, metrics);
```

All primitives treat `metrics` as optional — omitting it is safe (no-op).

---

## Metric naming convention

| Prefix | Owner |
|---|---|
| `dc_cluster_*` | ClusterManager / Cluster facade |
| `dc_queue_*` | BatchedQueue, SubscribableQueue, Subscriber |
| `dc_resource_*` | ResourceRouter |
| `dc_lock_*` | DistributedLock |
| `dc_failure_detector_*` | FailureDetector |
| `dc_reclaim_*` | AutoReclaimPolicy |
| Your app prefix | Your application layer (use a separate `MetricsRegistry` or a different namespace) |

Keep library metrics and application metrics in the same registry instance
so a single `/metrics` scrape captures everything.

---

## See also

- `src/monitoring/metrics/MetricsRegistry.ts` — full API reference
- `src/observability/formatPrometheus.ts` — Prometheus serialiser
- `docs/prometheus.md` — per-primitive metric inventory
- `docs/patterns/cluster-setup.md` — passing `metrics` to Cluster.create()
- `docs/patterns/failure-detection.md` — FailureDetector metrics wiring
