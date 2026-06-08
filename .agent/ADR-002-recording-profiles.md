# ADR-002: Channel Recording Profiles

**Status:** Accepted
**Date:** 2026-06-08
**Supersedes:** the ad-hoc `composePerPeer` + `transcribe` boolean pair
introduced incrementally during Wave 1/2 of the recording pipeline
rebuild.
**Wave:** 3 of the Recording Pipeline V2 plan in
[ADR-001](./ADR-001-recording-capture-handshake.md).

## Context

Today the recording pipeline carries two channel-level booleans through
the entire stack:

- `composePerPeer` — gates LVS RecordingManager's multi-leg ffmpeg path
- `transcribe` — gates platform-api's post-processing transcription +
  LLM summary

Each lives in 7+ call sites across 3 repos:

- `live-video-streaming/src/services/channelStore.js:24` (allowed keys)
- `live-video-streaming/src/recording/RecordingManager.js:498,1225,1541`
  (consumers + webhook echo)
- `platform-api/src/routes/videoSessions.ts:161-175` (request schema +
  defaults)
- `platform-api/src/routes/lvsWebhooks.ts:520` (webhook consumer)
- `websocket-gateway/frontend/src/hooks/useVideoCall.ts:153-178`
  (startCall signature)
- `websocket-gateway/frontend/src/components/hangout/HangoutOverlay.tsx:1499-1509`
  (localStorage + caller)
- `websocket-gateway/frontend/src/pages/RecordingsPage.tsx:221-248`
  (checkbox UI + persistence)

Every new recording shape we want — `'broadcast'` (IVS-parity live),
`'dm'` (privacy-scoped 1:1), `'masterclass'` (Deepgram + GPT-5 + cold
S3 + 90d retention), `'webinar'` (per-peer + branding overlay) —
requires editing all 7 sites plus extending two booleans into N
booleans. That's a dead-end design.

## Decision

Introduce a first-class **`recordingProfile`** identifier as the single
stored configuration for channel recording. Profiles resolve through a
shared **registry** to a materialized `{composePerPeer, transcribe,
retentionDays, destination, maxLegs}` shape at read time.

### Registry shape

The registry is a single TypeScript const-as-data module declared in
`@connorhoehn/event-catalog/src/declarations/recording-profiles.ts`:

```ts
export const RECORDING_PROFILES = [
  'hangout', 'broadcast', 'dm', 'none', 'custom'
] as const;
export type RecordingProfile = (typeof RECORDING_PROFILES)[number];

export interface RecordingProfileDef {
  profile: RecordingProfile;
  composePerPeer: boolean;
  transcribe: boolean;
  retentionDays: number;
  destination: 'local' | 's3' | 'gcs' | 'azure';
  maxLegs: number;
  overridable: ReadonlyArray<keyof RecordingProfileDef>;
}

export const RECORDING_PROFILE_REGISTRY:
  Record<RecordingProfile, RecordingProfileDef> = {
  hangout:   { profile: 'hangout',
               composePerPeer: true,  transcribe: true,
               retentionDays: 30,  destination: 'local',
               maxLegs: 12, overridable: ['transcribe','destination'] },
  broadcast: { profile: 'broadcast',
               composePerPeer: false, transcribe: false,
               retentionDays: 365, destination: 's3',
               maxLegs: 1,  overridable: ['retentionDays'] },
  dm:        { profile: 'dm',
               composePerPeer: true,  transcribe: false,
               retentionDays: 7,   destination: 'local',
               maxLegs: 2,  overridable: ['transcribe'] },
  none:      { profile: 'none',
               composePerPeer: false, transcribe: false,
               retentionDays: 0,   destination: 'local',
               maxLegs: 0,  overridable: [] },
  custom:    { profile: 'custom',
               composePerPeer: false, transcribe: false,
               retentionDays: 30,  destination: 'local',
               maxLegs: 4,
               overridable: ['composePerPeer','transcribe',
                             'destination','retentionDays','maxLegs'] },
};

export function resolveRecordingProfile(stored: {
  recordingProfile?: RecordingProfile;
  overrides?: Partial<RecordingProfileDef>;
  // legacy fields, kept for back-compat read path
  composePerPeer?: boolean;
  transcribe?: boolean;
}): RecordingProfileDef { /* see synthesis table */ }

export function isRecordingProfile(s: unknown): s is RecordingProfile {
  return typeof s === 'string'
    && (RECORDING_PROFILES as readonly string[]).includes(s);
}
```

### Where it lives

**`@connorhoehn/event-catalog`** — chosen over a new
`@connorhoehn/recording-profiles` package because:

- Three of six consumers (platform-api, WSG src, realtime-modules)
  already pin event-catalog via GitHub SHA → zero new dependency edges
- LVS gains a new `@connorhoehn/event-catalog` runtime dep; the package
  already ships CJS dist via `./dist/index.js`, so `require()` works
- Profile semantics fit event-catalog's existing role: cross-repo
  contracts (queue names, durable event schemas, signal frame schemas)
