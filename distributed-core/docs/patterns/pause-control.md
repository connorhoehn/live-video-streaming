# Pause Control

Use `InMemoryPauseControl` as an operational kill-switch for queue-shaped state
machines. When something goes wrong (bad data emitted, schema mismatch, runaway
tenant), ops can halt new work without scaling workers to zero. The primitive is
sync, deterministic, and safe to call from inside Raft's `applyCommand`.

For the full k8s lifecycle integration (SIGTERM drain), see
`docs/patterns/k8s-prestop-drain.md`.

## When to use

| Scenario | Guidance |
|---|---|
| Ops incident: halt all new work on a queue | `pause({ reason: 'bad-data-2026-05-06' })` from admin endpoint |
| Timed auto-recovery: pause for N minutes | `pause({ untilMs: Date.now() + 10 * 60_000 })` |
| Raft state machine: pause as a replicated command | Store `InMemoryPauseControl` inside your state; call `pause` / `resume` from `applyCommand` |
| k8s preStop drain | Use `drain({ pausable, inflight, timeoutMs })` — see `k8s-prestop-drain.md` |
| Per-consumer-group pause | Hold one `InMemoryPauseControl` per group; pause one without affecting siblings |

## Construction

```ts
import { InMemoryPauseControl } from 'distributed-core';

const pauseCtl = new InMemoryPauseControl();

// With clock injection (for tests)
const pauseCtl = new InMemoryPauseControl({ now: () => fakeMs });
```

## Pause and resume

```ts
// Basic pause — records timestamp, reason is optional
pauseCtl.pause({ reason: 'incident-2026-05-06 bad schema' });

// Timed pause — auto-resolves for readers after untilMs
const TEN_MIN = 10 * 60_000;
pauseCtl.pause({ reason: 'rate-spike', untilMs: Date.now() + TEN_MIN });

// Resume explicitly (clears the state regardless of untilMs)
pauseCtl.resume();
```

`pause` is idempotent — calling it while already paused overwrites with the
new options (latest call wins). Use this to update the reason or extend the
deadline without an intermediate `resume`.

## Checking pause state

```ts
// Guard inside your lease / dequeue handler
if (pauseCtl.isPaused()) {
  throw new QueuePausedError('queue is paused');
}

// Get structured state for logs or an admin endpoint
const state = pauseCtl.getPauseState();
// → { reason: 'incident', atMs: 1746547200000, untilMs?: 1746547800000 }
// → null when not paused (or untilMs has elapsed)
```

`isPaused()` and `getPauseState()` honor `untilMs` — they return false / null
once the deadline passes, even if `resume()` was never called. The raw field is
NOT cleared; it just becomes invisible to readers.

To inspect the underlying field (including expired pauses — useful for audits):

```ts
const raw = pauseCtl.getRawState();
// → PauseState | null — the last value passed to pause(), no deadline check
```

## Raft state machine integration

`InMemoryPauseControl` is designed to live inside a `RaftStateMachine`. All
methods are sync so they're safe inside `applyCommand` (which must not await):

```ts
class QueueStateMachine extends RaftStateMachineBase<QueueState> {
  private pauseCtl = new InMemoryPauseControl();

  applyCommand(cmd: QueueCommand): void {
    switch (cmd.type) {
      case 'PAUSE':
        this.pauseCtl.pause({ reason: cmd.reason, untilMs: cmd.untilMs });
        break;
      case 'RESUME':
        this.pauseCtl.resume();
        break;
      case 'LEASE':
        if (this.pauseCtl.isPaused()) throw new QueuePausedError();
        // ... lease logic
        break;
    }
  }

  exportUserState() {
    return { pause: this.pauseCtl.snapshot() };
  }

  importUserState(state: QueueState) {
    this.pauseCtl.restore(state.pause);
  }
}
```

`snapshot()` returns `PauseState | null` — plain JSON-safe data that replicates
cleanly across Raft snapshots. `restore(null)` clears the pause state.

## Sweeper for auto-resume after timed pause

`untilMs` makes `isPaused()` return false once the deadline passes, but the
underlying field persists. A sweeper proposes an explicit `RESUME` command so
all replicas clear the field:

```ts
setInterval(async () => {
  const raw = pauseCtl.getRawState();
  if (raw?.untilMs !== undefined && Date.now() >= raw.untilMs) {
    // Propose RESUME through Raft so all replicas clear
    await raftNode.propose({ type: 'RESUME' });
  }
}, 5_000);
```

If you skip the sweeper, the expired `untilMs` pause is harmless — reads see it
as cleared — but `getRawState()` keeps returning the stale entry until an
explicit `resume()` or `restore(null)`.

## Admin endpoint pattern

```ts
app.get('/admin/queues/:name/pause', async (req, res) => {
  const state = pauseCtl.getPauseState();
  res.json({ paused: state !== null, state });
});

app.post('/admin/queues/:name/pause', async (req, res) => {
  const { reason, untilMs } = req.body;
  // Propose through Raft (replicated pause)
  await raftNode.propose({ type: 'PAUSE', reason, untilMs });
  res.json({ ok: true });
});

app.delete('/admin/queues/:name/pause', async (_req, res) => {
  await raftNode.propose({ type: 'RESUME' });
  res.json({ ok: true });
});
```

## Operational notes

- **Not auto-clearing.** When `untilMs` elapses, readers see the queue as
  unpaused, but the field is NOT cleared automatically. Wire a sweeper to
  propose a `RESUME` command through Raft if you need the raw state cleaned up.
- **Latest call wins.** Re-pausing while already paused updates reason and
  deadline in place. There is no pause stack — the most recent `pause()` call
  is the only active state.
- **Per-queue scoping.** Hold one `InMemoryPauseControl` per queue or per
  consumer group. Shared instances break per-queue isolation.
- **Clock injection for tests.** Pass `now: () => fakeMs` at construction and
  `nowMs: fakeMs` to `isPaused` / `getPauseState` for fully deterministic tests
  without `Date.now` coupling.
