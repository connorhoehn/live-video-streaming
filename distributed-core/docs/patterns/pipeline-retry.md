# Pattern — pipeline retry and backoff

The pipeline executor has a built-in retry loop available on every `action`,
`llm`, and `transform` node. This guide covers configuring `retryPolicy`,
understanding how errors are classified, observing per-attempt events, and
pairing retries with idempotency to prevent double-fires.

## RetryPolicy fields

```ts
interface RetryPolicy {
  maxAttempts:       number;  // total attempts including the first (min: 1)
  backoffMs:         number;  // initial wait before attempt 2
  backoffMultiplier: number;  // multiplied with backoffMs after each failure
  retryUnknown?:     boolean; // retry unrecognised errors? default true
}
```

With `backoffMs: 500` and `backoffMultiplier: 2`, the waits are
500 ms → 1000 ms → 2000 ms → … capped at `maxAttempts - 1` sleeps.

## Error classification

Before sleeping, the executor classifies the thrown error via
`classifyRetryability(err)`:

| Class | Meaning | Retried? |
|---|---|---|
| `'transient'` | Timeout, network error, 5xx, rate-limit, unavailable, connection | Yes |
| `'terminal'` | Permanent failure (validation, auth, bad input) | No |
| `'unknown'` | Not matched by any transient pattern | Depends on `retryUnknown` |

`retryUnknown` defaults to `true`, which preserves the pre-hub#1688 behavior
for `action` nodes. Set it to `false` when a node talks to a deterministic
service that always returns structured errors — unknown means "my code crashed,"
not "the remote is flaky."

## Attaching a policy to a node

All three node types accept the same optional `retryPolicy` field:

```ts
// LLM node — retry up to 4 times on rate limits / 5xx
{
  id: 'summarise',
  type: 'llm',
  data: {
    provider: 'anthropic',
    model:    'claude-sonnet-4-6',
    systemPrompt: '...',
    retryPolicy: {
      maxAttempts:       4,
      backoffMs:         1_000,
      backoffMultiplier: 2,
      retryUnknown:      false, // 'unknown' = unexpected JS error, don't retry
    },
  },
}

// Action node — retry HTTP dispatch, but not validation failures
{
  id: 'post-webhook',
  type: 'action',
  data: {
    actionType:  'webhook',
    config:      { url: 'https://hooks.example.com/notify' },
    retryPolicy: { maxAttempts: 3, backoffMs: 500, backoffMultiplier: 1.5 },
  },
}

// Transform node — retry external JS eval service
{
  id: 'enrich',
  type: 'transform',
  data: {
    transformType: 'javascript',
    expression:    'ctx.items.map(normalise)',
    retryPolicy:   { maxAttempts: 2, backoffMs: 200, backoffMultiplier: 1 },
  },
}
```

Nodes with no `retryPolicy` attempt exactly once — any error fails the run
immediately.

## Per-attempt observability

Subscribe to the attempt events to record a timeline in your own storage:

```ts
pipelineModule.eventBus.subscribe('pipeline:step:attempt:started', (event) => {
  const { runId, stepId, attemptNumber, startedAt } = event.payload;
  db.insert('attempt_log', { runId, stepId, attemptNumber, startedAt, status: 'running' });
});

pipelineModule.eventBus.subscribe('pipeline:step:attempt:failed', (event) => {
  const { runId, stepId, attemptNumber, error, nextBackoffMs, willRetry } = event.payload;
  db.update('attempt_log', { runId, stepId, attemptNumber },
    { status: 'failed', error, willRetry, nextBackoffMs });
});
```

`willRetry: false` on the last `attempt:failed` event means the step has
exhausted its budget and the run will move to `failed`. The final
`pipeline:step:failed` event still fires as usual.

For `n` total attempts:
- `attempt:started` fires `n` times.
- `attempt:failed` fires `n` times (`willRetry: true` for attempts 1…n-1,
  `willRetry: false` on the last).

## Pairing with idempotency

When a node dispatches a side-effecting action (email, payment, webhook),
combine `retryPolicy` with `idempotencyMode` to prevent duplicate fires:

```ts
{
  id: 'charge',
  type: 'action',
  data: {
    actionType:      'payment',
    config:          { amount: 9900, currency: 'usd' },
    idempotencyMode: 'per-step',   // same logical step = one charge, even on retry
    retryPolicy:     { maxAttempts: 3, backoffMs: 2_000, backoffMultiplier: 2 },
  },
}
```

| `idempotencyMode` | Dedup key | When to use |
|---|---|---|
| `'per-step'` | `{runId}:{nodeId}` | Action must fire at most once per run (payment, email send) |
| `'per-attempt'` | `{runId}:{nodeId}:{attemptNumber}` | Each retry is independent but exact-same-attempt replays are deduped (idempotent GET with side effects) |

Omit `idempotencyMode` for read-only or already-idempotent operations (LLM
calls, pure transforms, read-only webhooks).

## Common scenarios

### LLM rate limit recovery

```ts
retryPolicy: { maxAttempts: 5, backoffMs: 2_000, backoffMultiplier: 3, retryUnknown: false }
```

Rate-limit responses match `'rate.?limit'` → `'transient'`. The 3× multiplier
gives increasing breathing room: 2s → 6s → 18s → 54s.

### HTTP webhook with jitter

The executor does not add jitter natively. Wrap `dispatchAction` with your own
jitter if needed, or accept that `backoffMultiplier: 1` (fixed delay) provides
natural temporal spread across concurrent runs.

### Never retry a terminal validation node

```ts
retryPolicy: { maxAttempts: 1, backoffMs: 0, backoffMultiplier: 1 }
```

`maxAttempts: 1` is the same as omitting `retryPolicy` — it attempt once and
never sleeps. Prefer explicit over implicit for clarity when the node is
adjacent to a retry-heavy LLM node.
