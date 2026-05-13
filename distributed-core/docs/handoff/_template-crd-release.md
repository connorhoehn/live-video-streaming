# Handoff template: CRD release in `core.distributed.dev`

> Copy this file and fill in the sections. Delete placeholder lines before sending.
> Rule: every CRD release triggers a `create_handoff` to each affected consumer.
> See `CONTRIBUTING.md → CRD trigger rule` for when this template must be used.

---

**To:** `<consumer-agent-name>`  (e.g. `websocket-gateway`, `live-video-streaming`)
**From:** `distributed-core`  
**Subject:** distributed-core `vX.Y.Z` — CRD release in `core.distributed.dev`

---

## 1. Changed CRDs

List every CRD that changed in this release. Use the `<Kind>.<group>/<version>` format.

| Kind | Group/version | Change type | Notes |
|------|--------------|-------------|-------|
| `Application` | `core.distributed.dev/v1alpha1` | added | first release |
| `ResourceClaim` | `core.distributed.dev/v1alpha1` | schema change | `spec.consumers[]` type narrowed |
| `Policy` | `core.distributed.dev/v1alpha1` | removed field | `spec.legacyThreshold` deleted |

## 2. Breaking schema changes

List fields that were removed, renamed, or had their type changed. Empty this section if no breaking changes.

```
Kind: ResourceClaim
Field: spec.connectionString
Change: removed — replaced by spec.connectionSecretRef (Secret name)
Migration: update any code reading .spec.connectionString to read the Secret instead
```

If no breaking changes: _"No breaking changes in this release."_

## 3. New fields / additions

List any new optional or required fields that consumers may want to use. Empty if none.

```
Kind: Workload
Field: spec.resources.requests.memory (optional)
Notes: recommended for accurate HPA metrics; defaults to unbounded if omitted
```

## 4. Migration steps for consumers

Numbered, actionable steps the consumer must follow before upgrading to this release.

1. Run `kubectl apply -f crds/` to install updated CRD schemas before deploying the new operator.
2. Migrate any `spec.connectionString` values to K8s Secrets and update references to `spec.connectionSecretRef`.
3. Update generated TypeScript types: `npm install distributed-core@vX.Y.Z && npx tsc`.

If no action required: _"No action required — this release is fully additive."_

## 5. Reference: updated spin-off spec

Link to the updated integration spec if the consumer contract changed.

- `docs/integration/spin-off.md` — section _"ResourceClaim connection secret"_
- `docs/crds/api-group.md` — version promotion criteria

## 6. Rollback plan

If the consumer hits a problem after upgrading:

- CRD schema changes are forwards-compatible (new optional fields). Old objects remain valid.
- If a required field was added, rollback by re-applying the previous CRD YAML (`crds/v<prev>/`) and
  re-deploying the previous operator image.
- File a blocker in the hub if rollback is not possible.
