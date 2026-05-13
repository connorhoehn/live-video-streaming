# Pattern — stuck pipeline detection and auto-cancel

A pipeline run is "stuck" when it stops making progress without reaching a
terminal state. This happens when an external service call hangs, a human
approval is forgotten, or a long-running step silently stalls. Without
detection, stuck runs hold active executor slots and inflate the dashboard's
"running" count indefinitely.

`StuckRunDetector` (shipped in hub#1285) monitors the event bus for heartbeat
signals and emits `pipeline:run:stuck` when a run goes silent for longer than
the configured threshold.

## When to use

Wire this whenever:
- Pipelines call external APIs that can hang (LLM providers, webhooks, databases)
- Pipelines include human-approval steps that may be forgotten
- You want a "stuck" badge on the operations dashboard
- You want automatic force-cancellation as a safety net

## Wiring

```ts
import { StuckRunDetector } from 'distributed-core/pipeline';

const detector = new StuckRunDetector(pipelineModule.eventBus, {
  intervalMs:      10_000,  // scan every 10 s (default)
  stuckMultiplier: 3,       // stuck threshold = 10 s × 3 = 30 s (default)
});

detector.start();
// ... run pipelines ...
// On shutdown:
detector.stop();
```

`stuckMultiplier` is a multiplier on `intervalMs`. The effective stuck threshold
is `intervalMs × stuckMultiplier`. With defaults (10 s × 3), a run that emits
no heartbeat for 30 seconds is flagged.

## Threshold tuning

| Step type | Heartbeat signal | Recommended threshold |
|---|---|---|
| Fast action nodes (< 5 s) | `pipeline:step:heartbeat` every 10 s | `intervalMs: 5000, stuckMultiplier: 4` → 20 s |
| LLM streaming nodes | Each `pipeline:llm:token` acts as heartbeat | Default (30 s) is usually fine — streaming tokens arrive frequently |
| Long batch transforms (30–120 s) | `pipeline:step:heartbeat` every 10 s | `intervalMs: 10000, stuckMultiplier: 15` → 2.5 min |
| Human-approval steps | None — no automatic heartbeat in awaiting_approval | Use a long timeout: `stuckMultiplier: 360` → 60 min, then page on-call |

Match the threshold to the longest expected normal step duration for your
workload. Be conservative: false positives (cancelling a slow-but-healthy run)
are more disruptive than false negatives.

## Subscribing to pipeline:run:stuck

```ts
pipelineModule.eventBus.subscribe('pipeline:run:stuck', async (event) => {
  const { runId, lastHeartbeatAt, at } = event.payload;
  const silentFor = lastHeartbeatAt
    ? Date.now() - new Date(lastHeartbeatAt).getTime()
    : Infinity;

  console.warn(`Run ${runId} stuck since ${lastHeartbeatAt ?? 'never'} (${silentFor}ms silent)`);
  // alert ops, update your status store, etc.
});
```

`pipeline:run:stuck` fires exactly once per stuck run per detector instance
(the `stuckEmitted` set prevents re-emission during the same scan cycle).
When the run terminates (completed / failed / cancelled), the set is cleared,
so a resumed run can be flagged again if it stalls a second time.

## Auto-cancel on stuck

```ts
pipelineModule.eventBus.subscribe('pipeline:run:stuck', async (event) => {
  const { runId } = event.payload;

  // Optionally check if the run is still active before cancelling
  const run = pipelineModule.getRun(runId);
  if (!run || run.status === 'running' || run.status === 'awaiting_approval') {
    await pipelineModule.cancelRun(runId);
    console.warn(`Auto-cancelled stuck run ${runId}`);
  }
});
```

Auto-cancel is appropriate for fully automated pipelines. For human-approval
pipelines, prefer alerting a human and letting them decide.

## Graceful shutdown

Always call `detector.stop()` before shutting down. It clears the internal
`setInterval` and unsubscribes from the 8 event channels the detector holds.
Failing to call `stop()` leaks timers and EventBus subscriptions.

```ts
// In your application shutdown handler:
process.on('SIGTERM', async () => {
  detector.stop();
  await pipelineModule.shutdown();
});
```

## What is NOT covered

- **Distributed coordination**: `StuckRunDetector` is per-process. If you run
  `PipelineModule` on multiple nodes, each node's detector independently
  monitors its own runs. There is no cross-node "global stuck" detection built
  into the library — use your observability layer (Prometheus alert on
  `dc_pipeline_run_duration_seconds` percentiles) for that.
- **Resuming from stuck**: Detection and cancellation are separate concerns.
  Resume / checkpoint support is a future work item (see `checkpointEveryN` in
  `PipelineModuleConfig`). Today, auto-cancel + retry-from-scratch is the
  recommended recovery path.
