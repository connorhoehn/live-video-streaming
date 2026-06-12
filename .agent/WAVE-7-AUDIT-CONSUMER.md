# Wave 7 — Consumer-Side Audit

**Date:** 2026-06-12
**Scope:** lvs-client SDK ergonomics, WSG integration depth, API discoverability,
event-catalog coverage, IVS migration story, local-dev DX.
**Status:** Read-only audit. No source changes.

---

## TL;DR (5 lines)

1. `lvs-client` v0.4.2 is functionally solid for happy-path hangouts but has three
   hard gaps that block production hardening: no automatic ICE-restart on transport
   failure, no exponential-backoff reconnect for WHIP/WHEP (only the WS layer
   reconnects), and no SDK-integrated integration test runner (env vars exist but no
   Tilt/CI hook wires them).
2. WSG's split-brain (gossipPeers stays 0) at N>1 is a WSG-side code gap — the
   `createCluster()` multi-node path in `cluster-bootstrap.js` snapshots the Redis
   peer register AFTER boot but never feeds those peers into `transport.seedNodes`
   (the comment at line 514 explicitly acknowledges this as a current limitation).
   Fixing it requires either a DC-level `seedProvider` callback or a pre-boot
   `RedisPeerRegister.listPeers()` call that feeds `transport.seedNodes`.
3. The four IVS commands still missing for VNL drop-in are well-scoped
   (`SendEvent`, `CreateStage` params, `StopStream` alias, `CreateRoom` stub) — a
   combined ~470 LOC and explicitly documented in `IVS-CONTROL-PLANE-AUDIT-2026-05-30.md`.
4. The LVS stage-WS event surface (`producer.added`, `producer.removed`,
   `participant.left`, `producer.state-changed`, `recording.state.changed`,
   `audio.level`, `member.owner.changed`) has **zero entries in the event-catalog**.
   Only the gateway-relay layer (`ws.call.*`, `ws.videohangout.*`) is declared.
5. Local-dev DX is good (Tiltfile is self-contained, port map is clear, validate-*
   scripts exist) but requires Colima + kubectl, and the README still has stale port
   references — `5173` in old docs vs Vite's actual `5199`.

---

## Per-Consumer Gap Table

