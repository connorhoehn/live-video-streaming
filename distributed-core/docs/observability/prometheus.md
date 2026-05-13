# Prometheus metrics — canonical rendering path

distributed-core exposes three exports related to Prometheus output. **Use `formatPrometheus(registry.getSnapshot())` as the canonical formatter.** This page records why and what the others are for.

## TL;DR

```typescript
import { MetricsRegistry, formatPrometheus, PrometheusHttpExporter } from 'distributed-core';

const metrics = new MetricsRegistry('myapp');
metrics.counter('requests_total').inc();

// Option A — pull-mode HTTP server (most common; what `/metrics` scrapers use)
const exporter = new PrometheusHttpExporter(metrics, { port: 9100 });
await exporter.start();

// Option B — render to a string (custom HTTP server, log shipper, etc.)
const text = formatPrometheus(metrics.getSnapshot());
```

## The three exports

| Symbol | Purpose | Use it when |
|---|---|---|
| **`formatPrometheus(snapshot)`** | Pure function: snapshot → Prometheus text. **Canonical formatter.** | You want the rendered text, e.g. for a custom HTTP handler, log shipper, or test assertion. |
| `PrometheusHttpExporter(registry, opts)` | Standalone HTTP server exposing `/metrics`. Wraps `formatPrometheus` internally. | You want a turn-key pull-mode endpoint and don't already have an HTTP server. |
| `MetricsExporter` (legacy) | Earlier class-based formatter; kept for backwards compat. | **Do not use in new code.** Prefer `formatPrometheus`. |

## Why `formatPrometheus` is canonical

- **Pure function**: takes a `RegistrySnapshot`, returns a string. Easy to test, easy to compose.
- **No lifecycle**: nothing to start/stop, no shared state.
- **Drop-in for any HTTP layer**: Express, Fastify, raw Node `http`, Hono, etc.

```typescript
// Express example
app.get('/metrics', (req, res) => {
  res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(formatPrometheus(metrics.getSnapshot()));
});
```

## When to use `PrometheusHttpExporter`

- You don't have an HTTP server yet and want a pre-baked one.
- You want consistent port/path conventions across services.
- You want it to follow `LifecycleAware` so `cluster.start()` / `cluster.stop()` can drive it.

```typescript
const exporter = new PrometheusHttpExporter(metrics, {
  port: 9100,
  path: '/metrics',
  hostname: '0.0.0.0',  // bind all interfaces
});
await exporter.start();
// …
await exporter.stop();
```

## Avoid `MetricsExporter`

`MetricsExporter` is older. It exposed a config-shaped constructor and a `private formatPrometheusMetrics()` method that was actually accessible at runtime — the `.d.ts` and `.js` had drifted. Consumers reaching for it ended up writing `cast through any` workarounds.

If you find code calling `MetricsExporter`, replace it with `formatPrometheus(registry.getSnapshot())`. The behavior is identical, the type surface is honest.

`MetricsExporter` will be `@deprecated` in v0.11.0 and removed in v0.12.0.

## What gets emitted

`MetricsRegistry` collects three metric kinds:

- `Counter` — monotonically increasing. Rendered as `# TYPE name counter` + value.
- `Gauge` — set/inc/dec. Rendered as `# TYPE name gauge` + value.
- `Histogram` — bucketed observations. Rendered as `_bucket{le="…"}`, `_sum`, `_count` per series, with optional labels.

Label sets are namespaced via the registry's prefix (passed to the constructor). So `new MetricsRegistry('myapp').counter('requests_total')` renders as `myapp_requests_total`.

## Default buckets for histograms

If you don't pass `buckets` to `histogram(name, …)`, the registry uses:

```
0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, +Inf
```

Override per-histogram via `metrics.histogram('latency_ms', { buckets: [...] })`.

## Related

- `src/monitoring/metrics/MetricsRegistry.ts` — the registry implementation.
- `src/monitoring/metrics/PrometheusExporter.ts` — `formatPrometheus` + `PrometheusHttpExporter`.
- `docs/observability/raft-rpc-signing.md` — Raft RPC signature metrics + alert thresholds.
