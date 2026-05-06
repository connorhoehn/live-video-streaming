---
name: VNL parity sprint completion - 2026-05-06
description: Completed all open hub tasks in one session; only k8s namespace migration (#1737) remains blocked
type: project
---

Cleared the entire VNL parity backlog in a single autonomous session. 20+ tasks shipped.

**Why:** Full IVS replacement feature parity for `videonowandlater` consumer application.

**How to apply:** Task queue is empty except #1737 (blocked on orchestrator ADR #1735 for k8s namespace migration). When new tasks arrive, pick up from hub as usual.

## What was shipped (all committed to main):

| Task | Feature | Files |
|------|---------|-------|
| 1237 | PiP toggle in ViewerPage | ui/src/features/viewer/ViewerPage.tsx |
| 1242 | Co-host ⭐ badge in HangoutChatPanel | HangoutPage.tsx |
| 1257 | VAPID push dispatcher + email fallback | src/workers/push-dispatcher.js, src/api/me/pushSubscriptions.js |
| 1260 | Custom emoji CRUD + :name: resolver | src/api/channels/emojis.js, src/chat/emojiResolver.js |
| 1269 | QoE history chart | ui/src/features/broadcast/QoEHistory.tsx, src/api/me/qoeHistory.js |
| 1236 | DVR scrub bar | ui/src/features/viewer/DvrScrubBar.tsx |
| 1221 | Stream quality overlay | ui/src/features/broadcast/StreamQualityOverlay.tsx |
| 1246 | Ingest setup wizard | ui/src/features/broadcast/IngestSetupWizard.tsx |
| 1262 | Chat message pinning | src/api/channels/chatPinning.js |
| 1265 | API key issuance | src/auth/apiKeys.js, src/api/admin/apiKeys.js |
| 1267 | Account settings page | ui/src/features/settings/SettingsPage.tsx, src/api/me/profile.js |
| 1264 | Audit log viewer | ui/src/features/admin/AuditLog.tsx, src/services/auditLog.js |
| 1263 | Live moderation queue | ui/src/features/admin/ModerationQueue.tsx |
| 1258 | Pre-recorded video upload | src/api/uploads.js, src/workers/upload-transcode.js |
| 1235 | AI agent participant stub | src/services/agentParticipant.js, ui/src/features/hangout/AgentTile.tsx |
| 1232 | Chat presence/typing indicators | src/chat/presence.js, ui/src/features/chat/PresenceIndicator.tsx |
| 1223 | Post-call survey modal | ui/src/features/survey/PostCallSurvey.tsx |
| 1224 | Camera filter tray | ui/src/features/effects/FilterTray.tsx |
| 1225 | Background blur/replacement | ui/src/features/effects/BackgroundTray.tsx |
| 1234 | Scene switcher (canvas) | ui/src/features/broadcast/SceneSwitcher.tsx |
| 1219 | Share link + QR modal | ui/src/features/share/ShareLinkButton.tsx |

## Key patterns established:
- All state in Redis: HASH for records, ZSET for sorted lists, SET for memberships, Stream for audit/analytics
- Backend workers use BLPOP loop pattern (push-dispatcher, upload-transcode, etc.)
- UI effects (canvas filters, background, scenes) use rAF + captureStream(30) pattern
- `resolveOwnerId(req)` for auth in all /api/me/* handlers
- CSS custom props: `--accent`, `--surface`, `--surface2`, `--border`, `--text`, `--text-secondary`, `--error`
