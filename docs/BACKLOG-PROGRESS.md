# Backlog progress

Tracks work against `docs/BACKLOG.md`. Commits are local on `main` and not pushed.

## Done

| ID | Commit | What changed |
|---|---|---|
| SEC-2 | ff6ad5d | Recording media routes validate `recordingId` and keep resolved paths inside the channel directory. Bad ids now return 400. |
| SEC-3 | ff6ad5d | Stream-key rotation requires the stream key or admin token; publisher JWTs get 403. |
| BUG-1 | ff6ad5d | Channel DELETE checks existence first and closes the channel's transports (`TransportManager.closeRoomTransports`). |
| SEC-11 | b8ce141 | Transcription worker sends the LVS token only to allowlisted origins (`LVS_TOKEN_ORIGINS`), confines `file://` to `RECORDING_DIR`, restricts `s3://` to `S3_ALLOWED_BUCKETS`, validates job ids. The audit's redirect-leak sub-claim was false (httpx already strips the header). Non-allowlisted http(s) URLs are still fetched, without the token. |
| SEC-12 | b8ce141 | Live-captions requires `X-Live-Captions-Secret` on every POST and will not start without `LIVE_CAPTIONS_SHARED_SECRET` unless `INSECURE_DEV_MODE=true`. **Callers must send the header — see Needs Connor.** |
| SEC-1 | 2f03880 | Chat socket rejects the upgrade with 403 unless the token's `arn` matches the URL. |
| BUG-4 | 2f03880 | Cross-pod dedup keys on a per-publish nonce, and delete removes the message from Redis history. During a rolling deploy old pods still drop cross-pod deletes. |
| BUG-5 | 2f03880 | Permanent bans persist (no null hash field); banned users are closed with 4003 on every pod; the ban frame is no longer forwarded to clients. The chatBans test was already green, so it was not the cause of that known-red entry. |
| BUG-2 | ff6ad5d | Tap DELETE matches on `tapId`; restored taps keep their original id. |

## Skipped

| ID | Why |
|---|---|

## Needs Connor

| ID | Decision required |
|---|---|
| SEC-12 | **Action in platform-api (sibling repo, not edited):** `src/routes/voiceCapture.ts:139-150` and its `/dictate/*` calls must send `X-Live-Captions-Secret`. Until then run the live-captions sidecar with `INSECURE_DEV_MODE=true` or dictation gets 401. The LVS tap sender (`src/taps/TapManager.js:504,664`) is being updated in this repo as a follow-up. |
