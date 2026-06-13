# Dependency + Supply-Chain Audit — 2026-06-13

Scope: `package.json` + `package-lock.json` (prod deps only unless noted),
`packages/lvs-client/package.json`, and the two pinned-SHA private deps
(`distributed-core`, `event-catalog`).

## TL;DR

- **5 high-severity advisories**, 0 critical. All 5 are the same CVE
  (GHSA-q7rr-3cgh-j5r3 — OTel Prometheus exporter DoS) flowing through
  `distributed-core → @opentelemetry/sdk-node@0.215`. No fix is yet
  available upstream without bumping dcore's own otel pin.
- **`distributed-core` is 12 commits + 2 patch versions behind** the clone at
  `~/Projects/distributed-core` main (bcee68a9 → 160eb251 / 0.40.1 → 0.40.3).
  The gap contains transport bug-fixes and the F-SWIM failure-detector;
  neither is blocking but the TCP-churn fix (`b4c936fb`) is worth picking up.
- **`event-catalog` is 4 commits behind** its main (f59f78df → 5c7a907).
  All 4 are contract-declaration commits (client/gateway WS frames); no
  breaking changes, but LVS is out of sync with the schema it ostensibly
  validates against.
- **`express` is behind by a full major** (4.22.2 installed, 5.2.1 latest).
  Express 5 is now stable; migration is non-trivial but worth tracking.
- **`node-media-server` is behind by 2 majors** (2.7.4 → 4.2.8). Only used
  in `src/rtmp/RtmpIngestServer.js`; RTMP ingest is not a hot path, but this
  staleness carries unknown CVE exposure (no advisories indexed yet).
- **`node-fetch` is a dep-only-in-legacy-scripts** (`scripts/full-test.js`,
  `scripts/test-mesh-fanout.js`). Main `src/` is clean; Node 20+ built-in
  `fetch` covers those use cases. Candidate for removal.
- **`concurrently` + `nodemon` devDeps are unused** — neither is referenced
  in any `scripts/` entry-point or `package.json` script command.
- **`lvs-client` has zero runtime dependencies.** No action needed there.

---

## 1. Critical/Production Dep Version Table

| Package | Installed | Wanted (range) | Latest | Behind by | Advisories |
|---|---|---|---|---|---|
| mediasoup | 3.20.5 | ^3.12.16 | 3.20.5 | — (current) | 0 |
| redis | 5.12.1 | ^5.6.0 | 6.0.0 | 1 major | 0 |
| express | 4.22.2 | ^4.18.2 | 5.2.1 | 1 major | 0 |
| socket.io | 4.8.3 | ^4.7.2 | 4.8.3 | — (current) | 0 |
| socket.io-client | 4.8.3 | ^4.8.1 | 4.8.3 | — (current) | 0 |
| ws | 8.21.0 | ^8.14.2 | 8.21.0 | — (current) | 0 |
| jose | 6.2.3 | ^6.2.3 | 6.2.3 | — (current) | 0 |
| jsonwebtoken | 9.0.3 | ^9.0.2 | 9.0.3 | — (current) | 0 |
| pino | 9.14.0 | ^9.14.0 | 10.3.1 | 1 major | 0 |
| prom-client | 15.1.3 | ^15.1.3 | (check) | minor? | 0 |
| node-media-server | 2.7.4 | ^2.6.2 | 4.2.8 | 2 majors | 0 (not indexed) |
| node-fetch | 3.3.2 | ^3.3.2 | 3.3.2 | — (current) | 0 |
| @aws-sdk/client-s3 | 3.1065.0 | ^3.600.0 | 3.1068.0 | 3 patches | 0 |
| @aws-sdk/client-cloudwatch | 3.1065.0 | ^3.600.0 | 3.1068.0 | 3 patches | 0 |
| @aws-sdk/lib-storage | 3.1065.0 | ^3.1064.0 | 3.1068.0 | 3 patches | 0 |
| distributed-core (SHA) | bcee68a9 / 0.40.1 | SHA-pinned | 0.40.3 / 160eb251 | 12 commits | 5 (transitive OTel) |
| event-catalog (SHA) | f59f78df | SHA-pinned | 5c7a907 | 4 commits | 0 |

---

## 2. Security Advisories — `npm audit --omit=dev`

**Total: 5 high, 0 critical, 0 moderate, 0 low.**

All 5 advisories are the same root CVE:
**GHSA-q7rr-3cgh-j5r3** — *Prometheus exporter process crash via malformed
HTTP request*.

Attack surface: a malformed HTTP request to the OTel Prometheus scrape
endpoint can crash the Node process. Relevant only when the process exposes
the OTel metrics HTTP port publicly (default `:9464`). In this cluster the
Prometheus scrape port is internal-cluster-only (not exposed to the internet
in any k8s overlay), so the exploitability is **low in current deployments**.
Still high-severity by CVSS because it is unauthenticated DoS.

Vulnerable chain:
```
@connorhoehn/event-catalog
  └── distributed-core@0.40.1
        ├── @opentelemetry/auto-instrumentations-node@0.73.0  ← ≤0.74.0 affected
        │     └── @opentelemetry/sdk-node@0.215.0             ← ≤0.216.0 affected
        └── @opentelemetry/sdk-node@0.215.0
              └── @opentelemetry/exporter-prometheus@0.215.0  ← <0.217.0 affected
```

Fix path: `distributed-core` must bump its OTel deps to
`@opentelemetry/sdk-node ≥0.217.0` and
`@opentelemetry/auto-instrumentations-node ≥0.75.0`. The `dcore@0.40.3`
main has **not yet done this bump** — the gap from bcee68a9 to 160eb251 is
12 commits, all SWIM failure-detector work, none touching OTel deps. File a
dcore issue to track the OTel bump; the LVS-side fix is then a SHA re-pin.

