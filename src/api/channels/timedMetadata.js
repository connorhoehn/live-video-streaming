const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/timed-metadata   (AWS IVS PutMetadata)
//
// Delivers a payload to everyone watching the live channel:
//
//   - HLS viewers: an `#EXT-X-DATERANGE` tag in the live media playlist,
//     timed to the moment of the call (src/hls/TimedMetadata.js has the wire
//     format; the payload attribute is percent-encoded). The tag is added at
//     serve time by src/api/channels/hls.js. Only when this pod runs the
//     channel's HLS muxer.
//   - WebRTC viewers (stage sockets): a `timed.metadata` stream-events frame
//     `{ id, payload, startDate }` (declared as `sfu.timed.metadata` in
//     src/event-declarations.js; the payload is the raw string, not
//     percent-encoded). StreamEventsHub carries it to stage sockets on every
//     pod, so it does not depend on HLS running.
//
// Body:      { payload: string (≤ 1024 UTF-8 bytes), id?: string,
//              when?: 'now' | ISO8601 | epochMs  (at most 10 s in the past,
//              at most the queue's retention window in the future) }
// Response:  202 { ok: true, id, startMs, channelArn, hls, webrtc }
//            `hls` false means no playlist carries it (the channel has no HLS
//            output — a WebRTC-only stage); `webrtc` false means no
//            stream-events hub is wired on this pod.
//
// Auth: server credentials only, the same rule as chat SendEvent
// (./chat-events.js): the admin token, the service token or the channel's
// stream key. No credential → 401; a participant/chat token or another
// channel's stream key → 403.
//
// Routing: the route is in OWNED_PATTERNS (./index.js), so on a multi-pod
// cluster the call reaches the channel's owner pod, which runs its HLS muxer
// and holds its producers.
//
// Errors: 404 channel unknown · 409 the channel is not live on this pod (no
// HLS output and no producers here: ChannelNotBroadcasting) · 421 another
// pod owns the channel and this pod has no HLS output for it (its node id is
// in X-SFU-Owner-Node; send the call there — reached only when the routing
// above could not run) · 400 bad input · 413 payload over 1 KB · 409
// duplicate id · 429 more than 5 requests per second for the channel · 503
// neither the queue/muxer nor the stream-events hub is wired.
//
// HLS entries live in the memory of the pod that runs the channel's HLS
// muxer, so an entry is queued only when that muxer runs here; it never
// queues into a queue no muxer drains. A WebRTC-only call is checked and
// rate-limited by a separate queue no muxer reads.

'use strict';

const { _internals: { authorizeSendEvent } } = require('./chat-events');
const { _internals: { inspectLiveness } } = require('./stream-actions');
const { TimedMetadataQueue, parseWhen } = require('../../hls/TimedMetadata');

// A `when` further in the past than this would land before the live edge
// and could already be outside the playlist window.
const MAX_PAST_MS = 10_000;

// The stream-events frame type (wire `type`; declared as sfu.timed.metadata).
const FRAME_TYPE = 'timed.metadata';

async function resolveOwner(deps, arn) {
  try {
    if (deps.coordination && typeof deps.coordination.routeChannel === 'function') {
      return await deps.coordination.routeChannel(arn);
    }
    if (deps.channelOwnership && typeof deps.channelOwnership.resolve === 'function') {
      return await deps.channelOwnership.resolve(arn);
    }
  } catch (_) { /* ownership unknown: answer as not broadcasting here */ }
  return null;
}

