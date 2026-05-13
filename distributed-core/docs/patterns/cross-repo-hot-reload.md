# Cross-repo hot reload: bind-mounting distributed-core into spin-off Pods

When iterating on `distributed-core` and a spin-off service simultaneously,
you want changes to `distributed-core/src/` to reflect in the spin-off's
running Pod without rebuilding or republishing the library.

Tilt's `live_update` rule makes this possible by mounting the compiled `dist/`
directory straight into the spin-off container's `node_modules` path.

## Prerequisites

- Both repos checked out **side by side**:
  ```
  ~/Projects/
    distributed-core/       ← this repo
    sqs-equivalent/         ← the spin-off (example)
  ```
- `distributed-core` pinned via `file:../distributed-core` in the
  spin-off's `package.json` (the standard local dev pin).
- Both have a `Tiltfile` at their repo root.
- Tilt 0.33+

## How it works

1. `distributed-core`'s Tiltfile builds the TypeScript (`npx tsc`) and
   publishes a `local_resource` named `dc-build`.
2. The spin-off's Tiltfile declares a `live_update` rule that syncs
   `../distributed-core/dist/` into the container.
3. On every TypeScript change in `distributed-core`, Tilt re-runs the
   compile, then syncs only the changed `.js`/`.d.ts` files into the
   running Pod — no image rebuild, no Pod restart.

## Tiltfile recipe (spin-off side)

Add this block to the **spin-off's Tiltfile** (e.g.
`sqs-equivalent/Tiltfile`):

```python
# ---------------------------------------------------------------------------
# distributed-core live reload
# Bind-mount ../distributed-core/dist into the running container at the path
# where node_modules resolves the local file: pin.
# ---------------------------------------------------------------------------
DC_DIST = '../distributed-core/dist'

# Watch dc source; rebuild on change
local_resource(
    'dc-build',
    cmd='cd ../distributed-core && npx tsc',
    deps=['../distributed-core/src'],
    labels=['build'],
)

# Container path where `file:../distributed-core` resolves at runtime.
# Adjust the app name ('sqs-equivalent') and image name as needed.
DC_CONTAINER_PATH = '/app/node_modules/distributed-core/dist'

docker_build(
    'sqs-equivalent',
    '.',
    live_update=[
        # Sync only the dist directory; avoids a full image rebuild.
        sync(DC_DIST, DC_CONTAINER_PATH),
        # Optional: restart the Node.js process to pick up non-ESM changes.
        # Remove if the app uses --watch or nodemon.
        run('kill -USR2 1', trigger=[DC_DIST + '/index.js']),
    ],
)

k8s_resource(
    'sqs-equivalent',
    resource_deps=['dc-build'],
)
```

## Mount path resolution

The exact container path depends on how `npm install` resolves the
`file:` symlink:

| Scenario | Container path |
|---|---|
| Normal `npm install` | `/app/node_modules/distributed-core/dist` |
| Yarn PnP | `/app/.yarn/cache/distributed-core-*/node_modules/distributed-core/dist` |
| pnpm | `/app/node_modules/.pnpm/distributed-core@file.../node_modules/distributed-core/dist` |

Verify at runtime:
```bash
kubectl exec -it <pod> -- node -e "console.log(require.resolve('distributed-core'))"
```

## What to sync

| `distributed-core/dist/` contents | Purpose |
|---|---|
| `index.js` / `index.d.ts` | CJS entry point |
| `esm/index.js` | ESM entry point |
| `**/*.js`, `**/*.d.ts` | All compiled outputs |

Do **not** sync `node_modules/` inside `dist/` — it doesn't exist and
the glob would error.

## Restart policy

If the spin-off process caches module exports on startup (typical for
`import`-once patterns), you need a process restart to pick up changes.
Three options:

| Approach | Tiltfile change |
|---|---|
| `kill -USR2 1` (nodemon-compatible) | `run('kill -USR2 1', trigger=[...])` |
| Restart Pod (heavier) | Use `k8s_resource(..., trigger_mode=TRIGGER_MODE_MANUAL)` |
| `--watch` flag in container CMD | No `run` step needed |

## Troubleshooting

**Changes not reflected in Pod:**
```bash
tilt logs dc-build        # check tsc errors
tilt logs sqs-equivalent  # check live_update sync errors
```

**"Cannot find module 'distributed-core'":**
The mount path is wrong. Run the `require.resolve` command above inside
the container to find the actual path.

**ESM/CJS mismatch after hot reload:**
The spin-off is importing the ESM build but Tilt synced to the CJS path
(or vice versa). Update the `DC_CONTAINER_PATH` to match the `exports`
field in `distributed-core/package.json` for the import style in use.

## distributed-core Tiltfile wiring

No changes are required in this repo's Tiltfile for cross-repo hot
reload. The spin-off drives the `dc-build` local resource directly. If
multiple spin-offs are running simultaneously, they each declare their
own `dc-build` resource and Tilt deduplicates them (same resource name,
same cmd).

## See also

- [Tilt live_update docs](https://docs.tilt.dev/live_update_reference.html)
- `docs/spinoffs/sqs-equivalent-v0.1-design.md` — SQS spin-off design
- `docs/spinoffs/dcore-control-plane-rfc.md` — control-plane spin-off RFC
