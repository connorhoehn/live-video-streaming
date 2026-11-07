// GET /api/recordings/:id/composed-url-current?arn=<channelArn>
// Auth: admin token OR stream-key (same tier as playback-token mint).
//
// Cross-repo drift fix (AUDIT-CROSS-REPO-2026-06-13 #3).
//
// platform-api stores `composedUrl` in DDB when the `recording.completed`
// webhook lands.  It constructs the URL as:
//   ${VIDEO_PUBLIC_URL}/api/channels/:arn/recordings/:id/segments/:file
// where VIDEO_PUBLIC_URL is the LVS cluster's externally-reachable base URL.
//
// If LVS_BROWSER_URL changes (hostname rotation, path-prefix change) all
// pre-existing DDB rows retain the stale URL, so every historical recording
// renders a broken <video src> on the WSG recordings page.
//
// This endpoint lets platform-api re-derive the CURRENT composedUrl at
// playback-token time — without touching DDB — by re-running the same
// URL template against the live cluster's LVS_BROWSER_URL.  The caller
// substitutes the freshly-derived URL for the stored one before responding
// to the FE.
//
// URL template (mirrors platform-api routes/recordings.ts:217):
//   ${_browserUrl()}/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/segments/${encodeURIComponent(filename)}
// where `filename` is derived from the recording's composedSegment.key
// (preferred) → segments[0].key → 'composed.mp4' literal fallback.
//
// Response 200:
//   { composedUrl, playlistUrl, arn, recordingId }
// playlistUrl is an alias of composedUrl for backward-compat with FE callers
// that still read `playlistUrl` from the PA playback-token response.
//
// Response 404: recording not found (unknown arn or recordingId).
// Response 401: missing / bad auth.
// Response 400: arn query param missing.

'use strict';

const { safeEqual } = require('../../auth/safeEqual');
const log = require('../../log').child({ subsystem: 'api-recordings-composed-url' });

// Priority: LVS_BROWSER_URL env var → http://localhost:<PORT>.
// Mirrors the logic in src/api/stages/create.js and src/app.js.
function _browserUrl() {
  return (
    process.env.LVS_BROWSER_URL ||
    `http://localhost:${process.env.PORT || 3001}`
  );
}

// Derive the playback filename from a recording record.
// Matches the file-picking order in platform-api routes/recordings.ts:207-216:
//   composedSegment.key → segments[0].key → 'composed.mp4' literal
function _playbackFilename(record) {
  const composedKey =
    record.composedSegment?.key ??
    record.composedSegment?.url;
  const firstSegmentKey =
    (record.segments && record.segments[0]?.key) ??
    (record.segments && record.segments[0]?.url);
  const playbackKey = composedKey ?? firstSegmentKey ?? 'composed.mp4';
  // Strip any <arnSafe>/<recordingId>/ prefix — keep only the basename.
  return playbackKey.split('/').pop() || 'composed.mp4';
}

// Build the canonical composed URL from the current cluster's external base.
function _composeUrl(base, arn, recordingId, filename) {
  const trimmed = base.replace(/\/+$/, '');
  return `${trimmed}/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/segments/${encodeURIComponent(filename)}`;
}

// Synchronous admin-token check — mirrors src/auth/adminAuth.js.
function _isAdmin(req) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return false;
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return Boolean(m && safeEqual(m[1].trim(), expected));
}

/**
 * Factory — returns the [auth, handler] pair.
 *
 * @param {object} deps
 * @param {object} [deps.channelStore]      — used for stream-key lookup
 * @param {object} [deps.recordingManager]  — provides listRecordings(arn)
 */
module.exports = function composedUrlHandler(deps = {}) {
  const { channelStore, recordingManager } = deps;

  // Auth:
  //   Tier 1 (sync): ADMIN_TOKEN bearer — wildcard, no ARN gate.
  //   Tier 2 (async): stream-key lookup via channelStore.resolveByKey()
  //     against the ?arn query param.
  //   Else: 401.
  //
  // Intentionally does NOT attempt RS256/HS256 JWT verification here:
  //   - platform-api always calls with ADMIN_TOKEN; that covers the primary
  //     consumer.
  //   - stream-key covers a channel publisher calling on their own recording.
  //   - Participant JWTs are minted per-session; recordings outlive sessions
  //     so old JWTs would be expired by playback-token time anyway.
  async function auth(req, res, next) {
    if (_isAdmin(req)) {
      req.authMode = 'admin';
      return next();
    }

    const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!m) {
      return res.status(401).json({ error: 'admin token required' });
    }
    const tok = m[1].trim();

    if (channelStore && typeof channelStore.resolveByKey === 'function') {
      try {
        const arn = (req.query.arn || '').replace(/\/+$/, '');
        const ch = await channelStore.resolveByKey(tok);
        if (ch && ch.arn === arn) {
          req.channel = ch;
          req.authMode = 'streamKey';
          return next();
        }
      } catch (_) { /* fall through */ }
    }

    return res.status(401).json({ error: 'admin token required' });
  }

  async function handler(req, res) {
    try {
      const recordingId = req.params.id;
      // arn may come as query param or path segment — support both to be
      // resilient to caller routing conventions.
      const arn = (req.query.arn || req.params.arn || '').replace(/\/+$/, '');

      if (!arn) {
        return res.status(400).json({ error: 'arn query parameter is required' });
      }
      if (!recordingId) {
        return res.status(400).json({ error: 'recording id path parameter is required' });
      }

      // Look up the recording to confirm it exists and to derive the
      // correct playback filename from composedSegment.key.
      let record = null;
      if (recordingManager) {
        try {
          const all = await recordingManager.listRecordings(arn);
          record = (all || []).find((r) => r && r.recordingId === recordingId) || null;
        } catch (err) {
          log.warn({ arn, recordingId, err: err.message }, 'listRecordings failed in composed-url lookup');
        }
      }

      if (!record) {
        return res.status(404).json({ error: 'recording not found', arn, recordingId });
      }

      const base = _browserUrl();
      const filename = _playbackFilename(record);
      const composedUrl = _composeUrl(base, arn, recordingId, filename);

      log.info({ arn, recordingId, filename, composedUrl }, 'composed-url-current served');

      return res.status(200).json({
        composedUrl,
        // playlistUrl alias — backward-compat with FE callers that still read
        // `playlistUrl` from the platform-api playback-token response shape.
        playlistUrl: composedUrl,
        arn,
        recordingId,
      });
    } catch (err) {
      log.error({ err: err.message }, 'composed-url-current handler error');
      return res.status(500).json({ error: err.message });
    }
  }

  return [auth, handler];
};
