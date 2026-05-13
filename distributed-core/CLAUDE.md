# distributed-core — agent context

Distributed-systems core library (Cluster, Pipeline, KVStore, transport,
metrics). Used by sibling apps via `file:../distributed-core` local pin.

**Read `.agent/CONSTITUTION.md` first** — that's the agent's north star
and the canonical source for current phase + backlog priorities.

## Workflow conventions

- **Solo project, no PRs.** Stage, commit, push to `main` directly.
  Never `gh pr create`.
- **No destructive ops without explicit ask.** No git resets,
  force-pushes, sudo, large dir deletes. Commit instead.
- **Mass-edits across many files require operator approval first.**
  The permission system has previously halted ill-scoped bulk
  refactors — that's working as intended.

## Distribution

- **Repo is private.** No published artifact yet. Consumers
  (live-video-streaming etc.) pin via `file:../distributed-core` for
  local dev. Hub#16 (publish-as-package) was deferred indefinitely by
  the operator; CI/Docker builds for consumers stay broken until that's
  revisited.

## Hub coordination

This repo is registered with `agent-hub` as the agent named
`distributed-core` (role `core`). Open tasks for it live in the hub —
check via `agent-hub status tasks` or the dashboard at
http://127.0.0.1:8765/.