| # | Severity | Area | What's missing | File:line (where relevant) | Est. effort |
|---|----------|------|----------------|---------------------------|-------------|
| G1 | **High** | lvs-client SDK | No automatic ICE-restart on transport failure (`iceConnectionState === 'failed'`). LvsClient never monitors `pc.oniceconnectionstatechange`; a bad ICE path leaves the subscriber silently stalled with no recovery. | `packages/lvs-client/src/whep.js`, `whip.js` — no `iceconnectionstatechange` listener | 1–2d: add state monitor + WHEP re-POST after WHIP `replaceTrack` ice-restart path |
| G2 | **High** | lvs-client SDK | WHIP/WHEP reconnect is one-shot: if the initial POST fails permanently (non-425) the subscriber is marked `failed` and waits for the next `producer.added`. If a transport closes mid-session (`pc.connectionState === 'closed'`) LvsClient never re-opens it. | `packages/lvs-client/src/client.js:477` — `state === 'open'\|'connecting'` dedup gate; `packages/lvs-client/src/whep.js:119` — only retries 425 | 1d: add `connectionstate` monitor → trigger `_subscribeTo` retry with exponential backoff |
| G3 | **High** | lvs-client SDK | No `connectionQualityChanged` event is emitted at runtime. `LvsParticipant.connectionQuality` field exists in types and is declared in README/event table, but nothing in the SDK actually updates it or fires the event. The event listener is wired in `index.d.ts` but has zero emitters in the JS. | `packages/lvs-client/src/client.js` — `connectionQualityChanged` never emitted; `packages/lvs-client/src/index.d.ts:178` declares it | 1d: add RTCStats-based quality scoring (jitter + packet-loss rollup) in `_sampleAudioLevel` cadence |
| G4 | **High** | WSG cluster split-brain | At N>1 pods, `gossipPeers` stays 0 because `bootstrapViaCreateCluster()` doesn't feed pre-boot Redis peer list into `transport.seedNodes`. Comment at line 514 of `cluster-bootstrap.js` acknowledges this. DC's `createCluster()` call signature doesn't accept a `seedNodes` override yet. | `websocket-gateway/src/cluster/cluster-bootstrap.js:513-518` | WSG-side: 1d once DC ships `seedProvider` callback; or ~4h workaround via pre-boot static seed env var `WSG_SEED_NODES` |
| G5 | **Med** | lvs-client SDK | No integration test is wired into CI or Tilt. `packages/lvs-client/test/integration.test.js` requires three env vars (`LVS_INTEGRATION_ENDPOINT`, `TOKEN_A`, `TOKEN_B`) and is entirely excluded from `npm test`. There's no `make` / Tilt target or CI job that actually runs these against a live cluster. | `packages/lvs-client/test/integration.test.js:49` — `skip` guard; `packages/lvs-client/package.json` — scripts only runs unit tests | 0.5d: wire a `validate-lvs-client.sh` Tilt local_resource that mints two tokens + runs the 3 integration scenarios |
| G6 | **Med** | IVS migration — SendEvent | `POST /api/channels/:arn/chat/events` (IVS `SendEvent` equivalent) does not exist. 33 VNL callsites depend on it. Without this VNL cannot broadcast moderation/lobby/promo events via chat WS. | `.agent/IVS-CONTROL-PLANE-AUDIT-2026-05-30.md` §3 Chat | ~200 LOC (120 impl + 80 test) |
| G7 | **Med** | IVS migration — CreateStage params | `POST /api/channels` doesn't accept `autoParticipantRecordingConfiguration` or `participantTokenConfigurations`. The pool-replenishment hot path in VNL (`replenish-pool.ts:272`) passes both on every new stage. | `.agent/IVS-CONTROL-PLANE-AUDIT-2026-05-30.md` §3 Stages | ~150 LOC |
| G8 | **Med** | Event-catalog coverage | All seven LVS stage-WS frame types (`producer.added`, `producer.removed`, `participant.left`, `producer.state-changed`, `recording.state.changed`, `audio.level`, `member.owner.changed`) have zero entries in the event-catalog. Consumers implementing the `lvs-client`/`useVideoHangout` integration have no contract reference. | `event-catalog/src/declarations/` — grep for `producer.added` returns zero hits | 0.5d: add one `sfu-stage.ts` declarations file |
| G9 | **Med** | API discoverability — participant-token shape | `POST /api/channels/:arn/participant-tokens` returns a flatter shape than IVS: `{ token, participantId, expiresAt }`. IVS returns `{ participantToken: { token, capabilities, duration, ... }}`. Documented in the IVS audit but not yet fixed. `useHangoutEmbed.ts` in WSG silently decodes `arn` from the JWT rather than reading it from the response — fragile. | `.agent/IVS-CONTROL-PLANE-AUDIT-2026-05-30.md` §3 Real-time, fn `CreateParticipantToken` | ~30 LOC shim or alias route |
| G10 | **Med** | API discoverability — GetStream | No `GET /api/channels/:arn/stream` endpoint (IVS `GetStream` equivalent). VNL `scan-active-sessions.ts` calls this. Needed for VNL to know if a channel is LIVE vs OFFLINE without subscribing to its WS. | `.agent/IVS-CONTROL-PLANE-AUDIT-2026-05-30.md` §3 Channels | ~50 LOC |
| G11 | **Low** | lvs-client SDK | ICE-restart on transport failure is server-supported (WHEP PATCH at `src/api/channels/index.js:1072`) but the SDK never triggers it. The PATCH route accepts `Content-Type: application/trickle-ice-sdpfrag` which the draft-ietf-wish-whep spec uses for both trickle candidates and ICE restart. | `packages/lvs-client/src/whep.js` — no PATCH call; `src/api/channels/index.js:1071` — server supports it | 0.5d: add `_iceRestart()` method to WhepSubscriber that PATCHes an ICE-restart offer |
| G12 | **Low** | lvs-client SDK | `getAuthToken` is called per-request (every WHIP POST, every WHEP POST, every WS reconnect) but has no memoization / dedup. In multi-tab scenarios where N WHEPs start simultaneously, N identical token-refresh calls fire. Not a correctness bug but causes N×backend mint calls. | `packages/lvs-client/src/whep.js:204`, `whip.js:175`, `discovery.js:163` — `_resolveToken()` has no cache | 0.5d: add a short-TTL (10s) in-flight dedup in a shared token resolver |
| G13 | **Low** | API discoverability — ice-servers auth | `/api/ice-servers` is unauthenticated (no auth middleware in the GET handler). Any internet-facing LVS instance leaks TURN credentials to unauthenticated callers. The HMAC scheme expires credentials so the risk is bounded, but the endpoint should require at minimum a valid participant token. | `src/api/ice-servers.js` — handler mounts with no auth; `src/handlers/api/index.js` — no auth wrapper around the route | ~20 LOC |
| G14 | **Low** | local-dev DX | Tiltfile comment (line 22) still shows port `5173` as a stale reference in the Vite/HMR section. Vite is configured at `5199`. New developers following the README encounter mismatched ports. | `Tiltfile:22-25` (comment); actual port `5199` in `local_resource 'ui-dev'` line 164 | Cosmetic — 2-line fix |
| G15 | **Low** | lvs-client SDK | No `handRaised` or `spotlight` semantic in `LvsProducerState`. The state envelope is forward-compatible (arbitrary keys pass through) but there's no SDK-level helper like `setHandRaised(bool)` / `setSpotlight(bool)` that would make LVS a drop-in for the moderation workflows VNL uses. | `packages/lvs-client/src/client.js:677` `setProducerState` exists; missing higher-level helpers | 0.5d once the VNL use-case is confirmed |

