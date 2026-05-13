# Entity Registry Bootstrapper

`EntityRegistryBootstrapper` solves the new-node cold-start problem: when a
node joins a cluster it has an empty `EntityRegistry`. Rather than waiting for
gossip to backfill all entities (which can take many rounds), the bootstrapper
broadcasts a snapshot request over PubSub and merges the responses immediately.

Every running node that receives the request replies with its full entity
snapshot. The bootstrapper deduplicates by `version` (highest version wins per
entity) and applies the merged set to the local registry in one pass.

## When to use

| Scenario | Guidance |
|---|---|
| New node joins; needs existing entity state fast | `bootstrapper.bootstrap()` during startup, after `start()` |
| Rolling restart; node must rejoin with current entity state | Call `bootstrap()` before accepting traffic |
| Test: seed a fresh registry from a "golden" node | Wire both nodes to the same PubSub stub; call `bootstrap()` |
| Skip bootstrap (single-node, dev mode) | Omit the bootstrapper; gossip backfill eventually delivers entities |

## Construction

```ts
import { EntityRegistryBootstrapper } from 'distributed-core';

const bootstrapper = new EntityRegistryBootstrapper(
  entityRegistry,   // EntityRegistry — the local registry to populate
  pubsubManager,    // PubSubManager — cluster-wide pub/sub
  cluster.localNodeId,
  {
    topic: 'cluster.entity-bootstrap',  // default
    responseTimeoutMs: 3000,            // default: 3000ms
    minResponders: 1,                   // default: 1
  },
);
```

## Lifecycle

```ts
// Start listening for snapshot requests from other bootstrapping nodes
await bootstrapper.start();

// Run bootstrap — blocks until responseTimeoutMs elapses, then merges
const result = await bootstrapper.bootstrap();
// result: { respondersCount: 3, entitiesMerged: 47, metMinResponders: true }

// On shutdown
await bootstrapper.stop();
```

`start()` and `stop()` are idempotent. Call `bootstrap()` only after `start()`.
Call `start()` before the node begins accepting any traffic so it can also serve
snapshot requests from other nodes that bootstrap after it.

## Bootstrap result

```ts
interface BootstrapResult {
  respondersCount: number;    // how many peers replied within responseTimeoutMs
  entitiesMerged: number;     // entities actually applied to the local registry
  metMinResponders: boolean;  // respondersCount >= minResponders
}
```

`bootstrap()` always resolves — even if zero peers reply. Check
`metMinResponders` to decide whether to proceed or wait and retry:

```ts
const result = await bootstrapper.bootstrap();
if (!result.metMinResponders) {
  logger.warn('bootstrap: fewer peers replied than expected', result);
  // Decide: proceed anyway (degraded start) or retry after a delay
}
logger.info('bootstrap complete', result);
```

## How it works

1. `bootstrap()` registers a pending-request slot keyed by a UUID, then
   publishes a `snapshot-request` message on the bootstrap topic.
2. Each peer that has `start()`ed and receives the request immediately
   publishes its full entity snapshot as a `snapshot-response`.
3. After `responseTimeoutMs` the pending slot is resolved with all collected
   responses.
4. The bootstrapper deduplicates: for each `entityId`, the record with the
   highest `version` wins.
5. Each winning record is applied via `registry.applyRemoteUpdate()` — the
   registry's own merge logic handles any conflict with entities it already
   knows about.

Nodes ignore their own messages (filtered by `publisherNodeId`), so
self-responses are never processed.

## Typical startup sequence

```ts
// 1. Wire dependencies
const entityRegistry = new InMemoryEntityRegistry(localNodeId);
const bootstrapper = new EntityRegistryBootstrapper(
  entityRegistry, pubsub, localNodeId,
);

// 2. Start bootstrapper before anything else so it can serve peers
await bootstrapper.start();

// 3. Bootstrap from peers
const result = await bootstrapper.bootstrap();
if (!result.metMinResponders && expectedPeers > 0) {
  logger.warn('degraded start — entity state may be incomplete');
}

// 4. Now start the rest of the cluster
await cluster.start();
await rebalanceManager.start();
// Accept traffic
```

Starting the bootstrapper before the rest of the cluster ensures that if two
nodes bootstrap simultaneously they can serve each other's requests.

## Operational notes

- **`responseTimeoutMs` is the total wait window.** All responses that arrive
  before the timer fires are merged; late responses are dropped. Set it high
  enough that slow peers can reply under normal load (default 3 s is
  conservative for LAN clusters).
- **`minResponders` does not block.** The bootstrapper resolves after the
  timeout regardless. `minResponders` only gates the `metMinResponders` flag —
  callers decide what to do when it is `false`.
- **Duplicate bootstrap calls are safe.** Each call issues a new `requestId`
  and merges independently. Running two calls concurrently is wasteful but not
  harmful.
- **`stop()` resolves all in-flight `bootstrap()` calls immediately** with
  whatever responses have arrived so far. If the node is shutting down while
  a bootstrap is in flight, the result reflects partial data.
- **PubSub must be cluster-wide.** The topic must reach all peers — use a
  PubSub backend (Redis, Kafka, cluster PubSub) that fans out to all nodes.
  An in-process PubSub only reaches local subscribers; no remote responses.
- **Entity versions govern merge.** The bootstrapper trusts `record.version`
  from peers; it does not re-validate entities. Ensure peers run the same
  schema version before bootstrapping across a rolling upgrade.
