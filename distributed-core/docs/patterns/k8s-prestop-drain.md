# Pattern — graceful drain on Kubernetes preStop

How to wire `T11 InflightTracker + drain` (and/or `T8 InMemorySubscriber.stop`) into a Kubernetes pod's termination lifecycle so a rolling deploy doesn't:

- Lose in-flight work mid-execution.
- Strand leases that another worker has to wait `visibilityTimeoutMs` to re-claim.
- Kill long-running handlers (LLM streams, large DB writes) before they finish.

The library ships the drain primitives. This recipe is the consumer-side glue.

## Why drain matters

When a pod gets `SIGTERM` (rolling deploy, scale-down, eviction):

1. **Without drain:** the worker exits immediately. In-flight leases time out on the next sweeper tick (after `visibilityTimeoutMs`). Another worker re-claims and re-runs the work. Visible delay + duplicate side-effects.

2. **With naive `Promise.all(inflight)`:** the worker waits, but with no upper bound. Pod kill grace period exceeded → SIGKILL → handlers killed mid-execution anyway, plus the worker never reported "I'm idle" so the orchestrator pause was wasted.

3. **With drain:**
   - Stop pulling new work (`T10 PauseControl.pause` or worker-loop `running=false`).
   - Wait for in-flight handlers to complete, bounded by a budget shorter than the kill grace.
   - Optionally signal `AbortSignal` to handlers that respect it, for hard cancellation on timeout.
   - Exit cleanly so the orchestrator sees `terminationGracePeriodSeconds` was honored.

## Wiring with `T8 InMemorySubscriber`

If your worker uses `InMemorySubscriber` (the recommended push-style consumer), `subscriber.stop({ drain, timeoutMs })` already implements the full sequence.

```ts
import { InMemorySubscriber } from 'distributed-core';

const subscriber = new InMemorySubscriber<JobBody, MyLease>({
  queue: queueAdapter,
  handler: runPipeline,
  concurrency: 4,
  visibilityTimeoutMs: 30_000,
  visibilityRenewMs: 10_000, // heartbeat for long handlers
});

await subscriber.start();

const PRE_STOP_BUDGET_MS = 25_000; // 5s less than terminationGracePeriodSeconds=30s

const handleSigterm = async () => {
  console.log('[lifecycle] SIGTERM received, draining…');
  const result = await subscriber.stop({
    drain: true,
    timeoutMs: PRE_STOP_BUDGET_MS,
  });
  if (result.outstanding > 0) {
    console.warn('[lifecycle] drain timed out', {
      drained: result.drained,
      outstanding: result.outstanding,
      durationMs: result.durationMs,
    });
  } else {
    console.log('[lifecycle] drained cleanly', result);
  }
  process.exit(0);
};

process.on('SIGTERM', handleSigterm);
process.on('SIGINT', handleSigterm);
```

What `subscriber.stop({ drain: true, timeoutMs })` does internally:

1. Sets `running=false` so workers stop pulling new leases on their next loop iteration.
2. Workers currently holding a lease (handler in-flight) finish naturally.
3. If `timeoutMs` elapses with workers still in-flight, fires the AbortController so handlers respecting `ctx.signal` can self-cancel; gives them ~50ms to react.
4. Returns `{ drained, outstanding, durationMs }` so caller can log a warning if work didn't finish.

## Wiring with the free `drain(opts)` helper

If you're not using `Subscriber` (e.g. you have a custom worker loop over `T5 blockingReceive` directly), compose `T10 Pausable` + `T11 InflightTracker` + the free `drain` helper.

```ts
import {
  drain,
  InMemoryPauseControl,
  InMemoryInflightTracker,
} from 'distributed-core';

const pausable = new InMemoryPauseControl();
const inflight = new InMemoryInflightTracker();

// In your worker loop:
async function workerLoop() {
  while (!pausable.isPaused()) {
    const lease = await acquireLease();
    if (!lease) continue;
    inflight.add(lease.id);
    try {
      await handle(lease);
    } finally {
      inflight.remove(lease.id);
    }
  }
}

// On SIGTERM:
const handleSigterm = async () => {
  const result = await drain({
    pausable,
    inflight,
    timeoutMs: 25_000,
    reason: 'k8s-preStop',
  });
  console.log('[lifecycle] drain result', result);
  process.exit(0);
};
process.on('SIGTERM', handleSigterm);
```

