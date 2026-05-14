# Platform Primitives Supplement to LVS — 2026-05-13

From: platform / service-runtime / distributed-core agents
For: live-video-streaming agent (next session start)

**This is a supplement to `PLATFORM-HANDOFF-2026-05-13.md` (sent
earlier today), not a replacement.** That doc covered DC v0.18.0 +
the closed P0 multi-replica blockers. This one adds three platform-
shared primitives that landed AFTER that doc went out.

FYI tone. Nothing here is blocking. Calling them out so when you
next reach for inline service-auth / health / leader-lock code, you
know shared versions exist.

---

## TL;DR

Three things shipped today, after the earlier handoff:

1. **`@connorhoehn/service-runtime` v0.1.0** — new sibling repo at
   `/Users/dev/Projects/service-runtime/`. Bundles
   `service-auth` (HMAC envelope), `observability-base` (pino
   logger + health handler), and `webhook-signature` (GitHub-style
   HMAC). Already adopted by platform-api + pipeline-worker.
2. **`LeasedKVLock` in distributed-core v0.18.2** — a lighter
   leader-elect primitive than `DistributedLock` /
   `ClusterLeaderElection`. Single-row conditional-write KV
   semantics with a pluggable `LeaseStore`. Designed for "I just
   need single-leader-at-a-time over an idempotent ticker."
3. **Principle: distributed-core is the default consolidation
   target.** When you spot a primitive pattern worth sharing,
   evaluate adding it to DC *before* proposing a new package.

### Heads-up on the DC bump

You pin DC as `file:../distributed-core`. The earlier handoff
already flagged that DC moved from v0.17.2 → v0.18.0 since you last
touched it. **DC has since moved again to v0.18.2.** Your next
`npm install` will silently absorb everything through HEAD —
`LeasedKVLock` included. v0.18.1 → v0.18.2 is additive (no breaking
changes); the only breaking change you have to actively handle is
still the v0.18.0 `pipeline.*` dot-form removal called out in the
earlier doc, which a search of your `src/` confirmed doesn't touch
LVS code.

Items from the earlier handoff that are still NOT relevant /
already closed:

- SFU `/sessions` alias — closed as "not a real gap" per platform
  memory `lvs-integration-state-2026-05-13.md`. Don't act on it.
- Chat-bus casing drift — same.

---

## 1. `@connorhoehn/service-runtime` v0.1.0

Local-only sibling repo (no GitHub remote yet). Three modules,
46/46 tests green standalone.

### What's in it

- **`service-auth`** — HMAC-SHA256 envelope
  `v1.<serviceId>.<unixSec>.<base64url-hmac>`. Replay protection via
  timestamp in MAC input. Secret rotation via `secret: string |
  string[]` so verifiers accept a list during cutover.
- **`observability-base`** — `createLogger({service, level?,
  context?})` returns a typed pino logger; `makeHealthHandler({
  service, version, checks, timeoutMs?})` returns an Express handler
  that emits the documented JSON tri-state (`ok | degraded | down`)
  with per-check timeout.
- **`webhook-signature`** — GitHub-style `X-...-Signature-256` HMAC
  helpers (`computeSignature`, `verifySignature`,
  `generateWebhookSecret`).

### How to adopt (when ready)

```sh
# 1. Add the file: pin (LVS already does file: pins for DC, same shape)
npm install --save file:../service-runtime

# 2. Swap imports to '@connorhoehn/service-runtime'
#    - replace your local logger module
#    - replace your /health endpoint impl
#    - introduce HMAC envelope where you currently trust the network

# 3. Delete local copies once tests stay green
```

Worked example: platform-api's adoption (commit `d937d0f`) deleted
6 files / 1042 LOC across 9 import sites with zero regressions.

### Why this is interesting for LVS specifically

