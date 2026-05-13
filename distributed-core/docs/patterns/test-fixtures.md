# Test Fixtures

`FixtureCluster` and `FixtureEventBus` are test-only helpers that give you a
real cluster or event bus without spinning up real network transports. Both
wrap their production counterparts with sensible test defaults, Jest-friendly
lifecycle (`start()` / `stop()`), and helpers like `waitForConvergence` and
`waitForMessage`.

## FixtureCluster

`FixtureCluster` wraps `createCluster()` with defaults tuned for tests:
in-memory transport, size 3, logging off, fast gossip/failure-detector
intervals.

### Construction and lifecycle

```ts
import { FixtureCluster } from 'distributed-core';

const cluster = new FixtureCluster({ size: 3 });

beforeEach(async () => {
  await cluster.start();
  await cluster.waitForConvergence();
});

afterEach(async () => {
  await cluster.stop();
});
```

`start()` / `stop()` are idempotent.

### Options

```ts
const cluster = new FixtureCluster({
  size: 5,
  // awaitConvergence: true,  // makes start() block until all nodes see each other
  convergenceTimeoutMs: 5000, // default: 5000ms
  // Any ClusterOptions field may be overridden
  nodeDefaults: {
    gossipInterval: 25,
  },
});
```

### Accessing nodes

```ts
// By index (0..size-1)
const node0 = cluster.getNode(0);

// By node ID
const node = cluster.getNodeById('node-abc');

// All nodes
const nodes = cluster.getNodes();

// Underlying ClusterHandle for full access
const handle = cluster.getClusterHandle();

console.log('cluster size:', cluster.size);
```

### Waiting for convergence

```ts
// Wait until every node sees every other node
const converged: boolean = await cluster.waitForConvergence(3000);
if (!converged) throw new Error('cluster did not converge');

// Synchronous probe (no waiting)
const ready: boolean = cluster.allReady();
```

`waitForConvergence` is event-driven — it resolves as soon as the predicate is
satisfied, falling back to a deadline timer. Prefer it over `sleep()` in tests.

### Simulating node departure

```ts
// Graceful shutdown of one node (mirrors real `node.stop()`)
await cluster.kill(1);

// Then wait for the remaining nodes to see the departure
await cluster.waitForConvergence(2000);
```

`kill(index)` calls `node.stop()` — it goes through the graceful shutdown path
so failure-detector events fire normally. Use it to test "node left" scenarios.

---

## FixtureEventBus

`FixtureEventBus<EventMap>` wraps a real `EventBus` over an in-memory PubSub
stub. No cluster, no WAL, no network. Every published event is captured in an
internal log so tests can inspect what was sent.

### Construction and lifecycle

```ts
import { FixtureEventBus } from 'distributed-core';

type MyEvents = {
  'user:created': { id: string; name: string };
  'user:deleted': { id: string };
};

const bus = new FixtureEventBus<MyEvents>();

beforeEach(() => bus.start());
afterEach(() => bus.stop());
```

### Publishing and subscribing

```ts
// Typed publish — payload type-checked against EventMap
await bus.publish('user:created', { id: 'u-1', name: 'Alice' });

// Typed subscribe — forwarded to the underlying EventBus
const subId = bus.subscribe('user:created', async (event) => {
  // event.payload is { id: string; name: string }
  console.log('created', event.payload.id);
});
```

### Inspecting received events

```ts
// All events captured since start(), in arrival order
const events = bus.allReceived();
// or scoped to a specific topic:
const eventsOnTopic = bus.allReceived('events:fixture');

// Assert a specific event was published
expect(events.some(e => e.type === 'user:created')).toBe(true);
```

### Waiting for an event

```ts
// Resolves when a matching event arrives; rejects after timeoutMs
const event = await bus.waitForMessage(
  'events:fixture',
  (e) => e.type === 'user:created' && e.payload.id === 'u-1',
  2000,   // default: 1000ms
);
```

`waitForMessage` checks already-captured events first, so it resolves
immediately if the message arrived before the call — no race condition between
`publish` and `waitForMessage`.

### Accessing the underlying EventBus

```ts
// Direct access for advanced use (replay, compact, etc.)
const realBus = bus.bus;
```

### Construction options

```ts
const bus = new FixtureEventBus<MyEvents>({
  topic: 'my-test-topic',      // default: 'events:fixture'
  localNodeId: 'test-node',    // default: 'fixture-node'
  config: { /* EventBusConfig overrides */ },
});
```