---

## Prioritized Backlog (5–10 items)

Ranked by unblocking consumer code, not by implementation risk.

1. **[P1] lvs-client: ICE-restart on transport failure (G1 + G11)**
   When `pc.iceConnectionState === 'failed'`, WhepSubscriber should PATCH the resource
   URL with an ICE-restart offer (`iceRestart: true` in the WHEP SDP fragment) before
   falling back to a full WHEP DELETE + re-POST. The SFU already supports the PATCH
   endpoint at `/:arn/whep/:transportId`. Without this, any real-world network hiccup
   that drops ICE permanently silently freezes the remote tile until the user refreshes.
   Effort: ~1.5d. File: `packages/lvs-client/src/whep.js`.

2. **[P1] lvs-client: publisher reconnect on `connectionState === 'failed'` (G2)**
   Add a `connectionstatechange` monitor to WhipPublisher and WhepSubscriber. On
   `'failed'`, WhepSubscriber should retry `_subscribeTo` with jitter backoff (250ms,
   500ms, 1s, 2s, cap 30s). WhipPublisher should emit `error` and set the LvsClient
   `connectionState` to `'reconnecting'` (new state) so React UI can surface a banner
   rather than silently dropping media. Effort: ~1d. File: `packages/lvs-client/src/client.js`.

3. **[P1] WSG: feed Redis peer list into transport.seedNodes at boot (G4)**
   In `bootstrapViaFacade()` and `bootstrapViaCreateCluster()`, call
   `register.listPeers()` BEFORE constructing the DC cluster and pass the result as
   `transport.seedNodes` (or `opts.nodes`) so pods bootstrap with a non-empty peer
   list. The current code snapshots and logs the list AFTER boot (line 520) as a
   diagnostic only. This is a WSG-side fix; the LVS-side has no dependency.
   Effort: ~4h. File: `websocket-gateway/src/cluster/cluster-bootstrap.js`.

4. **[P1] IVS migration: `SendEvent` → `POST /api/channels/:arn/chat/events` (G6)**
   33 VNL callsites. Admin-gated; body `{ eventName, attributes }`; broadcasts a
   typed `chat:event` frame to all WS subscribers on the channel. The existing
   `streamEventsHub` pub/sub already delivers to all stage-WS subscribers; this is a
   thin HTTP→pub/sub bridge. Effort: ~200 LOC. File: `src/api/channels/index.js`.

5. **[P2] lvs-client: `connectionQualityChanged` event implementation (G3)**
   The types declare the event and `LvsParticipant.connectionQuality` field but nothing
   emits them. Add a per-subscriber RTCStats quality rollup in the `audioLevel` polling
   loop: jitter > 30ms → `'poor'`, packet-loss > 5% → `'poor'`, both < threshold →
   `'good'`. Emit `connectionQualityChanged` when the rolling quality changes.
   Effort: ~1d. File: `packages/lvs-client/src/client.js:586` (`_sampleAudioLevel`).

