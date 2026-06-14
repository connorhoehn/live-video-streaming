# WSG Integration Scope — 2026-06-13

> Read-only audit. No WSG source edits from this session.
> Source files audited: `frontend/`, `src/`, `e2e/`, `frontend/package.json`.

---

## 1. State of LVS Today

As of 2026-06-13 LVS has closed a substantial backlog of data-plane correctness
items. The F1/F10 DTLS fingerprint guard (`callEvents.js`, `webrtcEvents.js`)
rejects echo-fingerprint connects at the SFU layer, which was the root cause of
intermittent black-screen on WHIP connect. The IVS-shape session response
envelopes are wired (`/api/stages`, `/api/chat-rooms`, participant-token field
`response.participantToken`), though WSG goes through `platform-api` for session
join and never reads these fields directly. The recording-list single-publisher
bug is fixed — DM call recordings (`dm:` lobbies with one publisher) now persist
and surface in `GET /api/recordings`. A new `GET /recordings/:id/composed-url-current`
endpoint re-derives a fresh S3 presigned `composedUrl` for aged-out recordings.
`TranscriptionJobEnqueuer` is wired in `app.js`; the SQS enqueue fires after
`recording.completed` when the `recordingProfile` carries `transcribe: true`. The
crash-recovery path for mediasoup worker failures is feature-flagged off.

WSG currently uses a `file:` pin to `packages/lvs-client` and `packages/lvs-react`,
so it picks up every LVS SDK change on `npm install` without a semver gate. The
`useRecordingState` hook still polls `platform-api` every 5 s; the WS-push
`recording.state.changed` frame that LVS already emits via `streamEventsHub` is not
yet consumed by the gateway.

---

## 2. What WSG Needs to Adopt

### 2a. Migrate `useRecordingState` from poll to WS push

`frontend/src/hooks/useRecordingState.ts` polls `platform-api /api/video/sessions/:id/recording`
every 5 s. LVS already emits `recording.state.changed` frames on the stage-WS
connection that lvs-client exposes as the `recordingStateChanged` event on
`LvsClient`. `HangoutOverlay.tsx:962` has a comment acknowledging the follow-up
("future iteration replaces the poll"). The WS push is lower latency and removes
the N-participant × 5 s fan-out load. This is a WSG-only change; no LVS work
required.

### 2b. Wire the `composed-url-current` re-resolution endpoint

`RecordingsPage.tsx` fetches `playback-token` once per selected recording and
displays whatever `composedUrl`/`playlistUrl` the DDB row carries. S3 presigned
URLs expire (typically 1 h). A user who opens the recordings page in the second
hour of a call sees a 403 on the video src. LVS shipped `GET /api/channels/:arn/recordings/:id/composed-url-current`
(proxy-able via platform-api) to re-derive a fresh URL on demand. WSG's
`RecordingsPage.tsx` should call this endpoint when `playback.expiresAt` has
passed, or when the platform-api playback-token call already proxies to it. Zero
WSG grep hits for `composed-url-current` confirm it is not adopted yet.

### 2c. Surface `transcriptStatus` in recordings list UI

`useVideoSessions.ts` type declares `transcriptStatus?: 'pending' | 'processing' | 'available' | 'failed'`
and `VideoHistoryPanel.tsx:143` already renders it. But the `RecordingSummary`
type in `RecordingsPage.tsx` omits `transcriptStatus` — the field is not fetched
or shown on the primary recordings page even though `useTranscript` exists. Now
that `TranscriptionJobEnqueuer` is wired on the LVS side and the transcript
pipeline is operational, WSG should add `transcriptStatus` to the
`/api/recordings` list response shape and show a chip or progress indicator on
the `RecordingList` card so users know a transcript is incoming.

### 2d. Drop the legacy `transcribe: boolean` call path

`HangoutOverlay.tsx:1490` passes `{ recordingProfile: 'hangout' }` when
`localStorage.lvs:transcribe === '1'`, which is correct. But `useVideoCall.ts:71`
still exposes `transcribe?: boolean` in the `startCall` signature, and the comment
says "one back-compat release window." The back-compat window should close now
that ADR-002 is fully wired end-to-end. Delete the `transcribe` boolean path in
`useVideoCall.startCall` and the `platform-api` fallback mapping
(`transcribe:true → recordingProfile:'hangout'`) to prevent it from silently
diverging from the registry definition.