---

## 3. Pinned-SHA Private Deps

### `distributed-core`

- **Pinned in LVS:** `bcee68a9` (0.40.1)
- **Current `~/Projects/distributed-core` main:** `160eb251` (0.40.3)
- **Gap:** 12 commits

Notable commits in the gap:
| SHA | Commit |
|---|---|
| b4c936fb | `fix(transport): resolve TCP duplicate-connection churn in full mesh (gossipPeers 0)` |
| b722b7b5 | `fix(transport): announceAddress propagates through membership JOIN/gossip` |
| 3811ba5b–160eb251 | F-SWIM failure detector (behind flag, non-breaking) |

**Recommendation:** Bump to `160eb251`. The two transport bug-fixes are
directly relevant to the k8s multi-pod mesh; the SWIM work is flag-gated and
harmless. Priority: **medium**.

### `event-catalog`

- **Pinned in LVS:** `f59f78df`
- **Current `~/Projects/event-catalog` main:** `5c7a907`
- **Gap:** 4 commits

All 4 are contract additions (WS verb backfills, gateway send-back envelope
declarations). No breaking changes. LVS doesn't consume event-catalog
types at runtime (only as a dev/schema reference), but the pin drift means
the catalog it validates against is stale.

**Recommendation:** Bump to `5c7a907`. Priority: **low**.

---

## 4. Dev Dependency Weight

| Package | Current | Latest | Actually Used? |
|---|---|---|---|
| @playwright/test | 1.49.1 | (check) | Yes — `test:e2e` script |
| playwright | 1.49.1 | (check) | Yes — imported by e2e harness |
| concurrently | 8.2.2 | 10.0.3 | **No** — not in any script or src |
| nodemon | 3.0.1 | (latest) | **No** — not in any script or src |

`concurrently` and `nodemon` are dead weight. Neither is referenced in any
`package.json` script command, in `scripts/*.js`, or in `src/`. Safe to
remove.

---

## 5. Unused / Misplaced Dependencies (Prod)

### `node-fetch` — misplaced production dep, legacy scripts only

- Only consumers: `scripts/full-test.js` and `scripts/test-mesh-fanout.js`
  (both old integration harness scripts, not `src/`).
- Node 20+ has global `fetch` built in. The scripts themselves have a comment
  "Handle node-fetch v3 ES module" that pre-dates Node 20.
- **Action:** Move to devDependencies or remove once the two scripts are
  updated to use global `fetch`.

### `eventemitter3` — not a direct LVS dep

- Only consumers in the tree are inside `distributed-core/dist/` and
  `distributed-core/test/`. LVS `src/` never imports it.
- `eventemitter3` is a transitive dep of dcore, correctly placed as a dcore
  dep. It is **not listed in LVS `package.json`** — confirmed correct.
- No action needed.

### `lz4` and `zstd-codec` — transitive via dcore, not a direct LVS dep

- `lz4` is an optional runtime require inside
  `distributed-core/dist/transport/MessageBatcher.js` (compression codec).
- `zstd-codec` lives in `distributed-core/node_modules/` — dcore's own dep.
- Neither is listed in LVS `package.json` directly. Correct placement.
- No action needed from LVS side.

---

## 6. Duplicate Packages in Resolved Tree

| Package | Versions found | Root cause |
|---|---|---|
| `ws` | 8.21.0 and 8.20.1 | `socket.io@4.8.3 → engine.io@6.6.8 → ws@8.20.1`; top-level and dcore pull 8.21.0. Deduplication is partial. |

The `ws` split (8.20.1 vs 8.21.1) is benign — both are within the same
major, no known CVEs in either. No manual override needed.

No other meaningful package duplication detected in the resolved tree.

---

## 7. `packages/lvs-client/` Subpackage

`packages/lvs-client/package.json` v0.4.2 declares **zero runtime
dependencies** and **zero devDependencies**. It is self-contained (pure ESM,
no npm deps). No supply-chain surface area.

---

## Top-5 Upgrades (Priority Order)

1. **Bump `distributed-core` SHA to `160eb251`** — picks up two transport
   bug-fixes (TCP duplicate-connection churn, announceAddress gossip). Also
   gets dcore to 0.40.3. File a separate dcore issue to bump its OTel deps to
   resolve GHSA-q7rr-3cgh-j5r3 once that lands.

2. **Bump `event-catalog` SHA to `5c7a907`** — 4 contract-addition commits,
   no breaking changes, keeps schema reference current.

3. **Track `express` v5 migration** — 5.2.1 is stable. Express v4 EOL is on
   the horizon. Not urgent but should be filed as a follow-on task. The main
   breaking changes are async error propagation and `req.query` parsing
   defaults.

4. **`redis` major bump (5 → 6)** — redis@6 is available. No CVEs in v5,
   but v6 brings cleaner cluster-mode API. Low urgency; only upgrade when
   there's a window for integration test verification.

5. **`pino` major bump (9 → 10)** — pino@10.3.1 is available. No CVEs in
   v9. API changes are minimal but `pino-pretty` and any custom transports
   would need verification. Low urgency.

---

## Top-3 Deletions

1. **`concurrently`** (devDep) — not used anywhere in scripts or src. Safe
   `npm uninstall --save-dev concurrently`.

2. **`nodemon`** (devDep) — not referenced in any script. Safe
   `npm uninstall --save-dev nodemon`.

3. **`node-fetch`** (prod dep) — only used in legacy integration scripts
   (`scripts/full-test.js`, `scripts/test-mesh-fanout.js`). Node 20+
   built-in `fetch` is a drop-in. Update the two scripts and run
   `npm uninstall node-fetch` (or move to devDependencies if scripts need to
   stay CJS-require style).
