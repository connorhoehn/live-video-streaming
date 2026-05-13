# Application Registry

Use `ApplicationRegistry` as the lifecycle host for `ApplicationModule`
implementations. It wires each module with cluster infrastructure
(`ClusterManager`, `ResourceRegistry`, `ResourceTopologyManager`), enforces
dependency ordering at registration time, and stops modules in reverse
dependency order on shutdown.

`PipelineModule` is the primary built-in `ApplicationModule`. This doc covers
both the registry API and `PipelineModule` wiring, since they are always used
together.

## When to use

| Scenario | Guidance |
|---|---|
| Bootstrap a pipeline service on a cluster node | Construct registry → `start()` → `register(pipelineModule)` |
| Override a module's config knob at registration time | `registry.register(module, { configuration: { ... } })` |
| Multiple modules with dependencies | Register dependencies first; registry validates order at `register()` time |
| Health check all modules | `registry.getHealthStatus()` → `{ overall, modules }` |
| Inspect module lifecycle state | `registry.getModuleState(moduleId)` → `ModuleState` |

## Construction

```ts
import { ApplicationRegistry } from 'distributed-core';

const registry = new ApplicationRegistry(
  clusterManager,
  resourceRegistry,
  topologyManager,
  // Optional global config merged into every module's ApplicationModuleContext
  { environment: 'production' },
);

await registry.start();
// → registry is now ready to accept modules
```

`start()` is idempotent. Call `stop()` on shutdown — it stops modules in
reverse dependency order and is also idempotent.

## Registering a module

```ts
await registry.register(module);

// With per-registration config overrides (deep-merged on top of module defaults)
await registry.register(module, {
  configuration: { myFeatureFlag: true },
});
```

`register()` is the preferred API — it accepts a partial `ApplicationModuleConfig`
that is deep-merged over the module's own `getConfiguration()` result, so callers
can override individual keys without constructing a full config object. After
merging, `initialize()` + `start()` are called automatically.

`registerModule()` is the older API (no override support); prefer `register()`.

### Dependency ordering

Pass `dependencies: ['module-a']` in the module's config. `register()` validates
that each dependency is already registered and running before it will accept the
new module. Stop order is the reverse of registration order.

```ts
await registry.register(moduleA);
await registry.register(moduleB, {
  dependencies: ['module-a'],
  // moduleB.initialize() won't be called until moduleA is RUNNING
});
```

## PipelineModule

`PipelineModule` manages `pipeline-run` resources — each call to
`createResource()` starts a new pipeline run on this node.

### Construction

```ts
import { PipelineModule } from 'distributed-core';

const pipeline = new PipelineModule({
  moduleId: 'pipeline',
  moduleName: 'Pipeline Executor',
  version: '1.0.0',
  resourceTypes: ['pipeline-run'],

  llmClient: myLLMClient,          // required — LLMClient interface; use FixtureLLMClient in tests
  maxActiveRuns: 1000,             // cap on in-flight runs (default 1000)
  maxCompletedRuns: 1000,          // cap on completed-run snapshots kept in memory
  checkpointEveryN: 10,            // WAL checkpoint cadence (default 10 steps)
  walFilePath: '/data/pipeline.wal', // optional — enables durable event history
  onStopGraceMs: 5000,             // grace window for in-flight runs on stop (default 5s)
  metrics: metricsRegistry,        // optional — pipeline.run.{started,completed,failed,cancelled}
});
```

### Registering PipelineModule requires `pubsub` in the context

`PipelineModule.onInitialize()` reads `context.configuration.pubsub` to create
its internal `EventBus`. Pass the node's `PubSubManager` via the registry's
global config or as a per-registration override:

```ts
const registry = new ApplicationRegistry(
  clusterManager,
  resourceRegistry,
  topologyManager,
  { pubsub: cluster.pubsub },  // ← PubSubManager injected here
);

await registry.start();
await registry.register(pipeline);
// → PipelineModule reads context.configuration.pubsub during initialize()
```

Alternatively, pass it as a registration override:

```ts
await registry.register(pipeline, {
  configuration: { pubsub: cluster.pubsub },
});
```

