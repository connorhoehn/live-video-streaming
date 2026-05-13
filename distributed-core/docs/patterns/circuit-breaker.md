# Circuit Breaker

Use `CircuitBreaker` to prevent cascade failures when a downstream service
becomes unavailable. Once too many calls fail, the breaker trips to OPEN and
short-circuits all calls — giving the downstream service time to recover
instead of drowning it in retries.

## When to use

| Scenario | Guidance |
|---|---|
| HTTP calls to an external API | Wrap each target in a `CircuitBreaker`; one breaker per host |
| Transport-layer `execute()` retries | Compose with `RetryManager`; let the breaker cut off retries early |
| Pipeline steps calling LLMs or databases | One breaker per node type; use `CircuitBreakerManager` for multi-step pipelines |
| Inter-node gossip / RPC calls | Breaker per peer; `getHealthCheck()` feeds `FailureDetector` input |

**Don't use when:** the target is in-process or always-local. `CircuitBreaker`
adds latency overhead and should only wrap calls that can legitimately fail
with transient errors.

## State machine

```
            failureThreshold                   successThreshold
               reached                            reached
┌──────────┐ ──────────► ┌──────────┐ probe OK ┌──────────────┐
│  CLOSED  │             │   OPEN   │ ─────────►│  HALF_OPEN   │
│(passing) │ ◄────────── │(blocked) │           │(probe window)│
└──────────┘  manual     └──────────┘ ◄─────────└──────────────┘
              reset        ▲  resetTimeout       any failure
                           └─── elapsed ─────────────────────┘
```

## Construction

```ts
import { CircuitBreaker } from 'distributed-core';

const breaker = new CircuitBreaker({
  failureThreshold: 5,     // open after N consecutive failures
  successThreshold: 3,     // close after N consecutive successes in half-open
  timeout: 5_000,          // ms before a call is forced to fail
  resetTimeout: 30_000,    // ms to wait in OPEN before probing
  halfOpenMaxCalls: 3,     // probe window size
  name: 'payment-service', // label for events and logs
});
```

## Basic usage

```ts
// Wrap any async call
try {
  const result = await breaker.execute(() =>
    fetch('https://payments.internal/charge', { method: 'POST', body })
  );
  // use result
} catch (err) {
  // either the underlying call failed OR breaker was OPEN
  if (err.message.includes('is OPEN')) {
    return { status: 'unavailable' }; // fast fail — do not retry
  }
  throw err;
}
```

`execute()` throws immediately when the breaker is OPEN (no network call).
Check `err.message.includes('is OPEN')` or listen to `call-rejected` to
distinguish breaker trips from real call failures.

## Observability events

```ts
breaker.on('state-change', ({ previousState, newState, stats }) => {
  metrics.gauge('circuit_breaker_state', stateToInt(newState), { name: 'payment-service' });
  logger.warn('circuit breaker', { previousState, newState, stats });
});

breaker.on('call-failure', ({ error, duration, state }) => {
  metrics.increment('circuit_breaker_failures_total', { name: 'payment-service' });
});

breaker.on('call-rejected', ({ reason }) => {
  // reason: 'circuit-open' | 'half-open-limit'
  metrics.increment('circuit_breaker_rejected_total', { name: 'payment-service', reason });
});
```

All events: `state-change`, `call-started`, `call-success`, `call-failure`,
`call-rejected`, `success`, `failure`, `manual-reset`, `forced-open`.

## CircuitBreakerManager — multiple downstream services

```ts
import { CircuitBreakerManager } from 'distributed-core';

const cbManager = new CircuitBreakerManager();

// Get-or-create breakers by name
const payBreaker = cbManager.getBreaker('payment-svc', { failureThreshold: 5 });
const mlBreaker  = cbManager.getBreaker('ml-inference', { timeout: 10_000 });

// Aggregate health across all breakers
const health = cbManager.getHealthCheck();
// → { 'payment-svc': { healthy: true, ... }, 'ml-inference': { healthy: false, ... } }

// Reset all (e.g. after a known outage is resolved)
cbManager.resetAll();

// Tear down on process exit
process.on('SIGTERM', () => cbManager.destroy());
```

`CircuitBreakerManager` forwards `state-change`, `call-failure`, and
`call-success` events with an added `name` field so a single listener tracks
all downstream services.

## Health-check integration

```ts
app.get('/healthz', (_req, res) => {
  const allHealth = cbManager.getHealthCheck();
  const degraded = Object.values(allHealth).some(h => !h.healthy);
  res.status(degraded ? 503 : 200).json({ status: degraded ? 'degraded' : 'ok', services: allHealth });
});
```

Wire `getFailureRate()` and `getStats()` (`failures`, `totalCalls`,
`timeSinceStateChange`) into `MetricsRegistry` to alert when a breaker
stays open longer than a threshold.

## Composition with retry

Place `CircuitBreaker` outside `RetryManager` so each retry attempt counts
against `failureThreshold` independently:

```ts
const breaker = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 10_000 });

return breaker.execute(() =>
  retryManager.execute(() => serviceClient.call(payload))
);
```

Placing the breaker *inside* `execute()` inverts this: the retry loop will
fast-fail as soon as the breaker opens, skipping remaining attempts.

## Operational notes

- **Manual override.** `breaker.forceOpen()` trips the breaker immediately
  (e.g. during a deployment). `breaker.reset()` closes it without waiting
  for `resetTimeout`.
- **Timer cleanup.** Call `destroy()` (or `cbManager.destroy()`) to clear
  the internal `resetTimeout` timer; otherwise Node's event loop stays alive.
  Timers are `unref()`'d so they don't block a clean exit if you forget.
- **Failure counter decay.** In CLOSED state, each successful call decrements
  the failure counter by 1 (`failures = Math.max(0, failures - 1)`), giving
  intermittent errors a sliding window rather than a permanent count.
- **No sliding window by default.** `failureThreshold` counts raw failures
  since last reset. For rate-based tripping, track `getFailureRate()`
  externally and call `forceOpen()` when the rate exceeds a threshold.
