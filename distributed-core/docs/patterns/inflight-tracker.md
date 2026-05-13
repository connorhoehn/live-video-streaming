# Inflight Tracker

Use `InMemoryInflightTracker` to track the set of currently-leased (in-flight)
message ids in a queue worker. The primitive is sync and safe to call from
inside Raft's `applyCommand`. The async `waitForEmpty` method is the building
block for graceful drain — it resolves when all in-flight work has completed.

For the full graceful-shutdown recipe see `docs/patterns/k8s-prestop-drain.md`.
For the pause primitive that pairs with this one see `docs/patterns/pause-control.md`.

## When to use

| Scenario | Guidance |
|---|---|
| Custom worker loop: track leases manually | `add(leaseId)` on acquire, `remove(leaseId)` on complete |
| Drain on SIGTERM | `waitForEmpty({ timeoutMs })` after pausing new intake |
| Raft state machine: replicate in-flight set | `snapshot()` / `restore()` in `exportUserState` / `importUserState` |
| Ops: how many messages are currently held | `count()` → feed into `QueueMetrics.setInflight()` |
| Stuck-work detection | `count() > 0` after `visibilityTimeoutMs` has passed |

## Construction

```ts
import { InMemoryInflightTracker } from 'distributed-core';

const inflight = new InMemoryInflightTracker();

// With clock injection (for durationMs accuracy in tests)
const inflight = new InMemoryInflightTracker({ now: () => fakeMs });
```

## Tracking leases

```ts
// On lease acquire
inflight.add(lease.id);          // idempotent — re-adding is a no-op

// On lease complete (ack or nack)
const wasThere = inflight.remove(lease.id); // false on benign double-remove
                                             // triggers waitForEmpty if count → 0

// Inspect
inflight.count();        // current in-flight count
inflight.has(lease.id);  // true iff this specific id is tracked
```

In a worker loop:

```ts
async function workerLoop() {
  while (running) {
    const lease = await queue.lease(visibilityTimeoutMs);
    if (!lease) continue;
    inflight.add(lease.id);
    processLease(lease).finally(() => {
      inflight.remove(lease.id);
    });
  }
}
```

## Waiting for drain

`waitForEmpty` resolves as soon as `count()` transitions to zero (or immediately
if already empty). Use after stopping new intake to wait for all handlers to
finish before shutting down:

```ts
const pausable = new InMemoryPauseControl();

// Stop new intake
pausable.pause({ reason: 'SIGTERM' });

// Wait for in-flight work to finish
const result = await inflight.waitForEmpty({ timeoutMs: 25_000 });
// → { drained: true, durationMs: 4820 }   — clean drain
// → { drained: false, durationMs: 25000 } — timed out; some work still running
```

`durationMs` is measured from call time to resolution. It reflects the actual
wall-clock wait, not the timeout.

## Using the `drain` helper directly

The `drain(opts)` helper composes `Pausable` + `InflightTracker` into a single
call so you don't have to wire them manually:

```ts
import { drain, InMemoryPauseControl, InMemoryInflightTracker } from 'distributed-core';

const result = await drain({
  pausable,
  inflight,
  timeoutMs: 25_000,
  reason: 'SIGTERM drain',
});
// result.kind → 'drained' | 'timed-out'
```

Use `drain` for the common case; use `waitForEmpty` directly when you need
finer control (e.g. a multi-phase shutdown that waits on multiple pools).

## Raft state machine integration

`InflightTracker`'s sync methods are safe inside `applyCommand`:

```ts
class QueueStateMachine extends RaftStateMachineBase<QueueState> {
  private inflight = new InMemoryInflightTracker();

  applyCommand(cmd: QueueCommand): void {
    switch (cmd.type) {
      case 'LEASE':
        this.inflight.add(cmd.leaseId);
        break;
      case 'ACK':
      case 'NACK':
        this.inflight.remove(cmd.leaseId);
        break;
    }
  }

  exportUserState() {
    return { inflight: this.inflight.snapshot() };
  }

  importUserState(state: QueueState) {
    this.inflight.restore(state.inflight);
  }
}
```

`snapshot()` returns a sorted array so Raft snapshots are deterministic across
replicas regardless of insertion order. `restore()` replaces the full set —
pending `waitForEmpty` callers from before the restore are NOT notified (they
belong to the old process).

## Feeding QueueMetrics

```ts
// In your periodic metrics refresh loop
const summary = { inflight: inflight.count(), ... };
queueMetrics.setInflight(inflight.count());
```

Or via `summarizeQueue` (which reads from InflightTracker automatically — see
`docs/patterns/queue-metrics.md`).

## Operational notes

- **`add` is idempotent.** Re-adding an existing id is a no-op. `remove`
  returns `false` on a miss (never throws) — safe to call from a `finally`
  block without extra guards.
- **`waitForEmpty` is per-process.** Pending waiters are not replicated via
  Raft. A follower loading a snapshot starts with an empty waiter set.
- **Clock injection affects `durationMs` only.** The actual `setTimeout` inside
  `waitForEmpty` uses real wall-clock time. Pair `now` injection with
  `jest.useFakeTimers()` for deterministic drain tests.
- **No maximum in-flight cap.** `InMemoryInflightTracker` does not enforce a
  concurrency ceiling — use `Semaphore` or a `concurrency` slot in the worker
  loop for that.
