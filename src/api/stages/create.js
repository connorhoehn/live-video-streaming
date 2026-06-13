// POST /api/stages
// Auth: OPS_TOKEN (falls back to ADMIN_TOKEN — see src/auth/opsAuth.js).
// Body: {
//   name?: string,
//   autoParticipantRecordingConfiguration?: { storageConfigurationArn: string },
//   participantTokenConfigurations?: any[],   (accepted, ignored — future)
// }
//
// IVS CreateStage parity (audit finding #2 / Wave 8 IVS Layer C).
//
// VNL replenish-pool.ts calls CreateStageCommand and reads:
//   response.stage.arn
//   response.stage.endpoints.whip
//   response.stage.endpoints.events
//
// LVS Stages are thin wrappers over LVS Channels.  A new channel is created
// via channelStore and the response is mapped to the IVS Stage envelope.
// Endpoints are templated from LVS_BROWSER_URL (same env used elsewhere to
// construct WHIP/WHEP URLs).
//
// IVS CreateStage response envelope:
//   {
//     "stage": {
//       "arn":       "arn:local:ivs:stage/<uuid>",
//       "name":      "...",
//       "endpoints": {
//         "whip":   "https://host/api/channels/<channelArn>/whip",
//         "events": "wss://host/api/channels/<channelArn>/ws"
//       },
//       "autoParticipantRecordingConfiguration": { "storageConfigurationArn": "..." } | null,
//       "createTime": "2026-06-13T..."
//     }
//   }

'use strict';

const crypto = require('crypto');
const { createWithRetry } = require('../channels/createRetry');

// Derive the externally-reachable base URL for WHIP / WS endpoint templating.
// Priority: LVS_BROWSER_URL env var → http://localhost:<PORT>.
// Mirrors the logic in src/app.js that stamps browserUrl into cluster metadata.
function _browserUrl() {
  return (
    process.env.LVS_BROWSER_URL ||
    `http://localhost:${process.env.PORT || 3001}`
  );
}

// Convert an http(s) URL to ws(s) for the events endpoint.
function _wsUrl(httpBase) {
  return httpBase.replace(/^http(s?):/, 'ws$1:');
}

module.exports = function createStageHandler(deps = {}) {
  const { channelStore, channelRouter } = deps;

  return async (req, res) => {
    const body = req.body || {};

    // Name is optional per the IVS spec; default to a UUID-derived slug.
    const name = (typeof body.name === 'string' && body.name.trim()) || null;

    // autoParticipantRecordingConfiguration — echoed back in the response.
    // storageConfigurationArn is stored on the underlying channel's
    // recordingConfiguration so the Lambda's ARN reference round-trips.
    const autoParticipantRecordingConfiguration =
      body.autoParticipantRecordingConfiguration &&
      typeof body.autoParticipantRecordingConfiguration === 'object'
        ? body.autoParticipantRecordingConfiguration
        : null;

    // channelStore is required for stage creation.  In tests that don't need
    // the persistence path (auth tests, shape tests) deps may be stubbed.
    if (!channelStore) {
      return res.status(503).json({ error: 'channelStore not available' });
    }

    let channel;
    try {
      channel = await createWithRetry(
        channelStore,
        {
          name: name || undefined,
          type: 'STANDARD',
          // Map autoParticipantRecordingConfiguration to the channel's
          // recordingConfiguration so it's persisted and visible to the
          // recording subsystem. storageConfigurationArn is surfaced as-is
          // so the Lambda's round-trip reads it back from the stage response.
          recordingConfiguration: autoParticipantRecordingConfiguration
            ? { storageConfigurationArn: autoParticipantRecordingConfiguration.storageConfigurationArn }
            : undefined,
        },
        {}
      );
    } catch (err) {
      return res.status(500).json({ error: err && err.message });
    }

    // Eagerly pre-claim ownership on the originating pod (same pattern as
    // POST /api/channels) so the first WHIP doesn't 503 waiting for lazy claim.
    if (channelRouter && typeof channelRouter.claim === 'function') {
      channelRouter
        .claim(channel.arn)
        .catch(() => {
          /* best-effort — lazy-claim path handles failures */
        });
    }

    // Mint a Stage ARN distinct from the channel ARN so callers can
    // tell Stage identifiers apart from Channel identifiers.  The channel
    // ARN is embedded in the endpoint URLs so the caller can drive WHIP.
    const stageId = crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const stageArn = `arn:local:ivs:stage/${stageId}`;

    const base = _browserUrl().replace(/\/$/, '');
    const encodedChannelArn = encodeURIComponent(channel.arn);

    const endpoints = {
      whip: `${base}/api/channels/${encodedChannelArn}/whip`,
      events: `${_wsUrl(base)}/api/channels/${encodedChannelArn}/ws`,
    };

    // Include RTMP ingest URL if RTMP is enabled (LVS_RTMP_HOST or derived
    // from the browser URL host + port 1935).
    const rtmpHost = process.env.LVS_RTMP_HOST;
    if (rtmpHost) {
      endpoints.rtmp = `rtmp://${rtmpHost}:${process.env.LVS_RTMP_PORT || 1935}/live`;
    }

    const createTime = channel.createdAt || new Date().toISOString();

    const stage = {
      arn: stageArn,
      name: channel.name,
      endpoints,
      createTime,
      // Echo autoParticipantRecordingConfiguration so VNL can read it back.
      autoParticipantRecordingConfiguration: autoParticipantRecordingConfiguration || null,
      // Surface the underlying channel ARN so callers that need to interact
      // with the channel directly (e.g. participant-token minting) have a
      // stable reference without parsing the WHIP URL.
      channelArn: channel.arn,
    };

    return res.status(200).json({ stage });
  };
};
