# Structured log schema: `dc_log`

All distributed-core components (operator, node, dashboard backend) emit newline-delimited JSON
to **stdout**. Each line is one log entry conforming to the `dc_log` schema below.

---

## Field set

| Field | Type | Required | Description |
|---|---|---|---|
| `ts` | ISO 8601 string | ✓ | UTC timestamp — `2026-05-06T04:00:00.000Z` |
| `level` | `debug\|info\|warn\|error` | ✓ | Severity |
| `component` | string | ✓ | Emitting subsystem — see Component values below |
| `msg` | string | ✓ | Human-readable message |
| `node_id` | string | — | Cluster node identifier (node logs only) |
| `trace_id` | string | — | Distributed trace ID (hex string, optional) |
| `attrs` | object | — | Arbitrary key-value annotations (strings, numbers, booleans) |

### Component values

| Value | Emitter |
|---|---|
| `operator` | K8s operator (reconcile loops) |
| `node` | Cluster node process |
| `dashboard` | Dashboard backend server |
| `runbook` | RunbookEngine step execution |
| `webhook` | Admission webhook handler |

---

## Example entries

```json
{"ts":"2026-05-06T04:00:01.123Z","level":"info","component":"operator","msg":"Reconcile started","attrs":{"kind":"Workload","name":"stream-processor","namespace":"dcore-system"}}
{"ts":"2026-05-06T04:00:01.250Z","level":"info","component":"operator","msg":"Reconcile complete","attrs":{"kind":"Workload","name":"stream-processor","duration_ms":127}}
{"ts":"2026-05-06T04:00:03.001Z","level":"warn","component":"node","node_id":"node-abc123","msg":"Leader election retry","attrs":{"attempt":2,"backoff_ms":5000}}
{"ts":"2026-05-06T04:01:00.000Z","level":"error","component":"runbook","msg":"Step failed","attrs":{"runbook":"incident-response","step":"scale-up","error":"timeout after 30s"}}
```

---

## Implementation notes

**Operator**: use `src/cli/logger.ts::CLILogger` with `format: 'json'` and `output: process.stdout`.

The standard logger fields map as follows:
```typescript
// dc_log field → CLILogger field
// ts          → formatJson: new Date().toISOString()
// level       → level
// component   → data.component (pass as attrs)
// msg         → msg
// node_id     → data.node_id (pass as attrs)
// trace_id    → data.trace_id (pass as attrs)
// attrs       → spread into data
```

**Environment variable**: `LOG_FORMAT=json` enables JSON output; `LOG_FORMAT=text` (default for local dev) emits the human-readable format.

**Do not**: write to log files — pods log to stdout; the cluster log stack handles aggregation and rotation.

---

## Log aggregation

Deployed clusters forward stdout via Fluent Bit or Vector.
See docs/observability/audit-log-shipping.md for the Alertmanager/audit integration path.

A Loki label set example:
```
{namespace="dcore-system", pod=~"dcore-operator-.*", level=~"warn|error"}
```
