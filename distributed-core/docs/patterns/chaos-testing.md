# Chaos Testing — ChaosInjector + DiagnosticTool

Use `ChaosInjector` to simulate distributed-systems faults in integration
tests, and `DiagnosticTool` to assert health degradation and recovery. Both
are exported from the main package and designed to be safe in CI (rate-limited,
auto-cleaned on SIGTERM).

## When to use

| Goal | Tool |
|---|---|
| Verify retry logic under transient errors | `injectNetworkLatency` / `injectPacketLoss` |
| Test leader failover | `injectNodeCrash` |
| Test consumer group rebalance under partition | `injectNetworkPartition` |
| Assert health endpoint reflects degraded state | `DiagnosticTool.checkSystemHealth` |
| Validate graceful shutdown clears faults | `clearAllFaults` + SIGTERM handler |

## ChaosInjector — fault types

`ChaosInjector` tracks **active scenarios** in a `Map<type, ChaosScenario>`.
Injecting the same type twice is an in-place update, not a second scenario.

```ts
import { ChaosInjector } from 'distributed-core';

const chaos = new ChaosInjector({
  defaultFailureRate: 0.05,       // used by custom scenarios
  maxConcurrentFaults: 3,         // hard cap on simultaneous faults (default ∞)
  maxFaultsPerMinute: 20,         // token-bucket rate cap (default ∞)
  installSignalHandlers: true,    // auto-clearAllFaults on SIGINT/SIGTERM
});

chaos.start(); // arms the injector; idempotent
```

### Network faults

```ts
// Simulate cross-AZ latency (ms; ±20% jitter added automatically)
await chaos.injectNetworkLatency(150);

// Drop 10% of packets at random
await chaos.injectPacketLoss(0.1);

// Isolate two nodes from the rest of the cluster
await chaos.injectNetworkPartition(['node-a', 'node-b']);
```

### Node faults

```ts
// Mark a node as crashed (membership table stops updating for nodeId)
await chaos.injectNodeCrash('node-a');

// Resource pressure (values 0–1)
await chaos.injectMemoryPressure('node-a', 0.85);
await chaos.injectCpuStress('node-a', 0.9);
```

### Message-layer faults

```ts
await chaos.injectMessageDrop(0.05);          // 5% drop rate
await chaos.injectMessageCorruption(0.02);    // 2% corruption rate
await chaos.injectMessageDuplication(0.03);   // 3% duplication rate
```

### Custom scenarios via `startScenario`

If you need a named scenario not in the above list, use `startScenario` only
after adding the type to the allowlist first — unknown types throw.

```ts
// Lower-level: named by one of the 9 built-in type strings
await chaos.startScenario('message-drop', { dropRate: 0.1 });
await chaos.stopScenario('message-drop');
```

## Safety controls

### Concurrent fault cap

When `maxConcurrentFaults` is set and the active-scenario count hits the
ceiling, new faults are **dropped** (not thrown) and `'fault-dropped'` is
emitted:

```ts
chaos.on('fault-dropped', ({ type, reason }) => {
  console.warn(`fault ${type} dropped: ${reason}`);
  // reason: 'concurrent-limit' | 'rate-limit'
});
```

### Rate limiter

`maxFaultsPerMinute` wires a token-bucket `RateLimiter` internally. Re-injecting
an already-active scenario (in-place update) does **not** consume budget.

### Signal-handler cleanup

When `installSignalHandlers: true` (default), `start()` registers SIGINT/SIGTERM
handlers that call `clearAllFaults()` before the process exits, ensuring no
fault state leaks across test runs. Pass `false` when your test runner owns
signal handling.

```ts
chaos.on('shutdown-cleanup', ({ signal }) => {
  console.log(`faults cleared on ${signal}`);
});
```

## Fault lifecycle events

| Event | Payload |
|---|---|
| `scenario-started` | `{ type, parameters, timestamp }` |
| `scenario-stopped` | `{ type, timestamp }` |
| `fault-dropped` | `{ type, parameters, reason, timestamp }` |
| `shutdown-cleanup` | `{ signal, timestamp }` |

