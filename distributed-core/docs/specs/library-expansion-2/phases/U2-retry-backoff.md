# U2 — RetryBackoffQueue

## Goal

Extend `HintedHandoffQueue` with retry counter, exponential backoff (with jitter), and DLQ routing after `maxRetries`.

## Required reading
1. `docs/specs/library-expansion-2/00-system-context.md` § U2 (LAW)
2. `src/messaging/handoff/HintedHandoffQueue.ts` (existing class)
3. `src/messaging/handoff/HintedHandoffStore.ts` (Hint type)
4. `src/messaging/handoff/QueueStore.ts` (storage interface)

## Files to create

### Source
- `src/messaging/handoff/RetryBackoffQueue.ts` — class extending or wrapping `HintedHandoffQueue`
- `src/messaging/handoff/index.ts` — add export

### Tests
- `test/unit/messaging/handoff/RetryBackoffQueue.unit.test.ts`

### Public exports
Add to `src/index.ts`: `RetryBackoffQueue`, `RetryBackoffOptions`, `RetryHintMeta`.

## Approach

Two valid approaches; pick whichever is cleaner:
1. **Subclass** `HintedHandoffQueue` — override `nack`/`drain` to gate by `nextAttemptAt`.
2. **Wrap** `HintedHandoffQueue` — compose, expose same surface, add backoff bookkeeping in a parallel state.

Whichever you choose, the existing F4 tests for `HintedHandoffQueue` MUST stay green untouched. The original class's behavior is unchanged.

## Implementation notes

- Track `retryCount` and `nextAttemptAt` per hint. Storage: extend `Hint` with optional fields (additive — old hints work without).
- `drain()` skips hints whose `nextAttemptAt > now`.
- On `nack`:
  - increment `retryCount`
  - compute `backoff = min(initialBackoffMs * (backoffMultiplier ** retryCount), maxBackoffMs)`
  - apply jitter: `backoff *= (1 + random.uniform(-jitter, +jitter))`
  - set `nextAttemptAt = now + backoff`
  - if `retryCount >= maxRetries`: route to `dlqHandler` (await), then ack/remove
- Defaults: `maxRetries=5`, `initialBackoffMs=200`, `backoffMultiplier=2`, `maxBackoffMs=60_000`, `jitter=0.2`.
- Metrics: `handoff.retry.attempt`, `handoff.retry.exhausted`, `handoff.dlq.routed`, `handoff.backoff.duration`.

## Test plan

### `RetryBackoffQueue.unit.test.ts`
- Successful first attempt: hint acked, retryCount 0
- Failed attempt → nack → retryCount 1, nextAttemptAt > now
- Drain skips hints with `nextAttemptAt > now`
- After enough time passes, drain yields the hint
- After `maxRetries` exceeded: dlqHandler called with hint, then hint removed
- Exponential backoff: 200, 400, 800, 1600, 3200ms (or whatever the formula produces)
- Backoff capped at `maxBackoffMs`
- Jitter actually varies the backoff (sample N times, std dev > 0)
- Existing `HintedHandoffQueue` tests still green (no regression)

## Acceptance
- [ ] All new tests pass
- [ ] All existing F4 `HintedHandoffQueue` tests pass
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added
- [ ] No `any` leaks

## Out of scope
- Persistent retry state across restarts — `QueueStore` impls handle persistence; if a `QueueStore` doesn't persist `retryCount`, retries reset (acceptable)
- Per-target rate limiting — separate concern

## Dispatch context

```
Implement U2 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion-2/phases/U2-retry-backoff.md.

Required reading:
1. docs/specs/library-expansion-2/00-system-context.md (§ U2 is LAW)
2. docs/specs/library-expansion-2/phases/U2-retry-backoff.md (your brief)
3. src/messaging/handoff/HintedHandoffQueue.ts (the class you're extending)

Critical: existing HintedHandoffQueue tests stay green. This is purely additive.

Worktree is your absolute working dir. Don't expand scope.
```
