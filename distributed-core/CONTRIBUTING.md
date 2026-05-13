# Contributing to distributed-core

## Workflow

- Solo project, no PRs — commit and push to `main` directly.
- One logical change per commit. Conventional messages; cite hub task id in the
  body (`Refs hub#<id>`).
- Run `npm test` and `npx tsc --noEmit` before pushing. Push only when both pass.

## Releases and handoffs

### Tagging a release

1. Bump `package.json` version.
2. Update `CHANGELOG.md`.
3. Commit, then `git tag -a vX.Y.Z -m "vX.Y.Z"` and `git push origin vX.Y.Z`.
4. Send a handoff to every affected consumer (see "CRD trigger rule" below).

### CRD trigger rule

**Every CRD release in the `core.distributed.dev` API group triggers a
`create_handoff` to each agent whose consumer depends on the changed surface.**

A "CRD release" is any commit that:

- Adds, renames, or removes a type from `src/index.ts`, **or**
- Cuts a new annotated version tag (`vX.Y.Z`), **or**
- Changes an inter-repo contract (envelope shape, metric prefix, fencing token
  derivation — see `CONSTITUTION.md` → Cross-repo contracts).

When this rule fires:

```
create_handoff(
  to_agent  = "<consumer-agent-name>",   // websocket-gateway, live-video-streaming, etc.
  summary   = "distributed-core vX.Y.Z released — <what changed>",
  detail    = "<migration steps if breaking, or 'no action required' if additive>",
)
```

Do **not** broadcast to a fake "all" agent. Send individual handoffs to each
real consumer listed in `CONSTITUTION.md → Affected consumers`.

## Control-plane removal track

`src/controlplane/**` is internal scaffolding scheduled for deletion once the
K8s-native spin-off lands (hub k8s-cleanup R1–R10). Do not add new features
there. See `CONSTITUTION.md → Control-plane removal track` for the full carve-out
rules.

## Anti-patterns to avoid

- Do not `import` from `src/controlplane/` outside of `src/controlplane/` or
  `src/cli/`. This is enforced by ESLint.
- Do not add exported symbols without a consumer pull signal.
- Do not skip hooks (`--no-verify`) or force-push shared branches.
