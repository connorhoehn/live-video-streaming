# ARCHIVED: Runbook: Flipping `USE_DISTRIBUTED_CORE=true`

> **This runbook is archived.** The `USE_DISTRIBUTED_CORE` flag was
> removed on 2026-05-21 (commit `11a2fbb`). distributed-core is now
> the only coordination mode — there is nothing to flip. All previously
> dormant features (RecordingGc, ChannelReaper singleton, PipePullHandler,
> ChannelOwnershipRouter) are always active.

Historical context: This runbook described the one-time procedure for
switching a production cluster from "legacy coordinator" to "distributed-
core" mode. The flag was a migration gate introduced while the dcore code
paths were being developed. Once all 8 IVS-parity gaps shipped, the
legacy coordinator was deleted and the flag removed.

If you need to understand what this flip *did*, see the commit history
around `11a2fbb` and the findings log at
`.agent/DCORE-FLIP-FINDINGS-2026-05-12.md`.
