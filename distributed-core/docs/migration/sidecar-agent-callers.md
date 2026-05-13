# SidecarAgent caller inventory

**Hub task:** hub#1525  
**Date:** 2026-05-06  
**Scope:** Grep of `src/`, `test/`, `examples/` for every reference to `SidecarAgent`,
`SidecarConfig`, and the `dcore agent-sidecar` CLI command.

---

## Summary

| Location | Reference type | Migration path | Priority |
|----------|---------------|----------------|----------|
| `src/controlplane/agent/SidecarAgent.ts` | Definition | Deleted in R7 after deprecation cycle | —  |
| `src/controlplane/index.ts` | Re-export | Remove re-export when file is deleted (hub#1637→1639) | R7 |
| `src/cli/commands/agent-sidecar.ts` | CLI surface: `new SidecarAgent(...)` | Delete CLI command after R7 Pod spec ships (hub#1638–1639) | R7 |
| `src/cli/index.ts` | CLI command registration: `import agentCommand` | Remove import alongside CLI file deletion | R7 |
| `test/e2e/controlplane/ControlPlaneLifecycle.e2e.test.ts` | E2e test: `new SidecarAgent(...)` | Delete test block or replace with kubelet smoke test | R7 |

No references found in `examples/`.

---

## Detailed call sites

### `src/cli/commands/agent-sidecar.ts` (line 4, 24)

```typescript
import { SidecarAgent } from '../../controlplane/agent/SidecarAgent';
// line 24:
const agent = new SidecarAgent({ ... });
```

This is the `dcore agent-sidecar` CLI entry point. It is the **only runtime
caller** of `SidecarAgent` outside of tests.

**Migration:** Replace with K8s init container / sidecar container pattern.
Document the before/after in a handoff doc (hub#1638). Delete this file when
hub#1639 executes.

### `src/cli/index.ts` (line 25)

```typescript
import { agentCommand } from './commands/agent-sidecar';
```

Registers the `agent-sidecar` CLI subcommand. Deleted alongside the command
file (hub#1639).

### `test/e2e/controlplane/ControlPlaneLifecycle.e2e.test.ts` (lines 5, 374, 376)

```typescript
import { SidecarAgent } from '../../../src/controlplane/agent/SidecarAgent';
// line 374: describe('SidecarAgent Integration', () => {
// line 376:   const sidecar = new SidecarAgent({ ... });
```

E2e test that starts a real SidecarAgent and exercises the control plane
lifecycle. Belongs to the accepted-gap category once R7 ships: the equivalent
test becomes a Pod readiness check via kubectl, not a TS unit test.

**Migration:** Mark `describe('SidecarAgent Integration', ...)` as
`describe.skip(...)` with `// accept-gap: replaced by R7 kubelet smoke test`
when hub#1637 (deprecation) lands. Delete the block when hub#1639 executes.

---

## No external consumer references

`SidecarAgent` / `SidecarConfig` are NOT re-exported from `src/index.ts` —
they are only accessible via `src/controlplane/index.ts`, which is the internal
controlplane barrel. No external consumer (`websocket-gateway`,
`live-video-streaming`) can import them.

The two internal consumers (`src/cli/commands/agent-sidecar.ts` and the e2e
test) are the full migration surface.
