# Backlog progress

Tracks work against `docs/BACKLOG.md`. Commits are local on `main` and not pushed.

## Done

| ID | Commit | What changed |
|---|---|---|
| SEC-2 | ff6ad5d | Recording media routes validate `recordingId` and keep resolved paths inside the channel directory. Bad ids now return 400. |
| SEC-3 | ff6ad5d | Stream-key rotation requires the stream key or admin token; publisher JWTs get 403. |
| BUG-1 | ff6ad5d | Channel DELETE checks existence first and closes the channel's transports (`TransportManager.closeRoomTransports`). |
| SEC-1 | (chat batch) | Chat socket rejects the upgrade with 403 unless the token's `arn` matches the URL. |
| BUG-4 | (chat batch) | Cross-pod dedup keys on a per-publish nonce, and delete removes the message from Redis history. During a rolling deploy old pods still drop cross-pod deletes. |
| BUG-5 | (chat batch) | Permanent bans persist (no null hash field); banned users are closed with 4003 on every pod; the ban frame is no longer forwarded to clients. The chatBans test was already green, so it was not the cause of that known-red entry. |
| BUG-2 | ff6ad5d | Tap DELETE matches on `tapId`; restored taps keep their original id. |

## Skipped

| ID | Why |
|---|---|

## Needs Connor

| ID | Decision required |
|---|---|
