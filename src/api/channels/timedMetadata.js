const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/timed-metadata   (AWS IVS PutMetadata)
//
// Queues a payload that every HLS viewer of the live channel receives as an
// `#EXT-X-DATERANGE` tag, timed to the moment of the call (see
// src/hls/TimedMetadata.js for the wire format). The tag is added to the
// live media playlist at serve time by src/api/channels/hls.js.
//
// Body:      { payload: string (≤ 1024 UTF-8 bytes), id?: string,
//              when?: 'now' | ISO8601 | epochMs  (at most 10 s in the past,
//              at most the queue's retention window in the future) }
// Response:  202 { ok: true, id, startMs, channelArn }
//
// Auth: server credentials only, the same rule as chat SendEvent
// (./chat-events.js): the admin token, the service token or the channel's
// stream key. No credential → 401; a participant/chat token or another
// channel's stream key → 403.
//
// Errors: 404 channel unknown · 409 the channel has no HLS output on this
// pod (ChannelNotBroadcasting) · 421 another pod owns the channel (its node
// id is in X-SFU-Owner-Node; send the call there) · 400 bad input · 413
// payload over 1 KB · 409 duplicate id · 429 more than 5 requests per
// second for the channel · 503 queue or HLS muxer not wired.
//
// Entries live in the memory of the pod that runs the channel's HLS muxer,
// so the handler only accepts a call when that muxer runs here; it never
// queues into a queue no muxer drains.

'use strict';

const { _internals: { authorizeSendEvent } } = require('./chat-events');
const { parseWhen } = require('../../hls/TimedMetadata');

// A `when` further in the past than this would land before the live edge
// and could already be outside the playlist window.
const MAX_PAST_MS = 10_000;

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

const post = (deps) => async (req, res) => {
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
    if (!queue) {
      return res.status(503).type('text/plain').send('timed-metadata queue not wired');
    }
    const muxer = deps.hlsMuxer;
    if (!muxer || typeof muxer.isRunning !== 'function') {
      return res.status(503).type('text/plain').send('HLS muxer not wired');
    }

    if (!muxer.isRunning(arn)) {
      const owner = await resolveOwner(deps, arn);
      if (owner && owner.nodeId && deps.nodeId && owner.nodeId !== deps.nodeId) {
        res.setHeader('X-SFU-Owner-Node', owner.nodeId);
        return res.status(421).type('text/plain')
          .send(`channel is owned by node ${owner.nodeId}; send timed metadata to that node`);
      }
      return res.status(409).type('text/plain')
        .send('channel is not broadcasting: no live HLS output for it on this node');
    }

    const body = req.body || {};
    if (body.when != null && body.when !== 'now') {
      let startMs;
      try { startMs = parseWhen(body.when); } catch (err) {
        return res.status(400).type('text/plain').send(err.message);
      }
      const now = Date.now();
      const maxFuture = Number.isFinite(queue.retentionMs) ? queue.retentionMs : 60_000;
      if (startMs < now - MAX_PAST_MS || startMs > now + maxFuture) {
        return res.status(400).type('text/plain').send(
          `timed-metadata: 'when' must be within ${MAX_PAST_MS / 1000}s before and ${maxFuture / 1000}s after now`);
      }
    }

    let entry;
    try {
      entry = queue.enqueue(arn, body);
    } catch (err) {
      return res.status(err.status || 400).type('text/plain').send(err.message);
    }
    req.log.info({ id: entry.id, startMs: entry.startMs, mode: auth.mode }, 'timed metadata queued');

    res.status(202).json({
      ok: true,
      id: entry.id,
      startMs: entry.startMs,
      channelArn: arn,
    });
  } catch (err) {
    req.log.error({ err: err.message }, 'timed-metadata post failed');
    res.status(500).type('text/plain').send(err.message);
  }
};

module.exports = { post };
