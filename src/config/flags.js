// Feature-flag registry for live-video-streaming.
//
// Migration flags (COORDINATION_KERNEL, COORDINATION_MEMBERSHIP,
// COORDINATION_WORKERS, IS_COORDINATOR) have been removed — distributed-core
// is the only coordination mode. The flags below are permanent runtime
// toggles, not migration gates.
//
// IMPORTANT: this module exposes parsed values at require-time. Tests that
// flip env vars must `delete require.cache[require.resolve('./flags')]`
// before re-requiring.

function flag(name, defaultValue) {
  const v = process.env[name];
  if (v == null) return defaultValue;
  const t = String(v).toLowerCase();
  return t === 'on' || t === 'true' || t === '1' || t === 'yes';
}

function strFlag(name, defaultValue, allowed) {
  const v = process.env[name];
  if (v == null) return defaultValue;
  if (allowed && !allowed.includes(v)) {
    throw new Error(`flags: ${name}=${v} not in [${allowed.join(',')}]`);
  }
  return v;
}

module.exports = {
  // Placement strategy for channel → node assignment.
  // 'local'        — always assign to the receiving pod (single-node or testing)
  // 'hash'         — consistent-hash by ARN (stable across restarts)
  // 'least-loaded' — route to the pod with the lowest peerLoad score
  COORDINATION_PLACEMENT: strFlag('COORDINATION_PLACEMENT', 'local', ['local', 'hash', 'least-loaded']),

  // WAL-backed registry (phase-4 upgrade). Default off until explicitly rolled.
  COORDINATION_WAL:           flag('COORDINATION_WAL', false),

  // S3 recording backend (requires AWS_* env credentials).
  COORDINATION_RECORDINGS_S3: flag('COORDINATION_RECORDINGS_S3', false),

  // Feature toggles
  HLS_INBAND_METADATA_ENABLED: flag('HLS_INBAND_METADATA_ENABLED', false),
  RECORDING_GC_ENABLED:        flag('RECORDING_GC_ENABLED', true),
  // WHEP (POST / PATCH / layers / DELETE) needs a credential for the arn —
  // participant JWT of any role, stream key, admin or playback token. On by
  // default since 2026-11-07; set false only for an anonymous public stage.
  WHEP_REQUIRE_AUTH:           flag('WHEP_REQUIRE_AUTH', true),

  // Cluster-aware RoomMembership SREM sweep. Default flipped to ON
  // 2026-06-10 after Wave 6 cluster test #3 observed 43 cumulative
  // sfu_pipe_orphan_targets — stale tombstones accumulating because the
  // 2× ttlSec window wasn't aggressive enough. Singleton leader runs a
  // 30s SCAN sweep that SREMs any podId not in the dcore ALIVE set,
  // shrinking the eviction window to ~one tick after FailureDetector
  // marks the peer dead. See src/cluster/RoomMembership.js
  // _runClusterSweep for the algorithm.
  RM_DEAD_POD_SWEEP_ENABLED:   flag('RM_DEAD_POD_SWEEP_ENABLED', true),

  // Wave 7 — HS256 deprecation gate.
  // When false (the default since the 2026-11-06 security review), HS256
  // JWTs signed with JWT_SECRET are rejected at the bearerAuth verifyAny path
  // and callers must use RS256/JWKS participant tokens. The HS256 path checks
  // no audience or issuer, so any token signed with the shared secret was a
  // credential for whatever arn it named. Set LVS_JWT_HS256_ALLOWED=true only
  // for a legacy caller during a migration window.
  LVS_JWT_HS256_ALLOWED:       flag('LVS_JWT_HS256_ALLOWED', false),

  // Wave 8 Stream 8.1 — channel-store bucket index.
  // When true (default), channelStore.list() reads from the 64-bucket SET
  // index instead of issuing a blocking KEYS 'channel:*' scan. Writes always
  // dual-write to both schemas so the bucket is warm before the flag is ever
  // checked. Flip to false to fall back to the legacy KEYS path during a
  // migration window (e.g. if bucket skew is detected).
  CHANNEL_STORE_USE_BUCKET:    flag('CHANNEL_STORE_USE_BUCKET', true),

  // Wave 8 Stream 8.2 — TapManager bucket-index read path.
  //
  // When true (default), listAllFromRedis() and restoreFromRedis() read from
  // the 64-slot bucket SET index (`tap:bucket:<N>`) instead of issuing a
  // blocking `KEYS tap:*` scan.  Writes always dual-write to both schemas so
  // the bucket is warm before the flag is ever consulted.  Flip to false to
  // revert to the KEYS scan path for debugging.
  TAP_MANAGER_USE_BUCKET:      flag('TAP_MANAGER_USE_BUCKET', true),

  // Wave 8 Security P0 — JWT-in-query-param deprecation gate (AUDIT-SECURITY-2026-06-13 #1).
  //
  // When true, playbackAuth and chatWsServer still accept ?token=
  // query params for backwards compat. Each use bumps lvs_auth_query_token_total
  // and logs a rate-limited deprecation warning.
  //
  // When false, ?token= is rejected with 401 so operators can enforce
  // Bearer-header-only auth. Flip to false once clients have migrated
  // (confirm lvs_auth_query_token_total has been at zero for ≥1 week).
  // Off by default since 2026-11-07: HLS/WHEP players send the credential as
  // `Authorization: Bearer` (hls.js xhrSetup / fetch headers; WHEP is a
  // fetch). Recording media GETs take a playback token in ?token= regardless
  // (src/auth/channelAuth.js) because a <video src> cannot send headers.
  LVS_LEGACY_QUERY_TOKEN_ENABLED: flag('LVS_LEGACY_QUERY_TOKEN_ENABLED', false),
};
