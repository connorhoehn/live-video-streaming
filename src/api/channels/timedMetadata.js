const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/timed-metadata
//
// Queues a DATERANGE-style metadata payload for the channel's HLS playlist.
// The next playlist GET drains the queue and inlines the entries as
// `#EXT-X-DATERANGE` tags.
//
// Body shape:  { payload: string, when?: 'now' | ISO8601 | epochMs, id?: string }
// Response:    { ok: true, id, startMs, channelArn }
//
// Auth: bearer ADMIN_TOKEN — same envelope as the rest of /api/admin.
//       (Producers shouldn't be able to inject metadata into other people's
//        channels; an admin/service-credential is the right gate for v1.)

'use strict';

function isAuthorized(req) {
  const expected = process.env.ADMIN_TOKEN || 'admin';
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  return m[1] === expected;
}

const post = (deps) => async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).type('text/plain').send('unauthorized');
    }
    const arn = decodeURIComponent(req.params.arn);
    const ch = await deps.channelStore.get(arn);
    if (!ch) return res.status(404).type('text/plain').send('channel not found');

    const queue = deps.timedMetadataQueue;
    if (!queue) {
      return res.status(503).type('text/plain').send('timed-metadata queue not wired');
    }

    let entry;
    try {
      entry = queue.enqueue(arn, req.body || {});
    } catch (err) {
      return res.status(400).type('text/plain').send(err.message);
    }

    res.status(202).json({
      ok: true,
      id: entry.id,
      startMs: entry.startMs,
      channelArn: arn,
    });
  } catch (err) {
    log.error({ err: err.message }, 'timed-metadata post failed');
    res.status(500).type('text/plain').send(err.message);
  }
};

module.exports = { post };
