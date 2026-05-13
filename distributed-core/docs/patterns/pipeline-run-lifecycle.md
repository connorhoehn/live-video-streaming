# Pattern — pipeline run lifecycle

A quick reference for the full run-management API: starting runs, tracking
completion, cancelling in-flight work, inspecting state, and cleaning up.

## Starting a run

```ts
const resource = await pipelineModule.createResource({
  applicationData: {
    definition: myPipelineDefinition,   // PipelineDefinition
    triggerPayload: { userId, input },  // seeds run context
  },
});
const runId: string = resource.resourceId;
```

The run begins executing immediately on the local node. `runId` is a stable
UUID you use for all subsequent management calls.

## Awaiting completion — two patterns

### Pattern A: `awaitRun` (simple, single caller)

```ts
try {
  const result = await pipelineModule.awaitRun(runId);
  // result.status === 'completed'
  // result.context carries the final accumulated context
  console.log('done', result.context);
} catch (err) {
  // Run failed or was cancelled — err.message carries the reason
  console.error('run ended with error', err);
}
```

Use `awaitRun` when a single API handler or background job owns the run and
just needs a `Promise` to settle. It resolves on `completed` and rejects on
`failed` or `cancelled`.

### Pattern B: event subscription (fan-out, multiple observers)

```ts
const sub = pipelineModule.eventBus.subscribe('pipeline:run:completed', (event) => {
  if (event.payload.runId !== runId) return;
  handleCompletion(event.payload.context);
});

// Also subscribe to failure and cancellation if needed:
pipelineModule.eventBus.subscribe('pipeline:run:failed',    onFailed);
pipelineModule.eventBus.subscribe('pipeline:run:cancelled', onCancelled);
```

Use event subscription when multiple subsystems care about the same run
(metrics, notifications, UI push), or when you manage many concurrent runs
and don't want a dangling `await` per run.

## Cancelling a run

```ts
pipelineModule.cancelRun(runId);
```

Cancellation is **synchronous signal, async effect**. The call immediately
sets the cancelled flag and fires an `AbortSignal` that propagates into any
active LLM stream (`for await` loop exits), but the `pipeline:run:cancelled`
event may arrive slightly after the call returns. If you need to `await` the
final state, subscribe to `pipeline:run:cancelled` before calling `cancelRun`.

```ts
const done = new Promise<void>((resolve) => {
  pipelineModule.eventBus.subscribe('pipeline:run:cancelled', (e) => {
    if (e.payload.runId === runId) resolve();
  });
});
pipelineModule.cancelRun(runId);
await done;
```

## Inspecting a run synchronously

```ts
const run = pipelineModule.getRun(runId);
if (!run) {
  // null = unknown, still-starting, or evicted from the completed-runs cache
  return;
}
console.log(run.status);           // 'running' | 'awaiting_approval' | 'completed' | ...
console.log(run.steps);            // StepExecution[] — per-step results so far
console.log(run.context);          // current accumulated context
console.log(run.context.steps);    // per-node output slots
```

`getRun` is synchronous and reads from in-memory state. Completed runs are
kept in a FIFO eviction cache (`maxCompletedRuns`, default 1000). For long-lived
services, use event subscription + your own storage for runs you need to query
after eviction.

## Replaying run history via WAL

When the module has a WAL wired up (`module.hasWAL` is `true`), you can
replay every bus event for a run:

```ts
if (pipelineModule.hasWAL) {
  const events = await pipelineModule.getHistory(runId);
  // BusEvent[]: pipeline:run:started, pipeline:step:started, attempt events, etc.
  for (const event of events) {
    console.log(event.name, event.payload);
  }
}
```

Useful for audit trails, debugging stuck runs, and populating a durable
attempt-history table.

## Cleaning up

```ts
await pipelineModule.deleteResource(runId);
```

Removes the run from the active executor map and the completed-runs cache.
Call this after you have persisted whatever result you need. Deleting a
still-running executor cancels it first.

## Common error patterns

| Scenario | What happens | Recommended handling |
|---|---|---|
| `awaitRun` on a completed run | Resolves immediately from cache | Safe to call multiple times |
| `cancelRun` on an unknown or finished run | No-op | Safe; always idempotent |
| `getRun` on an evicted run | Returns `null` | Fall back to your own storage or `getHistory` |
| LLM stream mid-cancel | Stream closes; `pipeline:run:cancelled` fires | Subscribe before cancel if you need to await |
