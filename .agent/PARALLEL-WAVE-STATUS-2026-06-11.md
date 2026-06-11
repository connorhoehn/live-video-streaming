# Parallel Wave Status — 2026-06-11
> Tasks #96, #68, #78, #57 | Observed at ~20:50 UTC

---

## 1. Commit Table

| Task | Description | Repo | Commit SHA | LOC Added | Status |
|------|-------------|------|-----------|-----------|--------|
| #96 | `feat(harness): late-join validator` | LVS | `35b71ec` | +711 | LANDED on main |
| #96 (dcore) | `feat(cluster): wire EntityRegistryBootstrapper` | dcore | *(uncommitted)* | +107 src + 172 test | IN PROGRESS — not committed |
| #78 | `docs(deploy): LE cert decision proposal` | LVS | `1da6b3a` | +242 | LANDED on main |
| #68 | `test(stampede): multi-pod regression` | LVS | `1368cdc` | +507 | LANDED on main |
| #68 | `docs(stampede): migration plan` | LVS | `044ca66` | +311 | LANDED on main |
| #57 | `docs(harness): Phase 1b scenario spec` | LVS | `8978993` | +360 | LANDED on main |
| #57 | `feat(harness): Phase 1b — viewer_bound` | LVS | `ba92421` | +701 | LANDED on main |

**All 6 LVS deliverables landed on `main` between 16:46–16:50 EDT (20:46–20:50 UTC).**
**dcore EntityRegistryBootstrapper wiring: code complete, uncommitted as of snapshot time.**

---

## 2. Synthesis

### 2a. dcore ↔ LVS compatibility

The LVS `feat(harness): late-join validator` (`35b71ec`) does NOT import from dcore at
all — it is a shell harness at `scripts/late-join-harness.js` that drives kubectl + curl
calls against a running cluster. It asserts that after `sfu-4` is killed and rejoins,
`ChannelRouter.resolveRoute()` returns the correct owner within 10 s. The pass/fail of
that harness is therefore **gated on whether dcore ships the EntityRegistryBootstrapper
wiring** — the LVS harness is the proof that the dcore commit works in practice.

The dcore change (`+107 lines` to `src/cluster/Cluster.ts`) is complete in the working
tree with an accompanying integration test
(`test/integration/cluster/late-join-snapshot.integration.test.ts`, 172 lines).
Neither file has been committed. Until they are committed, pushed, and the LVS pin
bumped, the LVS late-join harness will likely time-out at the 10-second assertion
boundary in a real cluster.

**Compatibility verdict:** LVS deliverables and the dcore change are designed in concert
and are API-compatible. The LVS harness does not depend on any new dcore exports — it
reads cluster state via existing HTTP endpoints. Shipping the dcore commit + bumping the
LVS pin is the only remaining coupling step.

### 2b. Phase 1b / viewer_bound clarification (task #57)

The scenario spec (`PHASE-1B-SCENARIO.md`) originally identified `viewer_bound` as a
`sfu_mesh_pipe_open_total` label emitted by `MeshPipeManager.fanOutProducer` (correct).
The harness implementation (`phase-1b-harness.js`) shifted focus slightly: it exercises
the **pre-WHIP middleware WHEP 307 affinity-redirect path** and asserts the HTTP 307
`Location` header and `sfu_mesh_pipe_open_total` label registry. This is a correct
implementation of the intent — the observable proof that room-affinity routing is
live — but the `sfu_mesh_pipe_open_total{reason="viewer_bound"}` counter increment
still requires a live cluster where a WHEP subscriber joins a non-owner pod and a
subsequent fan-out fires. The three harness scenarios cover the redirect observable;
the counter increment scenario is a stretch follow-on.

### 2c. Stampede task (#68) — migration plan is a spec, not implementation

`docs(stampede)` at `044ca66` delivers a migration plan doc at
`.agent/STAMPEDE-MIGRATION-PLAN.md` and a 7-case regression test suite at
`test/anti-stampede-multi-pod.test.js`. Test 7 in the suite is explicitly marked as a
**migration gate** — it will remain red until `ChannelRouter._checkClaimWindow()` is
migrated from its current bare Redis `INCR + EXPIRE` pair to dcore's
`RedisRateLimitStore`. The migration plan identifies this as ~1 day of work blocked on
a thin ioredis-v4-adapter shim. No source changes to `ChannelRouter.js` have landed;
this is forward progress (spec + regression gate exists, implementation is a follow-on
hub task).

