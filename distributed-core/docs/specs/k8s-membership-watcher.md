# Design spec — `K8sMembershipWatcher`

**Status: DEFERRED — pull signal required.**
Do not implement until a consumer reports that the init-container bootstrap
(Pattern A) is insufficient for their membership-update needs.

**Relationship to K8sSeedDiscovery:** This spec extends the `endpointslice`
mode of `K8sSeedDiscovery` (`docs/specs/k8s-seed-discovery-helper.md`) into
a first-class membership-change bus. If K8sSeedDiscovery ships first, this
spec may simply promote its `watch()` mode into a standalone export.

**Pull signal:** when ≥1 consumer needs live membership updates (Pod add/remove
events) without restarting their container. Zero-downtime rolling updates with
full ring reconciliation is the primary motivator.

---

## Problem

The init-container bootstrap resolves seed nodes once at Pod startup. After
startup, if a peer Pod is rescheduled or a new replica is added, the running
cluster must be told about it. Today, the distributed-core gossip ring handles
this via its own membership reconciliation protocol once initial seeds are known.

However, an EndpointSlice watcher would provide authoritative, K8s-native
membership events that:
- Survive transient DNS TTL lag (gossip can miss a departure for TTL seconds)
- Give the application layer first-class add/remove events to act on
  (e.g. re-balance partitions, re-route traffic, update Raft configuration)

## Proposed API

```typescript
// Design spec — do NOT export from top-level index until two consumers pull

import { K8sMembershipWatcher } from 'distributed-core';

const watcher = new K8sMembershipWatcher({
  serviceName: 'my-app-headless',
  namespace: process.env.POD_NAMESPACE ?? 'default',
  port: 7946,
  selfPodName: process.env.HOSTNAME,
  kubeConfig,           // optional, defaults to in-cluster SA token
});

// Snapshot: current live members at any point
const members = watcher.getMembers();
// => [{ podName: 'my-app-0', address: '10.0.0.1:7946', ready: true }, ...]

// Events
watcher.on('member:added',   (member) => cluster.join([member.address]));
watcher.on('member:removed', (member) => cluster.leave(member.podName));
watcher.on('member:ready',   (member) => console.log(`${member.podName} ready`));

await watcher.start();
// ...
await watcher.stop();
```

## Interface

```typescript
interface MemberInfo {
  podName: string;           // e.g. "my-app-0"
  address: string;           // "10.0.0.1:7946"
  ready: boolean;            // true when EndpointSlice marks address as ready
  zone?: string;             // topology.kubernetes.io/zone (if present)
  nodeName?: string;         // node the Pod is scheduled on
}

interface K8sMembershipWatcherOptions {
  serviceName: string;
  namespace: string;
  port: number;
  selfPodName?: string;      // exclude self from getMembers() results
  kubeConfig?: KubeConfig;   // defaults to in-cluster SA token
  /** Reconnect on watch error. Default: true */
  reconnect?: boolean;
  /** Max reconnect backoff in ms. Default: 30_000 */
  maxReconnectMs?: number;
}

class K8sMembershipWatcher extends EventEmitter {
  constructor(options: K8sMembershipWatcherOptions);

  /** Start the EndpointSlice watch. Resolves when initial list is loaded. */
  start(): Promise<void>;

  /** Stop watching and release the K8s watch stream. */
  stop(): Promise<void>;

  /** Snapshot of currently known live members (excluding self). */
  getMembers(): MemberInfo[];

  /** Snapshot of ready members only. */
  getReadyMembers(): MemberInfo[];

  on(event: 'member:added',   listener: (m: MemberInfo) => void): this;
  on(event: 'member:removed', listener: (m: MemberInfo) => void): this;
  on(event: 'member:ready',   listener: (m: MemberInfo) => void): this;
  on(event: 'member:notReady',listener: (m: MemberInfo) => void): this;
  on(event: 'resync',         listener: (members: MemberInfo[]) => void): this;
  on(event: 'error',          listener: (err: Error) => void): this;
}
```

## Implementation sketch

1. Use `@kubernetes/client-node` `DiscoveryV1Api.listNamespacedEndpointSlice`
   with a `watch=true` query to stream `ADDED`/`MODIFIED`/`DELETED` events.
2. On `ADDED`: emit `member:added` for each new ready endpoint.
3. On `MODIFIED`: diff old vs new endpoint list; emit `member:ready` /
   `member:notReady` for readiness changes; `member:added` / `member:removed`
   for address changes.
4. On `DELETED`: emit `member:removed` for all endpoints in the slice.
5. On watch error or timeout (K8s closes watches after ~5 min): reconnect with
   exponential backoff, emit `resync` with full current member list.

## RBAC required

```yaml
rules:
  - apiGroups: ["discovery.k8s.io"]
    resources: ["endpointslices"]
    verbs: ["get", "list", "watch"]
```

Wire into the app's ServiceAccount (same SA used by the operator, or a
dedicated per-app SA).

## Why DEFERRED

The gossip ring already handles membership reconciliation internally via its
own heartbeat/failure-detection protocol. The EndpointSlice watcher would be
additive, providing an out-of-band K8s-authoritative view — useful but not
blocking any current consumer's requirements.

Implementation should wait until a consumer demonstrates a concrete need (e.g.
Raft config changes on membership events, partition rebalancing triggers).

## File placement (for when this lands)

- `src/cluster/k8s/K8sMembershipWatcher.ts`
- `src/cluster/k8s/index.ts` — export from k8s sub-path, not root index
- `test/unit/cluster/k8s/K8sMembershipWatcher.test.ts`
- `test/integration/cluster/k8s/K8sMembershipWatcher.kind.test.ts`

## See also

- `docs/specs/k8s-seed-discovery-helper.md` — related spec (endpointslice mode)
- `docs/patterns/k8s-deployment.md` §14 — Pattern B description
- `src/controlplane/operator/leaderElection.ts` — existing K8s API usage pattern
