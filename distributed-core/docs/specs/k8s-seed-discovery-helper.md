# Design spec — `K8sSeedDiscovery` helper

**Status: DEFERRED — pull signal required.**
Do not export or add to the public API until ≥2 consumers explicitly pull.
The init-container bootstrap pattern (Pattern A) covers current needs without
adding library complexity.

**Pull signal:** when a consumer reports that the init-container bootstrap is
insufficient (e.g. they need live membership updates, not just startup seeds),
OR when ≥2 independent consumers have separately requested this class.

---

## Problem

The init-container bootstrap pattern (Pattern A) resolves seed nodes once at
Pod startup via DNS lookup. This is sufficient for most workloads. However,
consumers that need to:
- React to membership changes without restarting the Pod, or
- Use SRV records for port discovery alongside address discovery, or
- Avoid the init-container entirely for very lightweight deployments

…have no library-level helper today. They must implement their own EndpointSlice
watcher or DNS poller.

## Proposed API

```typescript
// Design spec — do NOT export until two consumers pull

import { K8sSeedDiscovery } from 'distributed-core';

const discovery = new K8sSeedDiscovery({
  serviceName: 'my-app-headless',
  namespace: process.env.POD_NAMESPACE ?? 'default',
  mode: 'dns',      // 'dns' | 'srv' | 'endpointslice'
  port: 7946,
  selfPodName: process.env.HOSTNAME,  // exclude self from seed list
});

// One-shot: resolve seeds at startup
const seeds = await discovery.resolve();
// => ['10.0.0.1:7946', '10.0.0.2:7946']

// Live: watch for changes (mode='endpointslice' only)
discovery.on('seeds:added', (newSeeds) => cluster.join(newSeeds));
discovery.on('seeds:removed', (removedSeeds) => cluster.leave(removedSeeds));
await discovery.watch();
```

## Modes

### `mode: 'dns'`

Uses `dns.resolve4(serviceName.namespace.svc.cluster.local)` to get all Pod IPs.
Equivalent to what the init-container bootstrap already does, but available
in-process. Good for startup; not suitable for live updates (DNS TTL is 5s in
most clusters).

```
A record query → [ '10.0.0.1', '10.0.0.2', '10.0.0.3' ]
→ filter out self → append port → return seed list
```

### `mode: 'srv'`

Uses `dns.resolveSrv('_gossip._udp.serviceName.namespace.svc.cluster.local')` to
discover both addresses AND ports from a named Service port. Useful when the
gossip port varies per deployment.

### `mode: 'endpointslice'`

Watches `discovery.k8s.io/v1` EndpointSlices via the K8s API (requires a
ServiceAccount with `get/list/watch` on `endpointslices` in the target
namespace). Produces live add/remove events — the only mode suitable for
zero-restart membership updates.

```
EndpointSlice watch → emit 'seeds:added' / 'seeds:removed' on changes
```

## Interface

```typescript
interface K8sSeedDiscoveryOptions {
  serviceName: string;
  namespace: string;
  mode: 'dns' | 'srv' | 'endpointslice';
  port?: number;
  selfPodName?: string;
  /** K8s client config. Defaults to in-cluster SA token. endpointslice mode only. */
  kubeConfig?: KubeConfig;
}

class K8sSeedDiscovery extends EventEmitter {
  constructor(options: K8sSeedDiscoveryOptions);

  /** One-shot resolution. Works in all modes. */
  resolve(): Promise<string[]>;

  /** Start watching for changes. Only meaningful in endpointslice mode. */
  watch(): Promise<void>;

  /** Stop the watcher. */
  stop(): void;

  // Events (endpointslice mode only)
  on(event: 'seeds:added',   listener: (seeds: string[]) => void): this;
  on(event: 'seeds:removed', listener: (seeds: string[]) => void): this;
  on(event: 'error',         listener: (err: Error)      => void): this;
}
```

## Why DEFERRED

The init-container bootstrap (Pattern A) already handles 99% of the use cases:
- Seeds are resolved before the main container starts → no race condition.
- No K8s API access is required inside the application container.
- The init-container exits and the application starts cleanly.

`K8sSeedDiscovery` is most valuable for the `endpointslice` mode, which enables
truly zero-restart membership updates. But this requires a ServiceAccount with
EndpointSlice watch permissions, which adds operational overhead. File the actual
implementation task when a consumer needs this.

## RBAC required for endpointslice mode

```yaml
rules:
  - apiGroups: ["discovery.k8s.io"]
    resources: ["endpointslices"]
    verbs: ["get", "list", "watch"]
```

## Implementation notes (for when this lands)

- Place in `src/cluster/k8s/K8sSeedDiscovery.ts` — not in `src/cluster/locks/`.
- Export from `src/cluster/k8s/index.ts`, not from the top-level `src/index.ts`,
  until it's battle-tested.
- Unit test dns mode with mock `dns.resolve4`. Integration test endpointslice
  mode against a kind cluster.

## See also

- `docs/patterns/init-container-bootstrap.md` — Pattern A (current recommendation)
- `docs/patterns/k8s-deployment.md` §14 — Pattern B EndpointSlice description
- `docs/patterns/seed-discovery-pattern-c-configmap.md` — Pattern C static list
