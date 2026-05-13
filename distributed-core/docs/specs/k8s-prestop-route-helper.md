# Design spec — `Cluster.installK8sPreStopRoute(httpAdapter)`

**Status: DEFERRED** — do not implement until a consumer explicitly requests this.
The existing recipe in `docs/patterns/k8s-prestop-drain.md` is sufficient for
current consumers who integrate the drain logic themselves.

**Pull signal:** when a second consumer asks for a one-liner preStop mount, or
when the helper would eliminate >20 lines of boilerplate in ≥2 repos, promote
this spec to a tracked implementation task.

---

## Problem

Every distributed-core consumer that runs as a K8s Pod must wire a `preStop`
handler to drain in-flight work before `SIGTERM`. Today consumers do this
manually by following `docs/patterns/k8s-prestop-drain.md`. The pattern is
correct but requires ~15–25 lines of plumbing per repo.

## Proposed API

```typescript
// Cluster facade method (opt-in, no breaking change)
cluster.installK8sPreStopRoute(httpAdapter: HttpAdapter, options?: PreStopOptions): void;

interface PreStopOptions {
  /**
   * HTTP path the preStop probe will GET.
   * Default: "/admin/drain"
   */
  path?: string;

  /**
   * Max milliseconds to wait for in-flight work to drain.
   * Should be < terminationGracePeriodSeconds * 0.8.
   * Default: 25_000
   */
  drainTimeoutMs?: number;

  /**
   * Called after drain completes (or times out).
   * Use to flush telemetry, close DB connections, etc.
   */
  onDrained?: () => Promise<void>;
}
```

### Runtime behaviour

1. Mounts a `GET <path>` route on the supplied `httpAdapter`.
2. When the route is hit (by K8s preStop exec or httpGet lifecycle hook):
   a. Calls `cluster.pause()` to stop accepting new work.
   b. Awaits `cluster.drain({ timeoutMs: drainTimeoutMs })`.
   c. Calls `onDrained?.()` if provided.
   d. Returns `HTTP 200 OK` (K8s ignores response body; 200 signals success).
3. Handles concurrent calls idempotently — second call returns 200 immediately.

### Kubernetes wiring

```yaml
lifecycle:
  preStop:
    httpGet:
      path: /admin/drain
      port: 8080
      # httpGet preStop is more reliable than exec because it:
      # - Participates in the Pod's termination grace period
      # - Does not require /bin/sh in the container image
      # - Returns a status code K8s can log
```

## Why DEFERRED

- The existing docs/patterns/k8s-prestop-drain.md recipe is 25 lines that
  consumers copy once and rarely touch.
- Adding a method to the Cluster facade increases the public API surface.
  The HttpAdapter abstraction is already stable but this would bind the Cluster
  type to it more tightly.
- No consumer has asked for this yet. Build it when pulled, not speculatively.

## Implementation notes (for when this lands)

- `Cluster.pause()` and `Cluster.drain()` already exist; the helper is thin
  wrapper logic.
- The HttpAdapter interface already supports route mounting (used by the
  existing preStop recipe); no new interface changes needed.
- Add a `test/unit/cluster/ClusterPreStopRoute.test.ts` — mock HttpAdapter,
  verify drain is called, verify 200 response.
- Wire into `Cluster.ts` behind a feature flag or as a standalone utility
  function to avoid coupling Cluster to HttpAdapter in the constructor.

## See also

- `docs/patterns/k8s-prestop-drain.md` — current consumer-side recipe
- `src/cluster/Cluster.ts` — `pause()`, `drain()` methods
