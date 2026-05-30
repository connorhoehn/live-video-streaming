# SFU manifest drift: `k8s/sfu.yaml` vs `k8s/base/sfu.yaml`

Audit date: 2026-05-12. **Fully resolved 2026-05-30** (hub#1000) — see
"Final resolution" section at the bottom. Items 4 / 5 / 7 merged into
`k8s/base/sfu.yaml` on 2026-05-12; the remaining drifts (1 / 2 / 3 / 6 /
8 / 9 / 10) closed by deleting `k8s/sfu.yaml` and pointing the Tiltfile
at `k8s/overlays/local/`. Tracked here for historical context only —
no open follow-ups.

Background: `k8s/sfu.yaml` is the flat manifest loaded by `Tiltfile`
(line 108). `k8s/base/sfu.yaml` is the kustomize base loaded by every
overlay (ec2, dcore). They are supposed to converge but have drifted as
features landed in Tilt-land and never made it into the base.

Canonical convention: **the base is the source of truth for prod.** The
flat manifest should be a thin local-dev overlay on top of it, OR be
deleted entirely in favor of `kubectl apply -k k8s/overlays/local/`.

## Drift table

| # | Field | `k8s/sfu.yaml` (flat / Tilt) | `k8s/base/sfu.yaml` (kustomize) | Correct for prod | Difficulty | Notes |
|---|---|---|---|---|---|---|
| 1 | `metadata.labels.managed-by` | `tilt` | _absent_ | base (no label) | trivial | Tilt sets this so the Tiltfile guard at line 13-16 can detect "is this our deployment?". Production should not carry a `managed-by=tilt` label. Move to a local overlay. |
| 2 | `spec.replicas` | `1` | `3` | base (`3`) | medium | The dcore flip needs ≥3 for Raft quorum (validate-dcore-mode.sh asserts this). Tilt runs 1 for dev cost. A local overlay should override down to 1 instead of the base sitting at the wrong value. |
| 3 | `spec.template.spec.containers[0].image` | `live-streaming/sfu:v19` | `live-streaming/sfu` (no tag) | base (no tag, let the registry/overlay pin) | trivial | The `:v19` pin is a Tilt build artifact. Production overlays should set their own immutable tag. |
| 4 | Env `HOST` | `fieldRef: status.podIP` | _absent_ | flat (HOST is read in `src/app.js:84`) | trivial | `HOST` is consumed by `app.js` config loader. Without it the fallback is `'localhost'` which is wrong in-cluster. base must include it. |
| 5 | Env `ENABLE_UDP=true` | present | _absent_ | flat (mediasoup defaults differ) | trivial | Without this, the WebRtcServer may skip UDP listeners on some kernels. base must include it. |
| 6 | Env `REDIS_URL` | `redis://redis.live-streaming.svc.cluster.local:6377` (FQDN) | `redis://redis:6377` (short name) | base (short name) | trivial | Short name is namespace-scoped DNS — works because both pods share the namespace. FQDN is also valid. Cosmetic; pick the shorter form. |
| 7 | volumeMount `jwt-keys` (`/etc/jwt-keys`) + volume backed by Secret `jwt-keys` (optional) | present | _absent_ | flat (load-bearing) | medium | The comment at `k8s/sfu.yaml:131-137` explains: without the shared RS256 keypair, the headless Service round-robins requests across pods that each generated ephemeral keypairs on boot, causing intermittent 403s on WHIP/WHEP. base MUST include this volume/volumeMount with `optional: true` to preserve the legacy ephemeral-keys fallback. This is the highest-impact drift item. |
| 8 | Inline doc comments (replicas guard, MEDIASOUP_ANNOUNCED_IP rationale, jwt-keys explanation, HLS_LADDER example, TURN config notes) | present, extensive | mostly absent or compressed | flat has more context; keep both. | trivial | Comment-only drift. Merge the richer flat-manifest comments into base as part of the unification. |
| 9 | terminationGracePeriodSeconds comment block | extended ("10s was barely enough...") | compressed ("See note in k8s/sfu.yaml...") | base's comment references a sibling that may go away — flat is more durable | trivial | When the base absorbs the flat manifest, copy the verbose comment over. |
| 10 | livenessProbe comment | "/api/health NOW exercises every worker" (forward-looking) | "/api/health probes every worker" (descriptive) | base | trivial | Cosmetic. |

## Severity ranking (what would break post-unification if missed)

1. **Drift #7 — `jwt-keys` Secret mount missing in base.** This is the
   only drift item where the base is genuinely broken for multi-replica
   deployments. Any overlay that bases on `k8s/base/` and runs ≥2 pods
   without the Secret will see intermittent 403s on WHIP/WHEP as soon as
   the headless Service round-robins a token across pods. Fix priority:
   highest.
2. **Drift #4 — `HOST` env missing in base.** `src/app.js:84` falls back
   to `'localhost'` which breaks any code path that publishes this value
   downstream (mostly observability + cluster registration). The mesh
   stack also leans on `MESH_HOST`/`POD_IP` for the actual addressing,
   so this may be cosmetic in practice — but worth checking before the
   unification.
3. **Drift #5 — `ENABLE_UDP=true` missing in base.** Without this, ICE
   may end up TCP-only on pod boot on some kernels. Verify against the
   sfu mediasoup config defaults; if mediasoup defaults to UDP on,
   downgrade this to "cosmetic." If it doesn't, treat as load-bearing.

## Resolution plan (out of scope for this audit — feeds the follow-up)

The unification PR should:

1. Move `jwt-keys` volume + volumeMount into `k8s/base/sfu.yaml` with
   `optional: true` (preserves the ephemeral-keys fallback).
2. Add `HOST` and `ENABLE_UDP=true` env entries to the base.
3. Remove the `:v19` image tag from the flat manifest (let Tilt's
   `docker_build_with_restart` provide the tag).
4. Create a `k8s/overlays/local/` overlay that:
   - Sets `replicas: 1`.
   - Sets `metadata.labels.managed-by: tilt` (so the Tiltfile guard
     still works).
   - Wires the local-dev MEDIASOUP_ANNOUNCED_IP / coturn config that
     differs from cloud (already partially there per the
     `k8s/overlays/ec2/` symmetry).
5. Update `Tiltfile` to `k8s_yaml(kustomize('k8s/overlays/local'))` and
   delete `k8s/sfu.yaml` (plus the other flat manifests that have base
   equivalents).
6. Regression-check with `validate-cross-pod-watch.sh` and
   `validate-dcore-mode.sh` against both the legacy flat-manifest path
   (pre-PR) and the kustomized local overlay (post-PR).

## Resolution (2026-05-12, this session)

Shipped:

- **Drift #4 (`HOST`)** — added to `k8s/base/sfu.yaml`.
- **Drift #5 (`ENABLE_UDP=true`)** — added to `k8s/base/sfu.yaml`.
- **Drift #7 (`jwt-keys` volume + volumeMount with `optional: true`)** —
  added to `k8s/base/sfu.yaml`. The base is now safe for multi-replica
  deployments; ephemeral-keys fallback is preserved via `optional: true`.
- **`k8s/overlays/local/` created** with a JSON Patch that sets
  `replicas: 1` and `metadata.labels.managed-by: tilt`. The Tiltfile guard
  at line 13-16 still works because the deployed manifest still carries
  the label. `kubectl apply -k k8s/overlays/local/` produces a cluster
  equivalent to the current `kubectl apply -f k8s/sfu.yaml` flow.
- **Dcore overlay JSON Patch comment** updated to reflect the reduced
  drift surface.

Not shipped (deferred):

- _(empty — all deferred items closed in the 2026-05-21 → 2026-05-30
  follow-up; see "Final resolution" below.)_

## Final resolution (2026-05-30, hub#1000)

All originally-deferred drift items are closed. `k8s/sfu.yaml` no longer
exists in tree; `k8s/overlays/local/` is the single Tilt entry-point.

- **Drift #1 / #2 / #3 (label, replicas, image tag)** — flat manifest
  `k8s/sfu.yaml` deleted (commit 278a75c). `Tiltfile:109` now reads
  `k8s_yaml(kustomize('k8s/overlays/local'))`. The local overlay's
  JSON Patch (`k8s/overlays/local/sfu-local-patch.yaml`) carries the
  `managed-by: tilt` label so the Tiltfile guard at line 13-16 still
  recognizes the deployment as its own. Tilt's
  `docker_build_with_restart` supplies the image tag; the base no
  longer pins one.
- **Drift #6 (REDIS_URL)** — base settled on the short-form
  `redis://redis:6377` (`k8s/base/sfu.yaml:135-136`). No overlay
  overrides it, so the FQDN form is gone from the tree.
- **Drift #8 / #9 / #10 (comment-only)** — the rich inline rationale
  (replicas guard at lines 23-29, terminationGracePeriodSeconds budget
  breakdown at lines 39-55, MEDIASOUP_ANNOUNCED_IP_TCP note at lines
  110-117, jwt-keys ephemeral-fallback explanation at lines 159-169,
  livenessProbe rationale at lines 197-200) is now in
  `k8s/base/sfu.yaml`. The local overlay also documents the
  intentional `replicas: 3` no-op replace + the host-loopback ICE-TCP
  routing rationale.

Re-validated 2026-05-30:

- `kubectl kustomize k8s/overlays/local/` → clean build, no errors.
- `kubectl kustomize k8s/overlays/ec2/` → clean build, no errors.
- `Tiltfile:109` → `k8s_yaml(kustomize('k8s/overlays/local'))`.
- `k8s/sfu.yaml` → does not exist.

NOTE: A `hack/dev-up.sh` end-to-end smoke (the original resolution
plan's step 6 regression-check via `validate-cross-pod-watch.sh` +
`validate-dcore-mode.sh`) requires a live Colima / k3d cluster + Tilt
runtime, which is out of scope for the doc-cutover commit. Those
validators should run on the operator's next `dev-up` cycle; a failure
there would land as a follow-up hub task, not a regression on this
audit.

Validated:

- `kubectl kustomize k8s/base/` succeeds; built manifest contains HOST,
  ENABLE_UDP, jwt-keys.
- `kubectl kustomize k8s/overlays/ec2/` succeeds.
- `kubectl kustomize k8s/overlays/local/` succeeds with `replicas: 1` and
  `managed-by: tilt` label on the SFU StatefulSet.
- NOTE: `k8s/overlays/dcore/` was deleted on 2026-05-21 — USE_DISTRIBUTED_CORE
  is gone; the `k8s/base/` overlay is the production-shaped deployment.

The dcore overlay's strategic-merge-vs-JSON-Patch concern is now reduced
to "deployed StatefulSet was created from the flat manifest with the
Tilt-only fields (label, replicas=1, image tag) which the overlay's base
manifest doesn't carry." All of those are mutable spec fields, so a
`kubectl apply -k k8s/overlays/dcore/` against a flat-deployed cluster
will simply update them — no `Forbidden` errors.
