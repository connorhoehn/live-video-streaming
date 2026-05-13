# Notifier (Long-Poll / Blocking Receive)

Use `InMemoryNotifier` to implement efficient long-polling or blocking-receive
on top of any sync state machine. Workers call `wait()` instead of
busy-polling; `notify()` wakes them the instant new work arrives.

## When to use

| Scenario | Guidance |
|---|---|
| Pull worker that sits idle between jobs | `wait({ timeoutMs: 5000 })` replaces a `setInterval` poll |
| HTTP long-poll endpoint | Hold the request open with `await notifier.wait({ timeoutMs: 30_000 })` |
| Raft state machine: wake consumers on enqueue | Call `notifier.notify()` from `applyCommand` when `ENQUEUE` fires |
| Fan-out to N parallel workers | All workers share one Notifier; all wake on each `notify()` |

**Don't use when:** you need exactly-once wakeup. `InMemoryNotifier` is a
broadcast — all pending waiters wake simultaneously. For first-wake-wins /
fairness, add a queue on top (see "Thundering herd" below).

## Construction

```ts
import { InMemoryNotifier } from 'distributed-core';

const notifier = new InMemoryNotifier(); // one per logical queue / channel
```

## Long-poll loop

```ts
async function workerLoop(queue: MyQueue, notifier: InMemoryNotifier) {
  while (running) {
    // 1. Try to get work immediately
    const items = queue.popReady(/* batchSize */ 10);

    if (items.length > 0) {
      await processAll(items);
      continue;
    }

    // 2. Nothing ready — wait efficiently for up to 5 seconds
    const { notified } = await notifier.wait({ timeoutMs: 5_000 });

    if (!notified) {
      // Timeout: loop back for a forced check (rare heartbeat)
    }
  }
}
```

And on the producer side:

```ts
queue.enqueue(item);
notifier.notify(); // wake all waiting workers
```

`notify()` is synchronous and safe to call from inside a Raft
`applyCommand` — it doesn't start Promises, it just resolves pending ones.

## Raft state machine integration

```ts
class JobQueueStateMachine extends RaftStateMachineBase {
  private readonly jobs = new InMemoryJobQueue();
  private readonly notifier = new InMemoryNotifier();

  applyCommand(cmd: Command): unknown {
    if (cmd.type === 'ENQUEUE') {
      this.jobs.enqueue(cmd.payload);
      this.notifier.notify();   // wake local workers; safe inside applyCommand
    }
    // ...
    return null;
  }

  getNotifier(): InMemoryNotifier {
    return this.notifier;
  }
}
```

Workers on the leader call `stateMachine.getNotifier().wait()`. Followers
don't have workers — they apply commands silently. Notifier state is
**per-process** and does NOT survive snapshot/restore, which is correct:
the queue's data is what's replicated; wakeup signals are local-process
concerns.

## HTTP long-poll server

```ts
app.get('/jobs/poll', async (req, res) => {
  const timeoutMs = Number(req.query.timeoutMs ?? 20_000);

  // First check: maybe there's already work
  const job = queue.popNext();
  if (job) {
    return res.json({ job });
  }

  // Wait for notify — or time out
  const { notified } = await notifier.wait({ timeoutMs });
  if (!notified) {
    return res.status(204).end(); // no content — client should retry
  }

  const freshJob = queue.popNext();
  if (freshJob) return res.json({ job: freshJob });
  return res.status(204).end(); // another worker grabbed it first
});
```

## Thundering herd

Every pending `wait()` wakes on each `notify()` — this is intentional for
fan-out. If N workers all wake and race to `popNext()`, only one wins and
the rest loop back to `wait()`. For most queue-worker patterns this is fine;
the extra `popNext()` calls are cheap sync operations. If you need
exactly-one semantics, serialise post-wakeup access with a separate mutex or
a bounded channel placed in front of `popNext()`.

## Interplay with PauseControl

When pausing a queue (drain / graceful shutdown), call `notifier.notify()`
after `pausable.pause()` so pending waiters wake up, observe the paused
state, and exit their loops cleanly:

```ts
pausable.pause({ reason: 'drain' });
notifier.notify(); // unblock all waiters so they can check isPaused

// Worker loop checks isPaused at the top:
while (!pausable.isPaused()) {
  await notifier.wait({ timeoutMs: 5_000 });
  processNextBatch();
}
```

## Operational notes

- **`pendingWaiters()`**: returns the current waiter count. Useful for
  health checks or tuning concurrency — if `pendingWaiters() == 0` and
  the queue is non-empty, work is probably stuck.
- **`timeoutMs = 0`**: `wait({ timeoutMs: 0 })` resolves immediately with
  `notified: false`. Use for non-blocking polling of the notifier state.
- **Timer cleanup**: each `wait()` call internally uses `setTimeout` which
  is auto-cancelled when notify fires. No explicit cleanup needed.