### 2e. Unblock `recording-composed-playback.spec.ts`

`e2e/tests/calls/recording-composed-playback.spec.ts` is gated by:
```
test.skip(true, 'compose-on-end is in flight on a sibling agent...')
```
The LVS recording-list bug fix (single-publisher recordings now persist) and
`composedUrl` being populated by the webhook mean this spec can now run end-to-end
for single-publisher DM calls. Remove the `.skip` conditional branch that fires
when `!composedUrl && !playlistUrl` and replace with an assertion that at least
one of the two is present after the webhook pipeline completes.

---

## 3. Audits WSG Should Run

### 3a. DTLS fingerprint guard regression test (mirrors LVS F1/F10)

LVS ships a guard rejecting WHIP/WHEP connects that echo the SFU's own
fingerprint back. WSG's `lvs-client` is a `file:` symlink, so it always gets the
latest guard behavior. However, WSG has no e2e or unit test that deliberately
sends an echoed fingerprint and asserts a `4xx` response rather than a silent
black-screen. Add a single test in `e2e/tests/calls/` using the raw SDP offer
path (like `quota-counters.spec.ts` does for WHIP) that sends
`sfuDtlsParameters` back as `clientDtlsParameters` and asserts the server
returns a 400/422 with a human-readable error body.

### 3b. Auth-gate gap on browser-direct LVS routes (mirrors Wave 8 H2-2)

`gatewayApi.ts:163-175` calls `GET /api/channels/:arn/ready` and `GET /api/channels`
directly against `VITE_VIDEO_ENDPOINT`, bypassing platform-api's auth stack
entirely. LVS has no auth gate on these two routes. The audit doc
`AUDIT-CROSS-REPO-2026-06-13.md §3` documents this: "Any PA-side auth model
change that tries to centralize channel access control will not cover these two
browser→LVS direct calls." WSG should file a question to LVS: should these
routes be protected? In the interim, WSG should audit whether a rogue browser
can enumerate all active channels by probing `VITE_VIDEO_ENDPOINT/api/channels`
without any credential.

### 3c. `expiresAt` display-only vs auto-refresh gap

`RecordingsPage.tsx:355` shows "Token expires HH:MM:SS" as display text but
never auto-refreshes the playback token when it expires. A user who opens
`/recordings` and leaves the page open for >1 h will get a 403 on the `<video>`
src without any UI feedback. This mirrors the same TTL risk that LVS's
`/composed-url-current` endpoint was added to solve. Add a timer-based
re-fetch of `playback-token` triggered ~5 min before `expiresAt`.

### 3d. WS fingerprint audit — callEvents vs webrtcEvents inversion risk

LVS `callEvents.js` and `webrtcEvents.js` both carry `assertNotEchoedFingerprint`.
WSG backend's `CallService` and `server.ts` do not touch DTLS at all (signaling
only). However, WSG's `callEvents`-adjacent message handlers (`type: 'call'` WS
frames) should be audited for inverted-parameter risks analogous to what the LVS
F1/F10/F7 findings uncovered: where field names are similar enough that a
caller-ID or target-ID could be passed in the wrong position. The `CallService.normalizeTargetUserIds`
path is a concrete candidate — audit whether `callerId` vs `targetUserIds` is
ever transposed in the `handleCallEvent` caller sites.

---

## 4. Hub Tasks Proposed

**Task WSG-1: Replace `useRecordingState` poll with stage-WS push**
> Consumer: `HangoutOverlay.tsx`. Subscribe to `recordingStateChanged` event on the
> `LvsClient` instance already owned by `HangoutRoom`. Remove the 5-s `setInterval`
> in `useRecordingState`. Gate behind feature-flag if needed for rollback safety.
> Acceptance: `recording-pill-only-while-live.spec.ts` still green; no 5-s poll
> visible in network tab during an active call.