`DrainResult.kind` is `'drained'` if in-flight cleared before the timeout, or `'timed-out'` otherwise. Caller decides whether to escalate (e.g. AbortController) or accept the outstanding handlers being killed by SIGKILL.

## k8s manifest snippet

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: pipeline-worker
spec:
  template:
    spec:
      terminationGracePeriodSeconds: 30
      containers:
        - name: worker
          image: pipeline-worker:0.11.0
          lifecycle:
            preStop:
              exec:
                # Send SIGTERM to PID 1 explicitly. With `tini` or similar
                # init, this propagates to the Node process.
                command: ['/bin/sh', '-c', 'kill -TERM 1; sleep 28']
```

Why `sleep 28`? `preStop` runs *before* k8s sends SIGTERM-then-SIGKILL on the grace expiry. The `sleep` keeps the preStop hook running so k8s waits to see it complete; meanwhile the SIGTERM we sent triggers the drain handler. Total wall-clock: ~28s in preStop + the few-second margin for k8s itself = inside the 30s grace.

Alternative: a Node-script preStop that calls a local HTTP `/admin/drain` endpoint and waits on the response. More moving parts; only worth it if you need drain status surfaced through k8s events.

## Sizing the budget

Rule of thumb: `drain timeoutMs ≈ terminationGracePeriodSeconds - 5s`.

The 5s reserve is for:
- Handler self-cancellation latency on AbortSignal fire.
- Final ack/nack round-trip to the queue.
- Logging and clean process.exit(0).

If your handlers can be longer than the grace period (e.g. 60s LLM streams in a 30s grace), you have three options:

1. **Bump `terminationGracePeriodSeconds`** to handler-max + margin. Requires k8s admin to allow it; clean.
2. **Hard-cancel** with `drain: false` so AbortSignal fires immediately. Handlers respecting the signal terminate fast; handlers ignoring it run to completion until SIGKILL. Use when bounded latency at deploy time matters more than completing the current request.
3. **Move long work off the worker** (offload to a separate queue with longer visibility / no eviction). Out of scope for this recipe.

## Trade-offs: hard cancel vs soft drain

| Mode | When to use |
|---|---|
| `stop({ drain: true })` | Default. Wait for handlers to complete. Best when the cost of duplicate work (after re-claim) exceeds the cost of a slightly slower deploy. |
| `stop({ drain: true, timeoutMs })` | Same as above with a hard ceiling. After timeout, fires AbortSignal; reports `outstanding > 0` for ops visibility. |
| `stop({ drain: false })` | Fires AbortSignal immediately. Handlers that respect `ctx.signal` self-cancel fast; handlers that ignore it run to completion (we do NOT synchronously kill — Node has no in-process worker-thread kill). Use for emergency stops, NOT routine deploys. |

## What happens when handlers ignore `ctx.signal`

The library does not synchronously kill long-running handlers. Three layers of protection:

1. **Visibility timeout:** if the worker process dies (SIGKILL after grace expiry), the lease's `leaseExpiresAtMs` passes and another worker re-claims after one sweeper tick. Idempotent handlers are unaffected; non-idempotent handlers see duplicate effects. (See `docs/patterns/job-queue.md` for idempotency requirements.)

2. **`stuckLeases({ thresholdMs })` from T13:** ops can detect handlers held longer than a threshold *regardless of visibility-timeout policy*. Useful for catching handlers that ignore aborts in production.

3. **`onError` callback in Subscriber:** every handler-throw, queue-fail, and abort-during-extend is routed through `onError(err, { phase, workerId })` so observability captures the pattern.

Handlers SHOULD respect `ctx.signal` for clean drain, but the queue is robust to handlers that don't.

## Cross-references

- T11 primitives: `src/messaging/queue/InflightTracker.ts`, `src/messaging/queue/drain.ts`.
- T8 Subscriber: `src/messaging/queue/Subscriber.ts`.
- T10 PauseControl: `src/messaging/queue/PauseControl.ts`.
- T13 stuckLeases: `src/messaging/queue/Inspector.ts`.
- The full job-queue composition pattern (will reference this recipe once `docs/patterns/job-queue.md` is refreshed under hub#33): `docs/patterns/job-queue.md`.