6. **[P2] Event-catalog: declare the LVS stage-WS frame surface (G8)**
   Add `event-catalog/src/declarations/sfu-stage.ts` declaring the seven stage-WS
   frame types as `transport: 'signal'`, `producer: 'live-video-streaming'`. This gives
   consumers a contract reference and lets the event-catalog admin UI surface LVS events
   alongside gateway events in the topology visualization. Effort: ~0.5d.

7. **[P2] IVS migration: `CreateStage` parameter shim (G7)**
   Accept `autoParticipantRecordingConfiguration` and `participantTokenConfigurations`
   on `POST /api/channels`. Map them onto the existing per-channel recording config +
   participant-token mint path. Effort: ~150 LOC. Required before VNL's
   `replenish-pool.ts` can use the LVS channel-create endpoint without modification.

8. **[P3] lvs-client: wire integration test into Tilt validate suite (G5)**
   Add `scripts/validate-lvs-client.sh` that mints two short-lived test tokens for a
   fixed test channel ARN, sets the three env vars, and runs the integration test suite.
   Wire as a Tilt `local_resource` with `auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL`
   alongside the existing `validate-fanout` / `validate-recording` resources.
   Effort: ~0.5d.

9. **[P3] API: `/api/ice-servers` auth gate (G13)**
   Add a `bearerAuth` middleware (allow JWT or stream key) to the `GET /api/ice-servers`
   mount. The route is already in `src/handlers/api/index.js` without auth middleware.
   Users calling `LvsClient` already have a participant token they can pass. Effort: ~20 LOC.

10. **[P3] IVS migration: `StopStream` alias + `GetStream` stub (G10)**
    `GET /api/channels/:arn/stream` returns `{ state: 'LIVE' | 'OFFLINE', viewerCount }`
    from the producer registry (30 LOC). `POST /api/channels/:arn/stop` is a thin alias
    to `DisconnectParticipant` on the publisher pid (30 LOC). Gets VNL moderation paths
    working without VNL code changes. Effort: ~80 LOC combined.

---

## Top-3 Ergonomic Wins That Unblock the Most Consumer Code

### Win 1 — Automatic ICE-restart + WHEP reconnect (G1 + G2 + G11)

This is the single biggest source of "it works in dev, breaks in prod" reports. Every
production network path — NAT rebinding, mobile radio switch, corporate VPN
reconnection — triggers `iceConnectionState: 'failed'` periodically. Without SDK-level
recovery, each failure requires a full page reload.

The SFU already has the server-side primitive (WHEP PATCH at `/:arn/whep/:transportId`).
The fix is a 3-step ladder in `WhepSubscriber`:
  1. `iceconnectionstatechange` → `'disconnected'`: start a 5s deadline timer.
  2. Deadline fires (or state → `'failed'` directly): PATCH an ICE-restart offer;
     if PATCH fails or PC state is `'failed'`, DELETE + re-POST.
  3. Expose `LvsClient.on('connectionQualityChanged')` with a `'recovering'` state so
     React UI can show a spinner instead of a black tile.

Unblocks: all consumer code that currently requires a reload on network interruption.
Files: `packages/lvs-client/src/whep.js`, `client.js`.

### Win 2 — WSG gossipPeers seed fix (G4)

At N>1 gateway pods, `gossipPeers` always reads 0 because the DC cluster bootstraps
without seed addresses. The split-brain detector immediately classifies every pod as
`status: 'partitioned'` (case C: both substrates say 0 peers at boot) and all pods
start pulling themselves from the LB rotation. The single-pod size=1 path is trivially
healthy, so this only manifests in multi-pod staging/prod.

The fix is one-line in `bootstrapViaFacade()`: call `register.listPeers()` before
`Cluster.create()` and populate `clusterConfig.transport.seedNodes` (or the equivalent
DC API for initial peer discovery). The comment at line 158 of `cluster-bootstrap.js`
already describes this pattern.

Unblocks: every multi-pod WSG deployment. Without it, the cluster health check marks
every pod as partitioned immediately after boot.
File: `websocket-gateway/src/cluster/cluster-bootstrap.js:283-296`.

### Win 3 — IVS SendEvent endpoint (G6)