### 2d. LE cert (#78) — operator decision required

`docs(deploy): LE cert decision proposal` at `1da6b3a` writes
`.agent/LE-CERT-DECISION.md`. The document identifies the broken state (ACME
registration blocked by `example.com` placeholder email and domain) and proposes:

- **Domain:** `sfu-dev.connorhoehn.com`
- **ACME email:** `connorhoehn@gmail.com`
- **Issuer:** ClusterIssuer (no change)
- **Challenge:** HTTP-01 via ingress-nginx (no change)
- **DNS action required:** Create Route53 CNAME `sfu-dev.connorhoehn.com →
  k8s-ingressn-ingressn-e18acc1667-be964f808dfd17a2.elb.us-east-1.amazonaws.com`
  in hosted zone `connorhoehn.com (Z1TFN6O2PE65I4)` **before** applying the kustomize
  patch.

**Status: OPERATOR-BLOCKED.** No code changes have been applied to `k8s/`. The cluster
cert has been failing for ~8h+ with the `example.com` placeholder. This is the highest
urgency item: TLS is dead on the prod-equivalent cluster until the DNS record and
kustomize patch land.

---

## 3. Next Steps for Main Thread

Priority order:

1. **[Urgent — cert is down] Apply LE cert fix.**
   - Create DNS CNAME in Route53 as specified in `.agent/LE-CERT-DECISION.md`.
   - Update `k8s/overlays/ec2/` with the correct email and hostname.
   - `kubectl apply` and wait for `Certificate streaming-tls` to reach `Ready=True`.
   - No hub task needed; this is a one-line kustomize patch + DNS record.

2. **[Blocking LVS harness] Commit + push dcore EntityRegistryBootstrapper wiring.**
   - `src/cluster/Cluster.ts` has +107 uncommitted lines wiring `EntityRegistryBootstrapper`
     into `Cluster.create()` for non-Raft registries.
   - `test/integration/cluster/late-join-snapshot.integration.test.ts` (172 lines) is
     untracked.
   - Commit both files as `feat(cluster): wire EntityRegistryBootstrapper` + dist rebuild.
   - Push to `distributed-core` main.
   - Bump the LVS `package.json` dcore pin to the new SHA.

3. **[Follow-on, ~1d] Implement stampede migration (hub#68 test 7 gate).**
   - `ChannelRouter._checkClaimWindow()` needs migration from bare INCR+EXPIRE to
     `RedisRateLimitStore` per the migration plan at `.agent/STAMPEDE-MIGRATION-PLAN.md`.
   - Requires a thin node-redis v4 → ioredis-style adapter shim.
   - Migration plan is complete; file a hub task or claim hub#68 implementation.

4. **[Follow-on] Run `scripts/late-join-harness.js` against cluster post-dcore bump.**
   - Two scenarios: single-pod kill + dual-pod kill. Asserts route resolution within 10s.
   - Dry-run confirmed green; live-cluster run is the acceptance gate for task #96.

5. **[Follow-on] Run `scripts/phase-1b-harness.js` against cluster.**
   - Three scenarios for task #57: WHEP 307 affinity-redirect, no-pickoff-sanity,
     metric-label-assertion. Live cluster required.
   - The `viewer_bound` counter increment scenario (fan-out after WHEP join on
     non-owner pod) is not yet harness-covered; treat as a stretch item.

---

## 4. Observations

- **LVS wave was clean.** All 6 deliverables committed in a tight 4-minute window
  (16:46–16:49 EDT) with no merge conflicts and conventional commit messages.
  Test suite additions (stampede multi-pod test) were wired into `run-unit-tests.js`.

- **dcore agent appears to have stalled before commit.** The implementation is
  high-quality (+107 lines, best-effort construction, proper stop-order teardown) but
  was not committed. This is the only gap in the wave.

- **No cross-cutting API breakage.** The dcore change does not alter any existing
  public exports; it adds an optional `EntityRegistryBootstrapper` parameter to the
  private `Cluster` constructor (used only by `Cluster.create()`). LVS is unaffected
  until the pin bump.

- **Harness scripts use `--dry-run` guard.** `late-join-harness.js` and
  `phase-1b-harness.js` both skip destructive kubectl calls in dry-run mode,
  making them safe to iterate without a live cluster.