### Starting a pipeline run

```ts
const resource = await pipeline.createResource({
  applicationData: {
    definition: myPipelineDefinition,   // PipelineDefinition
    triggerPayload: { userId: 'u-1' },  // forwarded to the first step
  },
});
// resource.applicationData.runId is the run ID
const { runId } = resource.applicationData as { runId: string };
```

`createResource()` returns immediately — the run executes in the background.

### Awaiting the terminal result

```ts
// Resolves with PipelineRunResult when completed/cancelled;
// rejects with Error when failed.
const result = await pipeline.awaitRun(runId);

// Already-terminal runs resolve synchronously on the next microtask.
// Unknown runId throws EntityNotFoundError.
```

### Subscribing to pipeline events

```ts
const bus = pipeline.getEventBus();

bus.subscribe('pipeline:run:completed', async (event) => {
  console.log('run finished', event.payload.runId, event.payload.durationMs, 'ms');
});

bus.subscribe('pipeline:run:failed', async (event) => {
  console.error('run failed', event.payload.runId, event.payload.error);
});
```

All pipeline events share a per-node-scoped topic
(`pipeline.events.<nodeId>` by default). To share a topic across nodes, set
`eventBusTopic` in `PipelineModuleConfig`.

### Run management

```ts
// Current snapshot (active or completed)
const run = pipeline.getRun(runId);      // PipelineRun | null

// All in-flight runs on this node
const active = pipeline.listActiveRuns();  // PipelineRunResource[]

// Cancel a run
pipeline.cancelRun(runId);

// Resolve an approval gate
await pipeline.resolveApproval(runId, stepId, userId, 'approve', comment);

// Pending approvals across all active runs on this node
const queue = pipeline.getPendingApprovals();  // PendingApprovalRow[]
```

### WAL history and checkpoints

```ts
// Full WAL event history for a run (requires walFilePath)
const events = await pipeline.getHistory(runId);

// Whether WAL is configured (disambiguates empty history)
const hasDurability = pipeline.isHistoryAvailable();

// Latest checkpoint state for crash recovery
const checkpoint = await pipeline.getRunFromCheckpoint(runId);
// → { context, currentStepIds } | null
```

## Shutdown

```ts
process.on('SIGTERM', async () => {
  await registry.stop();
  // → PipelineModule cancels active runs, waits up to onStopGraceMs for
  //   terminal events, stops EventBus, then registry marks module STOPPED
  process.exit(0);
});
```

`stop()` cancels all active runs and waits up to `onStopGraceMs` for their
terminal `pipeline:run:cancelled` events before tearing down the `EventBus`.
If the grace window expires, stuck runs are logged at `warn` and shutdown
continues.

## Operational notes

- **`pubsub` is required.** `PipelineModule` throws during `initialize()` if
  `context.configuration.pubsub` is absent. The most common cause is forgetting
  to pass `PubSubManager` in the registry's global config or the `register()`
  override.
- **`register()` validates dependencies eagerly.** If module B lists module A
  as a dependency but A isn't registered yet, `register(B)` throws. Always
  register in dependency order.
- **`register()` vs `registerModule()`.** Both paths call `initialize()` +
  `start()`. `register()` deep-merges config overrides and syncs them back to
  the module via `updateConfiguration`. Use `register()` unless you have a
  specific reason to use the older API.
- **`maxCompletedRuns` caps memory.** Once exceeded, the oldest completed-run
  snapshot is evicted (FIFO). `awaitRun(evictedId)` will throw
  `EntityNotFoundError`. Set this high enough for your dashboard query horizon.
- **EventBus topic isolation.** Two `PipelineModule` instances in the same
  process (e.g. sequential test bootstraps) each get a unique default topic
  (`pipeline.events.<nodeId>`). They don't observe each other's events unless
  you pass an explicit shared `eventBusTopic`.
- **Metrics.** Pass `metrics: metricsRegistry` to emit
  `pipeline.run.started.count`, `pipeline.run.completed.count`,
  `pipeline.run.failed.count`, and `pipeline.run.cancelled.count` with a
  `pipelineId` label.