- Avoids the realtime-modules three-pin gotcha (only adds one new SHA
  pin point — LVS's `package.json`)

### Storage layout

Channel rows in LVS Redis `channel:<arn>` HASH:

- New canonical field: `recordingConfiguration.recordingProfile`
- New companion: `recordingConfiguration.profileVersion` (integer; bumps
  when the registry entry's semantics change; lets in-flight recordings
  finalize under the version they started with)
- Legacy fields (`composePerPeer`, `transcribe`) remain accepted on the
  write path for one release window, but the read path always returns
  a resolved profile.

No DDB schema changes. `platform-api/src/repositories/CallRecordingRepository.ts`
already stores per-recording transcript metadata; recording-input flags
were never persisted there.

### Default precedence chain (final scope — honest)

```
1. Per-call request body override
   (POST /api/video/sessions { recordingConfiguration.recordingProfile })
        ↓ (if absent)
2. Hard-coded platform-api default per route
   ('hangout' for /api/video/sessions, 'none' for unrecognized callers)
        ↓ (if absent)
3. LVS DEFAULT_RECORDING_CONFIG fallback at channelStore
   (recordingProfile: 'none' — safe default for raw /api/channels admin path)
```

Cut from scope:
- **Org-level config** — no org-prefs surface exists; pretending to
  support it adds dead layers.
- **Kind-derived profile** — LVS has no `kind` taxonomy
  (`STANDARD|PRIVATE` is IVS access-control, not workload shape).
  Profile and channel-type stay orthogonal.
- **Admin override UI** — no admin tool exists; the storage-level
  `PUT /recordingConfiguration` covers the side-channel case.

### Backwards-compat strategy

**Read-time synthesis, no backfill.** `resolveRecordingProfile()` checks
for `stored.recordingProfile` first; absence falls back to legacy flag
synthesis:

| Stored flags                                       | Synthesized profile |
| -------------------------------------------------- | ------------------- |
| `{composePerPeer:true,  transcribe:true}`          | `hangout`           |
| `{composePerPeer:true,  transcribe:false}`         | `dm`                |
| `{composePerPeer:false, transcribe:false, enabled:true}` | `broadcast`   |
| `{enabled:false}`                                  | `none`              |
| anything else                                      | `custom` (flags as overrides) |

No read-modify-write at read time. After 2 release windows confirm no
new rows hit the `custom` fallback in dev telemetry, run a one-shot
migration script (`scripts/wave3-migrate-recording-profile.js`) to
rewrite legacy rows with explicit `recordingProfile` fields. Solo
project, dev-only data — migration is cosmetic, not load-bearing.

### Plugin compatibility (Wave 5 hook)

Profile registry entries carry an optional `allowedPluginIds:
ReadonlyArray<string>` field (omitted from the minimum-viable registry
shape above; added when Wave 5's capture-sink plugin contract lands).
Plugins declare `supportedProfiles: ReadonlyArray<RecordingProfile>` at
registration. Activation is the intersection — checked at plugin
registration, not at recording-start time. Asymmetric declaration
catches mismatches before traffic.

For Wave 3's narrower scope: no plugin contract yet. The registry
shape is forward-compatible; future plugin-aware profiles fit without
breaking changes.

### Cross-repo runtime validation

Single `isRecordingProfile()` predicate + `validateRecordingProfile()`
that throws with `ValidationError` on unknown strings. Lives in
event-catalog. Boundaries that call it:

- LVS `channelStore.js` `decodeRecordingConfig()` — read path
- LVS `channelStore.js` `setRecordingConfiguration()` — write path
- platform-api `videoSessions.ts` POST handler
- platform-api `lvsWebhooks.ts` `recording.completed` consumer
- WSG `useVideoCall.ts` — TS literal-union catches typos at compile
  time; runtime validation belongs at the platform-api boundary

### Webhook payload shape

`recording.completed` webhook gains two new fields **alongside** the
existing `transcribe` boolean for one deprecation window:

```js
{
  // ... existing fields (recordingId, segments, tracks, totalSize, …)
  recordingProfile: 'hangout',          // canonical, new
  profileVersion: 1,                    // frozen-at-start snapshot
  composePerPeer: true,                 // denormalized; remove after 2 releases
  transcribe: true,                     // denormalized; remove after 2 releases
}
```

Platform-api `lvsWebhooks.ts` reads `recordingProfile` when present,
falls back to legacy `transcribe` boolean otherwise.

## Implementation plan

| # | Repo            | File / change                                                                          |
|---|-----------------|----------------------------------------------------------------------------------------|
| 1 | event-catalog   | New `src/declarations/recording-profiles.ts`; export from `src/index.ts`; bump version |
| 1 | event-catalog   | Push, capture SHA                                                                       |
| 2 | LVS             | Add `@connorhoehn/event-catalog` dep at pinned SHA                                     |
| 2 | LVS             | `src/services/channelStore.js` — extend `ALLOWED_RECORDING_KEYS`, route reads through `resolveRecordingProfile()` |
| 2 | LVS             | `src/recording/RecordingManager.js` — replace direct flag reads with resolved profile; webhook payload adds `recordingProfile` + `profileVersion` |
| 2 | LVS             | New `test/recording-profiles.test.js` — read-time synthesis matrix                     |
| 3 | platform-api    | Bump event-catalog SHA                                                                  |
| 3 | platform-api    | `src/routes/videoSessions.ts` — accept `recordingProfile` in body; validate; default `'hangout'` |
| 3 | platform-api    | `src/routes/lvsWebhooks.ts` — read `detail.recordingProfile`; fall back to legacy `transcribe` |
| 4 | WSG (src)       | Bump event-catalog SHA in `src/package.json` (gateway pod is not in the recording hot path, so this is a no-op runtime change — bump for type-only imports if any) |
| 4 | WSG (frontend)  | `frontend/src/hooks/useVideoCall.ts` — `startCall({ recordingProfile?: RecordingProfile })`; keep `transcribe` param as deprecated alias for one release |
| 4 | WSG (frontend)  | `frontend/src/components/hangout/HangoutOverlay.tsx` — read `localStorage['lvs:transcribe']` once, map to `'hangout'` profile, then prefer profile selector when present |
| 4 | WSG (frontend)  | `frontend/src/pages/RecordingsPage.tsx` — keep transcribe checkbox UI; persistence becomes profile-aware |
| 5 | LVS             | `scripts/wave3-migrate-recording-profile.js` — idempotent, dry-run-by-default Redis backfill (run later, not required for Wave 3 ship) |

### Test plan

- Unit: `resolveRecordingProfile()` synthesis matrix (all 5 legacy combos)
- Unit: `validateRecordingProfile()` rejects unknown strings, accepts all 5 profiles
- Unit: LVS `channelStore.decodeRecordingConfig()` round-trips both
  legacy flag-only rows and new `recordingProfile`-bearing rows
- Unit: LVS `RecordingManager` consumes resolved profile, not raw flags
- Unit: platform-api `videoSessions.ts` defaults to `'hangout'` profile
  on absent body field
- Unit: platform-api `lvsWebhooks.ts` reads new `recordingProfile`
  field, falls back to `transcribe` boolean
- Integration: pre-existing `scripts/wave2-preflight.js` continues to
  pass with `recordingProfile: 'hangout'` instead of `composePerPeer:
  true`
- E2E: existing hangout flow keeps transcribing (no FE regression)

### Rollback path

If Wave 3 lands and breaks recording in dev:

1. Revert the LVS commit; the read-time synthesis code path stops
   being invoked but the legacy flags it falls back to are unchanged
   in Redis (we never wrote `recordingProfile` for old rows).
2. Revert the platform-api commit; falls back to reading `transcribe`
   boolean as before.
3. Revert the WSG commit; the FE re-emits the legacy `transcribe`
   boolean in the `startCall` payload.

No data shape change is destructive. Migration script (#5) is the only
write — gated behind explicit `--commit` flag, dry-run by default.

## Consequences

**Positive:**
- New profiles ship by editing **one file** in event-catalog +
  bumping the SHA pin in each consumer — no more 7-site refactors.
- The "Transcribe future calls" footgun (per-browser-per-user
  localStorage dictates room-wide transcription for the first user in)
  becomes obsolete once `recordingProfile` is room-scoped.
- Wave 5 (plugin contract) has a clean attachment point — the
  registry's `allowedPluginIds` field extends without breaking.
- Per-recording `profileVersion` snapshot prevents in-flight
  recordings from being silently re-interpreted after a registry
  semantics change.

**Negative:**
- Four repos move in lock-step on the SHA pin. The
  realtime-modules-ship-workflow memory documents the dance; same
  applies here.
- Read-time synthesis adds one function call per channel read. Cost
  is negligible (~µs); flagging in case future profiling surprises.
- Legacy fields remain accepted on the write path for one release
  window, then get rejected. Migration script must run before that.

**Anti-patterns explicitly avoided (per Agent 5 audit):**
- Profile is NOT a bare string with no validator — `isRecordingProfile`
  gates every boundary
- Profile is NOT a mega-config inlined per call-site — only the
  registry resolves to materialized config
- No hardcoded switch statements on profile id — every consumer goes
  through `resolveRecordingProfile()`
- Per-recording `profileVersion` snapshot prevents semantics drift
- Transcription provider and summary provider stay separable — the
  registry has explicit fields for each (added when Wave 5+ ships
  transcription provider variants)

## References

- [ADR-001](./ADR-001-recording-capture-handshake.md) — Recording
  pipeline rebuild (Wave 1)
- [ADR-001 Amendment 2026-06-08](./ADR-001-AMENDMENT-2026-06-08.md) —
  UDP loopback correction (Wave 2)
- [WAVE-2-STATUS-2026-06-08](./WAVE-2-STATUS-2026-06-08.md) — Wave 2
  sub-plan
- Audit synthesis: 5 opus agents, 2026-06-08
  (`tasks/ae86e4b0a2923a23a.output`,
   `tasks/a0968254bf48998d1.output`,
   `tasks/a649fb14780a387ca.output`,
   `tasks/a7a75446ee76e3444.output`,
   + storage-inventory grep replacing agent 2's timed-out output)
