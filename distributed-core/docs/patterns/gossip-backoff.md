# Gossip Backoff

`GossipBackoff` tracks per-peer failure counts and computes exponential backoff
delays for gossip retry loops. It is used internally by the gossip transport
layer but is also exported for use in any custom peer-to-peer retry logic.

## When to use

| Scenario | Guidance |
|---|---|
| Custom gossip transport that retries failed sends | `recordFailure` on send error; `getDelay` before next attempt |
| Thundering-herd prevention after partition heal | Enable `jitter: true` (default) so nodes don't retry simultaneously |
| Debug how many times a peer has failed | `getFailureCount(peerId)` |
| Clear state after a peer is confirmed alive | `recordSuccess(peerId)` or `reset(peerId)` |

## Construction

```ts
import { GossipBackoff } from 'distributed-core';
import type { GossipBackoffConfig } from 'distributed-core';

const backoff = new GossipBackoff({
  baseDelayMs: 100,     // default — delay before first retry
  maxDelayMs: 30_000,   // default — delay cap
  multiplier: 2,        // default — exponential growth per failure
  jitter: true,         // default — random in [delay/2, delay] to spread retries
});

// All fields are optional; unset fields use defaults
const backoff = new GossipBackoff();
```

## Recording outcomes

```ts
// Peer delivery succeeded — resets backoff to zero
backoff.recordSuccess('node-2');

// Peer delivery failed — increments failure counter
backoff.recordFailure('node-2');

// How many consecutive failures have been recorded?
const count = backoff.getFailureCount('node-2');  // number (0 if none)
```

## Computing delay

```ts
// How long to wait before retrying node-2?
const delayMs = backoff.getDelay('node-2');
// 0        → no failures recorded
// >0       → exponential backoff in ms (with optional jitter)

// Use in a retry loop:
async function sendWithBackoff(peerId: string, message: Message): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const delay = backoff.getDelay(peerId);
    if (delay > 0) await sleep(delay);

    try {
      await transport.send(message, peer);
      backoff.recordSuccess(peerId);
      return;
    } catch {
      backoff.recordFailure(peerId);
    }
  }
}
```

### Delay formula

```
delay = min(baseDelayMs × multiplier^(failures - 1), maxDelayMs)
```

With `jitter: true` (default):

```
delay = uniform_random(delay / 2, delay)
```

| Failure count | Base delay (defaults) | With jitter range |
|---|---|---|
| 1 | 100 ms | 50–100 ms |
| 2 | 200 ms | 100–200 ms |
| 3 | 400 ms | 200–400 ms |
| 5 | 1 600 ms | 800–1600 ms |
| 9 | 25 600 ms | 12 800–25 600 ms |
| 10+ | 30 000 ms (capped) | 15 000–30 000 ms |

## Resetting state

```ts
// Reset a single peer (same effect as recordSuccess, but no delivery implied)
backoff.reset('node-2');

// Reset all tracked peers at once (e.g. after a cluster-wide partition heal)
backoff.resetAll();
```

## Operational notes

- **State is in-memory only.** Failure counts are lost on restart. `GossipBackoff`
  is designed for short-lived retry decisions, not durable circuit-breaking.
- **`getDelay` is pure and deterministic (except for jitter randomness).** It
  does not modify state. Call it as many times as needed before deciding to retry.
- **Jitter is uniform, not full.** The sampled range is `[delay/2, delay]`, not
  `[0, delay]`. This prevents the pathological case where many nodes delay to
  near-zero simultaneously while still spreading retries.
- **Failure counts are per-instance.** Two `GossipBackoff` instances do not
  share state. Use one instance per gossip transport / retry context.