---

## Typical test pattern

```ts
describe('room service', () => {
  const cluster = new FixtureCluster({ size: 3 });
  const eventBus = new FixtureEventBus<RoomEvents>();

  beforeEach(async () => {
    await cluster.start();
    await cluster.waitForConvergence();
    await eventBus.start();
  });

  afterEach(async () => {
    await eventBus.stop();
    await cluster.stop();
  });

  it('emits room:created when a room is claimed', async () => {
    const node = cluster.getNode(0);
    await node.router.claim('room-1');

    await eventBus.publish('room:created', { roomId: 'room-1' });

    const evt = await eventBus.waitForMessage(
      'events:fixture',
      (e) => e.type === 'room:created',
    );
    expect(evt.payload).toMatchObject({ roomId: 'room-1' });
  });
});
```

---

## InMemoryAdapter — network simulation for unit tests

`InMemoryAdapter` implements `Transport` over shared in-process memory with
no network I/O. It is the transport `FixtureCluster` uses internally. You
can also instantiate it directly when you need fine-grained network fault
injection.

All instances share a static registry so messages route between adapters in
the same process. Delivery is asynchronous (`process.nextTick`) — one tick
after `send()` returns.

```ts
import { InMemoryAdapter } from 'distributed-core';

const a1 = new InMemoryAdapter({ id: 'node-1' });
const a2 = new InMemoryAdapter({ id: 'node-2' });

await a1.start();   // registers 'node-1' in the class-level registry
await a2.start();   // registers 'node-2'

a2.onMessage((msg) => console.log('node-2 received', msg.type));

// Wire into ClusterManager as you would any other Transport
const cluster = new ClusterManager({ transport: a1, ... });
```

### Partition simulation

Static methods control the shared partition table. Changes take effect
immediately on the next `send()` call.

```ts
// Bidirectionally drop messages between node-1 and node-2
InMemoryAdapter.addPartition('node-1', 'node-2');

// Heal the partition
InMemoryAdapter.removePartition('node-1', 'node-2');

// Remove all active partitions
InMemoryAdapter.clearPartitions();
```

### Latency simulation

Delays are one-way and per-pair. The message is still delivered; it just
arrives after `ms` milliseconds instead of the next tick.

```ts
// Add 100ms one-way latency from node-1 to node-2
InMemoryAdapter.addDelay('node-1', 'node-2', 100);

// Clear all delay rules
InMemoryAdapter.clearDelays();
```

### Teardown

```ts
// Clear registry + all partitions + all delays in one call
InMemoryAdapter.clearRegistry();
```

Call this in `afterEach` when constructing adapters manually, or rely on
`FixtureCluster.stop()` which handles teardown automatically.

### Typical usage in a split-brain test

```ts
describe('split brain', () => {
  afterEach(() => InMemoryAdapter.clearRegistry());

  it('rejections while partitioned heal on reconnect', async () => {
    const cluster = new FixtureCluster({ size: 3 });
    await cluster.start();
    await cluster.waitForConvergence();

    const [n0, n1] = [cluster.getNode(0), cluster.getNode(1)];

    // Isolate node-0 from node-1
    InMemoryAdapter.addPartition(n0.id, n1.id);

    // ... assert divergent behaviour ...

    InMemoryAdapter.removePartition(n0.id, n1.id);
    await cluster.waitForConvergence(3000);

    // ... assert healed state ...

    await cluster.stop();
  });
});
```

---

## Operational notes

- **Test-only.** Both fixtures are in `src/testing/` and intended only for
  test suites. Do not use in production code.
- **`FixtureCluster` uses in-memory transport.** Nodes communicate via shared
  in-process memory — no ports, no network. Gossip and failure detector
  intervals are set to 50ms / 100ms to make tests fast.
- **`FixtureEventBus.waitForMessage` has a default 1s timeout.** Increase it
  if your test involves async side-effects that take longer.
- **`FixtureEventBus.allReceived()` is a snapshot copy.** The returned array
  does not update after the call. Call it again to get new arrivals.
- **`FixtureCluster.kill()` is graceful.** It calls `node.stop()`, not a
  hard kill. To simulate a crash (no graceful shutdown), stop the underlying
  `NodeHandle` transport directly.
- **`InMemoryAdapter` static state is process-wide.** If multiple test suites
  run in the same process without calling `clearRegistry()`, adapters from
  earlier suites can receive stray messages. Always clear in `afterEach`.