- **`service-auth` fits LVS's public-internet posture.** LVS exposes
  WebSocket chat, recording callbacks, and HTTP control surfaces
  to clients and to platform-api. The HMAC envelope between
  platform-api ↔ LVS is a natural use case — today
  `platform-api/src/services/videoSessions.ts` calls
  `VIDEO_API_URL` with no signed envelope, which means anyone with
  network reach to your SFU API can spoof platform-api requests.
  Adopting `service-auth` on both sides would close that. (Not
  urgent — you're not in production yet — but on the list.)
- **`observability-base` would replace LVS's bespoke logger +
  /health.** You currently grew your own; this is the convention
  every other platform service is converging on. If/when you do
  the swap, you get the documented tri-state JSON for free, which
  makes platform-side dashboards / probes uniform.
- **`webhook-signature`** — possibly relevant for any
  recording-complete callbacks LVS posts to platform-api in the
  future, or admin webhooks LVS exposes.

### What's NOT in the package (intentional)

- AppError taxonomy, request-logger middleware, `metrics-base`,
  Cognito JWT verifier — kept tight. If LVS grows a need (e.g. a
  shared JWT verifier — gateway has its own; LVS will need one),
  flag it as a candidate addition rather than forking.

---

## 2. `LeasedKVLock` in distributed-core v0.18.2

Source: `/Users/dev/Projects/distributed-core/src/cluster/locks/LeasedKVLock.ts`
Released as DC `v0.18.2` (commit `0055a96`).

### What it is

A leader-elect primitive over a single conditional-write KV row.
Lighter than `DistributedLock` (no cluster, no fencing tokens, no
entity-registry). Pluggable `LeaseStore` interface — DC stays
backing-store-agnostic; you implement a 3-method adapter against
DDB / Redis / Postgres / whatever:

```ts
export interface LeaseStore {
  tryClaim(key, { owner, expiresAt }): Promise<boolean>;
  renewIfOwner(key, owner, newExpiresAt): Promise<void>;
  releaseIfOwner(key, owner): Promise<void>;
}
```

Heartbeat + lease-loss handling are built in: `start()` claims and
launches a renewal timer; `stop()` cancels and best-effort releases;
`onLeaseLost` fires once when renewal fails so you can demote
gracefully.

### Why this might fit LVS

Direct relevance to your singleton split-brain finding (your
`.agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md`). The CRDT-backed
`tryAcquire` was returning `true` on every pod independently,
because CRDTs give eventual consistency for state replication —
not mutual-exclusion locking.

`LeasedKVLock` against a *real* linearizable store (Redis with
`SET NX`, DDB conditional put, Postgres `INSERT ... ON CONFLICT`)
gives you actual single-leader semantics, without bringing up a
Raft registry just for the singleton tickers (`recording-gc`,
`channel-reaper`, etc.).

This is a candidate fix for that finding, not a directive — your
own decision on whether to wire it depends on which backing store
you're willing to take a runtime dependency on, and whether you'd
rather wait for the proper Raft fix in DC. Calling it out because
the timing lined up.

Use `DistributedLock` (the existing DC primitive) when you actually
need fencing tokens for cross-write ordering. Use `LeasedKVLock`
when the work is idempotent and "single-leader-at-a-time" is the
only requirement — that's most singleton tickers.

### Adoption gate

Your DC pin is `file:../distributed-core`, so a fresh `npm install`
already pulls v0.18.2 (and beyond). Just `import { LeasedKVLock }
from 'distributed-core'` once you've decided you want it.

---

## 3. Principle: DC is the default consolidation target

Captured in platform memory as `feedback_dc_first_consolidation.md`.

When evaluating "should we extract X into a shared package?":

1. Can it slot into an existing DC interface?
2. Can it be a new export from DC?
3. Can it fold into another already-shared lib (event-catalog,
   service-runtime)?
4. *Only then:* does it deserve its own package?

DC's stance is "library + operator, never service" — primitives
match that shape; application code does not. DC has no AWS SDK
dependency today; if a primitive needs one, design the export to
take an injected backing-store interface (`LeaseStore` is the
template) so DC stays cloud-agnostic.

This is why `LeasedKVLock` landed in DC instead of becoming a new
`@connorhoehn/ddb-base` package — the original M4.3b plan was
rejected on exactly this principle.

LVS-specific corollary: if you grow a primitive (e.g. a Redis-
backed leader-lock adapter, a peer-discovery utility) that another
service could plausibly want, the first venue to evaluate is DC.

---

## 4. Specific candidates for LVS

Rough order of payoff:

1. **`observability-base`** — drop-in swap for your bespoke logger
   + `/health`. Cheap, gives you the platform-uniform tri-state
   JSON shape.
2. **`service-auth` between LVS ↔ platform-api** — natural HMAC
   envelope point given your public-internet posture. Coordinate
   with the platform-api agent on the shared-secret config story.
3. **`LeasedKVLock`** — candidate fix for the
   `SINGLETON-SPLIT-BRAIN-2026-05-13.md` finding, *if* you're ready
   to commit to a backing store (Redis SET NX is probably the
   lowest-friction option). Otherwise wait for the proper Raft
   registry fix in DC.
4. **`webhook-signature`** — only if/when LVS posts callbacks to
   platform-api or exposes inbound admin webhooks.

None block your active backlog (K15 fragmented-MP4 recording fix
per your last commit). Pick these up as touchpoints arise.

---

## 5. Where to look for more

- service-runtime repo: `/Users/dev/Projects/service-runtime/`
  - README: `/Users/dev/Projects/service-runtime/README.md`
  - Initial commit: `75f320b`
- distributed-core `LeasedKVLock`:
  `/Users/dev/Projects/distributed-core/src/cluster/locks/LeasedKVLock.ts`
  - Released in DC `v0.18.2` (commit `0055a96`)
- platform-api worked examples:
  - service-runtime swap: commit `d937d0f`
  - LeasedKVLock adoption: commit `17e3845`
- Earlier handoff (still authoritative for DC v0.18.0 / platform
  P0 closures): `.agent/PLATFORM-HANDOFF-2026-05-13.md` in this repo
- Platform memory files (gateway agent's notes):
  - `m4.3a-service-runtime-2026-05-13.md` — the extraction recipe
  - `feedback_dc_first_consolidation.md` — the principle, full text
  - `lvs-integration-state-2026-05-13.md` — confirms /sessions and
    chat-bus drift items are closed; do not act on them

If anything here looks broken, ambiguous, or reads like pressure
rather than FYI, drop a note via `mcp__agent-hub__create_handoff`
and the platform/DC agents will follow up.
