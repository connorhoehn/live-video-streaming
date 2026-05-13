# management-agent — Cluster Monitoring and Chaos Injection

This example shows a management agent that monitors a distributed cluster and
optionally injects chaos scenarios. It collects point-in-time snapshots of node
health, system diagnostics, and performance metrics, then renders them as a
human-readable text dashboard. A `ChaosInjector` can simulate network latency
and partitions to observe cluster behaviour under fault conditions.

## How to run

```bash
cd examples/management-agent
npm install
npm test                      # run unit tests
npx ts-node src/index.ts      # run the example
```

## What it demonstrates

| Primitive | Usage |
|---|---|
| `Node` | Creates a 3-node cluster with leader/follower roles |
| `DiagnosticTool` | System-level health checks and performance metric collection |
| `MetricsTracker` | Unified metric collection with alerts and trend tracking |
| `ChaosInjector` | Injects network latency and partition scenarios for resilience testing |
| `getClusterHealth` / `getMemberCount` | Node introspection APIs used to build cluster snapshots |
| Dashboard rendering | Formats snapshots into a structured text dashboard |
