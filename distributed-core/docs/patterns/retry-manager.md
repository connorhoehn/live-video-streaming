# Retry Manager

Use `RetryManager` to wrap any async operation with configurable retry logic:
exponential backoff, jitter, custom retry conditions, and a built-in dead-letter
queue for exhausted retries. This is the transport-layer retry primitive;
for pipeline-node retry see `docs/patterns/pipeline-retry.md`.

## When to use

| Scenario | Guidance |
|---|---|
| HTTP calls to external APIs | One `RetryManager` per external service; `retryCondition` filters 5xx |
| Database reconnect | `retryCondition` retries only connection errors; terminal errors skip retries |
| Pipeline steps calling slow backends | Compose with `CircuitBreaker` (see below) |
| Idempotent operations | Pass `operationId` — cached result returned on retry without re-executing |

## Construction

```ts
import { RetryManager } from 'distributed-core';

const retrier = new RetryManager({
  maxRetries: 4,          // total retries (not counting first attempt)
  baseDelay: 500,         // ms before first retry
  backoffFactor: 2,       // exponential multiplier per attempt
  maxDelay: 30_000,       // cap on any single delay
  jitter: true,           // ±10% random spread (default true)
  timeout: 60_000,        // wall-clock budget for all attempts combined
  name: 'payment-api',    // label for events and logs
  retryCondition: (err, _attempt) => isTransientError(err),
});
```

`retryCondition` defaults to retrying all errors. Override it to distinguish
transient from terminal errors:

```ts
retryCondition: (err) =>
  err.message.includes('ECONNRESET') ||
  err.message.includes('503') ||
  err.name === 'TimeoutError',
```

## Basic usage

```ts
const result = await retrier.execute(async () => {
  const resp = await fetch('https://payments.internal/charge', { method: 'POST' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
});
```

With `maxRetries: 4`, `execute` will attempt up to 5 times total before
throwing. The final error is re-thrown as-is.

## Idempotency cache

Pass an `operationId` to enable result caching — if a retry fires the same
operation, the cached result is returned instead of re-executing the function:

```ts
const result = await retrier.execute(
  () => paymentService.charge(orderId, amount),
  `charge:${orderId}`,  // operationId — cached for 5 minutes on success
);
```

Use this for non-idempotent operations where re-execution has side effects
(duplicate charges, double inserts). The cache is per-process and expires
after 5 minutes.

## Observability events

```ts
retrier.on('retry-scheduled', ({ operationId, attempt, delay, error }) => {
  logger.warn('retry', { operationId, attempt, delay, cause: error.message });
  metrics.increment('retry_total', { name: 'payment-api', attempt: String(attempt) });
});

retrier.on('operation-failed', ({ operationId, attempts, totalTime, deadLetter }) => {
  logger.error('exhausted retries', { operationId, attempts: attempts.length, totalTime });
});
```

Events: `attempt-start`, `attempt-success`, `attempt-failure`,
`retry-scheduled`, `operation-success`, `operation-failed`, `cache-hit`.

## Dead-letter queue

When an operation exhausts all retries, it's added to the internal DLQ:

```ts
retrier.on('operation-failed', () => {
  const dlq = retrier.getDeadLetterMessages();
  // → Map<operationId, { attempts, finalError, firstAttempt, lastAttempt }>
});

// Process or forward DLQ entries
for (const [id, msg] of retrier.getDeadLetterMessages()) {
  await externalDlq.send({ id, error: msg.finalError.message, attempts: msg.attempts });
}

retrier.clearDeadLetterQueue();
```

## Backoff policy options

The default is exponential (`baseDelay * backoffFactor^(attempt-1)`). For
other shapes, compute the delay yourself with `calculateDelayByPolicy`:

```ts
import { RetryPolicy } from 'distributed-core';

const delay = retrier.calculateDelayByPolicy(
  attempt,
  RetryPolicy.FIBONACCI, // EXPONENTIAL | LINEAR | FIXED | FIBONACCI
  500,                   // baseDelay
);
await sleep(delay);
```

## Composition with CircuitBreaker

Wrap `RetryManager.execute` inside `CircuitBreaker.execute` so the breaker
trips when retries keep failing, preventing further attempts:

```ts
const breaker = new CircuitBreaker({ failureThreshold: 3, name: 'payments' });
const retrier = new RetryManager({ maxRetries: 2, baseDelay: 200 });

const result = await breaker.execute(() =>
  retrier.execute(() => paymentService.charge(amount))
);
```

Each top-level `breaker.execute` call counts as one failure if all retries
exhaust. After 3 such failures the breaker opens and subsequent calls fast-fail
without hitting the retry loop.

## Operational notes

- **Jitter prevents thundering herds.** With `jitter: true` (default), each
  retry delay is offset by ±`jitterRange * delay` (default ±10%). This
  spreads concurrent retries across time rather than piling up at the same
  moment.
- **`timeout` is wall-clock total.** An attempt that runs for 55s against a
  60s `timeout` leaves 5s for the remaining retries — backoff delays count
  toward the budget.
- **DLQ grows unbounded.** Call `clearDeadLetterQueue()` periodically or
  after draining; there is no automatic eviction.
