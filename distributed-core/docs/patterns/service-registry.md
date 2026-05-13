# Service Registry

Use `ServiceRegistry` for cluster-internal service discovery. Each node
registers its own endpoints (address + port + metadata) via `register()`; all
nodes can query the cluster-wide endpoint list via `find()` or `selectOne()`.
Backed by the `EntityRegistry` gossip layer — registrations propagate
automatically without a central broker.

## When to use

| Scenario | Guidance |
|---|---|
| Node advertises a gRPC/HTTP endpoint to peers | `register('grpc-api', '10.0.0.1', 9000)` at startup |
| Client picks one endpoint to call | `selectOne('grpc-api', 'round-robin')` |
| React when an endpoint goes down | `on('service:unhealthy')` → circuit-break or failover |
| List all known services in the cluster | `listServices()` |
| Filter endpoints to alive nodes only | Default `find()` behaviour with `aliveNodeIds` wired |

## Construction

```ts
import { ServiceRegistry } from 'distributed-core';

const svcReg = new ServiceRegistry(entityRegistry, {
  localNodeId: cluster.localNodeId,
  aliveNodeIds: () => cluster.membership.getAliveNodeIds(),  // optional — filters dead nodes from find()

  // Optional health check for local endpoints
  healthCheck: async (endpoint) => {
    const res = await fetch(`http://${endpoint.address}:${endpoint.port}/health`);
    return res.ok;
  },
  healthCheckIntervalMs: 30_000,  // default: 30s

  metrics: metricsRegistry,  // optional
});

await svcReg.start();
// → starts listening for entity:created / entity:deleted events on the EntityRegistry
```

Call `svcReg.stop()` on shutdown to detach listeners and stop the health-check
timer.

## Registering endpoints

```ts
// Register this node's gRPC endpoint
const endpoint = await svcReg.register('grpc-api', '10.0.0.1', 9000, {
  version: '2.1.0',
  region: 'us-east-1',
});
// endpoint: { endpointId, serviceName, nodeId, address, port, metadata, registeredAt }

// On shutdown
await svcReg.unregister(endpoint.endpointId);

// Or remove all endpoints for a service name at once
await svcReg.unregisterAll('grpc-api');
```

Registrations are propagated to all cluster nodes via the `EntityRegistry`
gossip layer. New nodes joining the cluster receive existing registrations on
sync.

## Discovering endpoints

### `find` — full list

```ts
// All alive endpoints for 'grpc-api' (dead-node endpoints filtered by default)
const endpoints = svcReg.find('grpc-api');
// → [{ endpointId, serviceName, nodeId, address, port, metadata, registeredAt }, ...]

// Include endpoints on dead/departing nodes (useful for fallback)
const allEndpoints = svcReg.find('grpc-api', { includeDead: true });
```

When `aliveNodeIds` is provided to the constructor, `find()` automatically
filters out endpoints owned by nodes not in the alive set. Without it, all
known endpoints are returned regardless of node status.

### `selectOne` — pick one endpoint

```ts
const endpoint = svcReg.selectOne('grpc-api', 'round-robin');
// Throws UnknownServiceError when no endpoints are registered
```

Selection strategies:

| Strategy | Behaviour |
|---|---|
| `'round-robin'` (default) | Cycles through alive endpoints; state is per-service-name |
| `'random'` | Uniform random from alive endpoints |
| `'first'` | Always the first endpoint in the list (deterministic, no state) |
| `'local-preferred'` | Prefers endpoints on the local node; falls back to round-robin if none |

```ts
import { UnknownServiceError } from 'distributed-core';

try {
  const ep = svcReg.selectOne('grpc-api');
  await callGrpc(ep.address, ep.port, payload);
} catch (err) {
  if (err instanceof UnknownServiceError) {
    // No endpoints registered yet — retry or queue the call
  }
  throw err;
}
```

## Health checks

When `healthCheck` is configured, the registry runs it against every local
endpoint on `healthCheckIntervalMs`. Unhealthy endpoints are excluded from
`find()` and `selectOne()` until they recover:

```ts
svcReg.on('service:unhealthy', (endpointId, serviceName) => {
  logger.warn('endpoint unhealthy', { endpointId, serviceName });
  alerting.fire('endpoint-down', { serviceName });
});

svcReg.on('service:healthy', (endpointId, serviceName) => {
  logger.info('endpoint recovered', { endpointId, serviceName });
});

svcReg.on('service:healthcheck-error', (endpointId, serviceName, error) => {
  logger.error('health check threw', { endpointId, serviceName, error });
  // Endpoint is also marked unhealthy on error
});
```

Health checks only run against the local node's endpoints — each node is
responsible for its own liveness. Remote endpoints become unreachable through
the `aliveNodeIds` filter, not health check propagation.

## Events reference

| Event | Arguments | Meaning |
|---|---|---|
| `service:registered` | `endpoint: ServiceEndpoint` | New endpoint registered (local or remote) |
| `service:unregistered` | `endpointId, serviceName` | Endpoint removed |
| `service:unhealthy` | `endpointId, serviceName` | First health-check failure |
| `service:healthy` | `endpointId, serviceName` | Recovery after previous failure |
| `service:healthcheck-error` | `endpointId, serviceName, error` | Health check threw |

## Inspection

```ts
// All service names registered in the cluster
const names = svcReg.listServices();           // ['grpc-api', 'ws-gateway']

// Only endpoints owned by this node
const mine = svcReg.getLocalEndpoints();

// Summary counts
const stats = svcReg.getStats();
// → { services: 2, endpoints: 6, localEndpoints: 2 }
```

## Metrics

When `metrics` is supplied:

| Metric | Labels | Meaning |
|---|---|---|
| `service.endpoint.register.count` | `{service}` | Successful `register()` calls |
| `service.endpoint.unregister.count` | `{service}` | Successful `unregister()` calls |
| `service.endpoint.select.count` | `{service, strategy}` | `selectOne()` calls that returned |
| `service.endpoint.unknown.count` | `{service}` | `selectOne()` calls that threw `UnknownServiceError` |

## Operational notes

- **Health checks are local-only.** The check runs for endpoints owned by this
  node only. Remote endpoints are filtered via `aliveNodeIds`, which reflects
  gossip membership — not an active probe.
- **Health check timer is `.unref()`d.** It does not keep the process alive.
- **`aliveNodeIds` is called on every `find()`.** Keep it O(1) — return a
  pre-maintained `Set<string>` rather than computing it on the fly.
- **`selectOne` round-robin state is per service-name.** The index wraps on
  overflow and resets implicitly when the endpoint list shrinks — no manual
  reset needed.
- **Registration persists through node restarts only if the EntityRegistry does.**
  With `InMemoryEntityRegistry` (default in tests), registrations disappear on
  process restart. For durable discovery across restarts, use a
  Raft-backed or KVStore-backed `EntityRegistry`.