## Transport integration

`ChaosInjector` exposes read-only helpers so your transport layer can
implement the faults without coupling to the scenario internals:

```ts
// In your send path:
if (chaos.shouldInterceptMessage()) {
  if (chaos.shouldDropMessage()) return;          // drop

  if (chaos.shouldDelayMessage()) {
    const delayMs = chaos.calculateMessageDelay(); // base ± 20% jitter
    await sleep(delayMs);
  }
}
// proceed with actual send
```

## DiagnosticTool — custom health checks

`DiagnosticTool` runs registered health checks and rolls them up into a
`SystemHealthReport`. Wire it alongside `ChaosInjector` to assert that
injected faults propagate to the health surface.

```ts
import { DiagnosticTool } from 'distributed-core';

const diag = new DiagnosticTool({ enablePerformanceMetrics: false });

// Register a custom check (e.g. your cluster coordinator's liveness)
diag.registerHealthCheck({
  name: 'coordinator-alive',
  check: async () => {
    const alive = await myCoordinator.ping();
    return alive
      ? { status: 'healthy' }
      : { status: 'unhealthy', message: 'coordinator not responding' };
  },
});

await diag.start();

const report = await diag.checkSystemHealth();
// report.status: 'healthy' | 'degraded' | 'unhealthy'
// report.checks['coordinator-alive'].status

// Export for CI artifact
const json = await diag.exportReport('json');
```

## Vitest resilience test pattern

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ChaosInjector, DiagnosticTool } from 'distributed-core';

describe('pipeline retry under latency', () => {
  let chaos: ChaosInjector;
  let diag: DiagnosticTool;

  beforeEach(async () => {
    chaos = new ChaosInjector({
      maxConcurrentFaults: 2,
      installSignalHandlers: false, // test runner owns signals
    });
    chaos.start();

    diag = new DiagnosticTool({ enablePerformanceMetrics: false });
    diag.registerHealthCheck({
      name: 'pipeline-healthy',
      check: async () => ({ status: chaos.isActive() ? 'degraded' : 'healthy' }),
    });
    await diag.start();
  });

  afterEach(async () => {
    await chaos.stopAll();
    chaos.stop();
    await diag.stop();
  });

  it('retries succeed after latency clears', async () => {
    // Inject
    await chaos.injectNetworkLatency(200);
    expect(chaos.isActive()).toBe(true);

    // Assert health reflects degraded state
    const degraded = await diag.checkSystemHealth();
    expect(degraded.checks['pipeline-healthy'].status).toBe('degraded');

    // Your pipeline should still complete (retry loop absorbs the latency)
    const result = await myPipeline.run({ timeout: 2_000 });
    expect(result.status).toBe('success');

    // Clear fault and verify recovery
    await chaos.stopAll();
    const recovered = await diag.checkSystemHealth();
    expect(recovered.status).toBe('healthy');
  });

  it('respects concurrent fault cap', async () => {
    const drops: string[] = [];
    chaos.on('fault-dropped', ({ type }) => drops.push(type));

    // cap is 2; third injection should be dropped
    await chaos.injectNetworkLatency(50);
    await chaos.injectPacketLoss(0.1);
    await chaos.injectMessageDrop(0.05); // dropped

    expect(chaos.getActiveScenarios()).toHaveLength(2);
    expect(drops).toContain('message-drop');
  });
});
```

## Operational notes

- **`stopAll()` vs `clearAllFaults()`** — identical behavior; `clearAllFaults`
  is the semantically clearer alias used by the SIGTERM cleanup path.
- **Re-injection is safe** — calling `injectNetworkLatency(300)` when
  `network-latency` is already active updates the parameter in-place without
  consuming budget.
- **Inspection** — `chaos.getActiveScenarios()` returns the active type strings;
  `chaos.getStatistics()` returns total started, active count, and dropped count.