33 VNL callsites in hot paths (moderation, lobby, promo, system events). This is the
**single biggest blocker** for VNL dropping `@aws-sdk/client-ivschat` and pointing at
LVS. The IVS audit scores it as the highest-priority IMPLEMENT item. The implementation
is a thin admin-gated HTTP handler that publishes a `chat:event` typed frame to the
existing `streamEventsHub` — the same pub/sub infrastructure that already delivers
`recording.state.changed` and audio-level frames to all stage-WS subscribers.

Unblocks: VNL `replenish-pool.ts` moderation flows without any VNL source changes.
File: `src/api/channels/index.js` (new handler, ~120 LOC + 80 LOC tests).

---

## WSG Split-Brain — Is It One Code Change?

**Verdict: yes, primarily a single WSG code change, with one upstream DC dependency.**

The root cause is in `cluster-bootstrap.js`, specifically the `bootstrapViaFacade()`
path (lines 269–428). The `RedisPeerRegister` is created and registered AFTER
`Cluster.create()` + `cluster.start()` have already run (line 343: `await
tryCreatePeerRegister(opts, nodeId, logger)` is the last major call before the return
block). By the time the register is available to query, the cluster has already
bootstrapped with an empty peer list and the gossip mesh has zero known contacts.

The concrete one-line fix: in `bootstrapViaFacade()`, call `RedisPeerRegister.listPeers()`
**before** constructing the cluster and pass the addresses to `clusterConfig.transport`:

```js
// Before Cluster.create():
const earlyRegister = new RedisPeerRegister({ redisClient, env, nodeId, advertisedAddr, ... });
const seedPeers = await earlyRegister.listPeers().catch(() => []);
clusterConfig.transport.seedNodes = seedPeers.map(p => p.advertisedAddr).filter(Boolean);
```

The upstream dependency: DC's `Cluster.create()` (the `size === 1` facade path) needs
to accept `transport.seedNodes` and dial those addresses during its gossip bootstrap.
This is a DC internal — it currently ignores `seedNodes` in the facade path. If DC can
accept this, the fix is purely in `cluster-bootstrap.js`. If not, the workaround is an
env-var-based seed list (`WSG_SEED_NODES=host:port,...`) which the operator sets per
environment. Either path is ~4h of WSG work.

**Not a multi-file re-arch.** The detection logic in `cluster-health.js` is correct and
well-tested. The problem is the temporal ordering of peer-register construction vs cluster
bootstrap, not the health logic itself.

---

## Appendix: Relevant Files

- `packages/lvs-client/src/client.js` — LvsClient lifecycle, subscriber dedup gate
- `packages/lvs-client/src/whep.js` — WhepSubscriber, 425 retry, no ICE-restart
- `packages/lvs-client/src/whip.js` — WhipPublisher, no reconnect on failure
- `packages/lvs-client/src/discovery.js` — StageDiscovery WS reconnect (1s fixed, no backoff)
- `packages/lvs-client/src/index.d.ts` — typed surface, `connectionQualityChanged` declared but no emitter
- `packages/lvs-client/test/integration.test.js` — integration tests, env-gated, excluded from npm test
- `src/handlers/api/index.js` — API route surface, `GET /api/ice-servers` without auth
- `src/api/channels/index.js:1072` — WHEP PATCH (trickle ICE), server-side ICE-restart supported
- `src/api/ice-servers.js` — TURN credential minting, no auth gate
- `websocket-gateway/src/cluster/cluster-bootstrap.js:269` — `bootstrapViaFacade`, peer-register after boot
- `websocket-gateway/src/cluster/cluster-bootstrap.js:513-518` — explicit comment about seedNodes limitation
- `websocket-gateway/src/cluster/cluster-health.js` — split-brain logic, correct
- `websocket-gateway/src/core/node-manager.js:270` — `_refreshClusterHealthSnapshot`, reads gossipPeers
- `websocket-gateway/.agent/MIGRATION-VNL-TO-LVS.md` — VNL→LVS migration plan
- `.agent/IVS-CONTROL-PLANE-AUDIT-2026-05-30.md` — IVS control-plane gap list (SendEvent, CreateStage params, etc.)
- `event-catalog/src/declarations/recording-profiles.ts` — only LVS-touching catalog file
- `event-catalog/src/declarations/client-frames.ts:514` — `ws.videohangout.*` declared, but `producer.added` / stage-WS events absent