**Task WSG-2: Wire `composed-url-current` re-resolution + auto-refresh in `RecordingsPage`**
> Call `GET /api/channels/:arn/recordings/:id/composed-url-current` (via platform-api
> proxy) when `playback.expiresAt` is within 5 min or has passed. Surface the
> refreshed URL to `<RecordingPlayer>`. Remove the stale-expiry display-only chip
> or replace it with a live countdown that triggers the re-fetch automatically.
> Acceptance: `recording-composed-playback.spec.ts` `.skip` removed; plays back
> after token expiry window.

**Task WSG-3: Enable `recording-composed-playback.spec.ts`**
> Remove the `SKIPPED_PENDING_COMMIT` guard. The single-publisher recording bug
> (LVS side) is fixed — `composedUrl` now lands on the DDB row for DM calls.
> Assert `body['composedUrl'] ?? body['playlistUrl']` is truthy within 30 s of
> call end. This closes the last `.skip` in the calls e2e suite.

**Task WSG-4: Drop `transcribe: boolean` legacy path in `useVideoCall` + platform-api**
> Delete the `transcribe?: boolean` option from `startCall`. In platform-api,
> remove the `transcribe:true → recordingProfile:'hangout'` map. Update
> `HangoutOverlay.tsx:1490` to read from the `RECORDING_PROFILES` registry
> entry directly (no change to behavior — just drops the boolean shim). Acceptance:
> `transcribe` key never reaches the LVS `POST /api/sessions` body; existing
> `hangout` profile callers unaffected.

**Task WSG-5: Add DTLS echo-fingerprint negative test in e2e harness**
> Mirror LVS's `test/dtls-regression-contract.test.js`. Send a WHIP SDP offer
> where `clientDtlsParameters` is set to the value from `sfuDtlsParameters`
> (the SFU's own cert). Assert the response is `400`/`422` with a body containing
> `echoed` or `fingerprint`. This test exercises the guard added in LVS F1/F10
> and ensures a lvs-client SDK regression doesn't silently re-introduce the
> black-screen failure.

---

## 5. Open Questions for the Operator

1. **Auth on browser-direct LVS routes.** `GET /api/channels/:arn/ready` and
   `GET /api/channels` are unauthenticated LVS routes that the WSG frontend hits
   directly, bypassing platform-api. Should LVS add an auth gate (participant JWT
   or admin token)? Or should platform-api proxy these and add auth there? Neither
   currently has a ticket.

2. **lvs-react publish strategy.** `packages/lvs-react` has no `publishConfig`
   for GitHub Packages and no semver gate (only a `file:` pin from WSG). If a
   second consumer of `lvs-react` appears (e.g., a mobile web harness), the lack
   of a published artifact breaks their install. Should LVS publish `lvs-react`
   to GitHub Packages in the same pass as `lvs-client`, or is `file:` acceptable
   indefinitely?

3. **Crash recovery feature flag.** LVS's mediasoup worker crash-recovery is
   feature-flagged off (`RECORDING_CRASH_RECOVERY_ENABLED`). If WSG e2e runs in
   an environment where workers are more likely to crash (CI nodes with less RAM),
   should the flag be on for e2e? Or should the tests explicitly exclude
   crash-scenario specs until the flag is promoted to default-on?

4. **`dm:` recording visibility scope.** `dm-recording-in-list.spec.ts` asserts
   Hank can see recordings with `lobbyName.startsWith('dm:')`. Should Bob (the
   other participant) also see the same recording in his `/api/recordings` list?
   The spec only checks Hank's view. If platform-api only writes one DDB row
   (for the creator), Bob's recordings page will be empty for DM calls.

5. **`recording.state.changed` fan-out to gateway WS.** The LVS stage-WS already
   pushes this to subscribed lvs-clients. Should the gateway also fan the event
   out over its own WS connection so non-call participants (e.g., a room sidebar)
   can show a "Recording in progress" indicator without opening a stage-WS
   subscription? Scope question for the operator — currently no consumer requires
   it but the transcription-status UI in `VideoHistoryPanel` could benefit.