const post = (deps) => {
  // Validation, duplicate-id and 5/s state for calls that reach WebRTC
  // viewers only. Same limits as the HLS queue; nothing drains it.
  let signalOnly = null;
  const signalOnlyQueue = () => {
    if (!signalOnly) {
      const q = deps.timedMetadataQueue;
      signalOnly = q
        ? new TimedMetadataQueue({
          retentionMs: q.retentionMs,
          maxPayloadBytes: q.maxPayloadBytes,
          maxPerSecond: q.maxPerSecond,
          maxEntriesPerChannel: q.maxEntriesPerChannel,
        })
        : new TimedMetadataQueue();
    }
    return signalOnly;
  };

  return async (req, res) => {
    // hub#1233 — module-log fallback for tests that bypass app middleware.
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      req.log = req.log.child({ arn });

      const auth = await authorizeSendEvent(req, arn, deps.channelStore);
      if (!auth.ok) {
        return res.status(auth.status).type('text/plain').send(auth.status === 403
          ? 'forbidden: timed metadata requires the admin token, the service token, or the channel stream key'
          : 'unauthorized');
      }

      const ch = await deps.channelStore.get(arn);
      if (!ch) return res.status(404).type('text/plain').send('channel not found');

      const queue = deps.timedMetadataQueue;
      const muxer = deps.hlsMuxer;
      const hub = deps.streamEventsHub && typeof deps.streamEventsHub.emit === 'function'
        ? deps.streamEventsHub : null;
      if (!hub) {
        if (!queue) return res.status(503).type('text/plain').send('timed-metadata queue not wired');
        if (!muxer || typeof muxer.isRunning !== 'function') {
          return res.status(503).type('text/plain').send('HLS muxer not wired');
        }
      }

      const hlsHere = Boolean(queue && muxer && typeof muxer.isRunning === 'function' && muxer.isRunning(arn));
      if (!hlsHere) {
        const owner = await resolveOwner(deps, arn);
        if (owner && owner.nodeId && deps.nodeId && owner.nodeId !== deps.nodeId) {
          res.setHeader('X-SFU-Owner-Node', owner.nodeId);
          return res.status(421).type('text/plain')
            .send(`channel is owned by node ${owner.nodeId}; send timed metadata to that node`);
        }
        // A WebRTC-only stage: live when its producers are here.
        if (!hub || !inspectLiveness(deps, arn).live) {
          return res.status(409).type('text/plain')
            .send('channel is not broadcasting: no live HLS output or producers for it on this node');
        }
      }

      const body = req.body || {};
      if (body.when != null && body.when !== 'now') {
        let startMs;
        try { startMs = parseWhen(body.when); } catch (err) {
          return res.status(400).type('text/plain').send(err.message);
        }
        const now = Date.now();
        const retention = hlsHere ? queue.retentionMs : signalOnlyQueue().retentionMs;
        const maxFuture = Number.isFinite(retention) ? retention : 60_000;
        if (startMs < now - MAX_PAST_MS || startMs > now + maxFuture) {
          return res.status(400).type('text/plain').send(
            `timed-metadata: 'when' must be within ${MAX_PAST_MS / 1000}s before and ${maxFuture / 1000}s after now`);
        }
      }

      let entry;
      try {
        entry = (hlsHere ? queue : signalOnlyQueue()).enqueue(arn, body);
      } catch (err) {
        return res.status(err.status || 400).type('text/plain').send(err.message);
      }

      let webrtc = false;
      if (hub) {
        try {
          hub.emit(arn, FRAME_TYPE, {
            id: entry.id,
            payload: entry.payload,
            startDate: new Date(entry.startMs).toISOString(),
          });
          webrtc = true;
        } catch (err) {
          req.log.warn({ err: err.message, id: entry.id }, 'timed metadata: stream-events emit failed');
        }
      }
      req.log.info({ id: entry.id, startMs: entry.startMs, mode: auth.mode, hls: hlsHere, webrtc },
        'timed metadata queued');

      res.status(202).json({
        ok: true,
        id: entry.id,
        startMs: entry.startMs,
        channelArn: arn,
        hls: hlsHere,
        webrtc,
      });
    } catch (err) {
      req.log.error({ err: err.message }, 'timed-metadata post failed');
      res.status(500).type('text/plain').send(err.message);
    }
  };
};

module.exports = { post, FRAME_TYPE };
