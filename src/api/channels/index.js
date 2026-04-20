const express = require('express');
const fs = require('fs');
const channelTransports = require('./transports');
const whipHandler = require('./whip');
const whepHandler = require('./whep');
const participantTokensHandler = require('./participantTokens');
const { playlist: hlsPlaylist, segment: hlsSegment } = require('./hls');

module.exports = (deps) => {
  const { channelStore, recordingManager, thumbnailManager, tapManager } = deps;
  const r = express.Router();

  // WHIP: raw SDP body
  r.post('/:arn/whip', express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }), whipHandler(deps));
  // WHEP: raw SDP body
  r.post('/:arn/whep', express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }), whepHandler(deps));

  // HLS playback (per-channel ffmpeg muxer; idempotent ensure on first playlist hit)
  r.get('/:arn/hls/playlist.m3u8', hlsPlaylist(deps));
  r.get('/:arn/hls/:segment', hlsSegment(deps));

  r.post('/', async (req, res) => {
    try {
      const channel = await channelStore.create({
        name: req.body && req.body.name,
        webhookUrl: req.body && req.body.webhookUrl,
        recordingConfiguration: req.body && req.body.recordingConfiguration,
        thumbnailConfig: req.body && req.body.thumbnailConfig
      });
      res.status(201).json(channel);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // GET /:arn/thumbnail.jpg — stream the most recent JPEG. Auto-starts pipeline.
  r.get('/:arn/thumbnail.jpg', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const ch = await channelStore.get(arn);
      if (!ch) return res.status(404).type('text/plain').send('channel not found');
      if (!thumbnailManager) return res.status(503).type('text/plain').send('thumbnails disabled');
      if (ch.thumbnailConfig && ch.thumbnailConfig.enabled === false) {
        return res.status(404).type('text/plain').send('thumbnails disabled for channel');
      }
      if (!thumbnailManager.isRunning(arn)) {
        try {
          await thumbnailManager.ensureChannel(arn);
        } catch (err) {
          if (err && err.code === 'NO_PRODUCERS') {
            return res.status(503).type('text/plain').send('no active producers in channel');
          }
          throw err;
        }
      }
      const p = thumbnailManager.thumbnailPath(arn);
      if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
        return res.status(503).type('text/plain').send('thumbnail not ready yet');
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=2');
      res.setHeader('Access-Control-Allow-Origin', '*');
      fs.createReadStream(p).pipe(res);
    } catch (e) {
      console.error('[THUMB] serve failed:', e);
      res.status(500).type('text/plain').send(e.message);
    }
  });

  // PUT /:arn/thumbnail-config  Bearer streamKey, body { enabled, intervalSeconds }
  r.put('/:arn/thumbnail-config', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (!m) return res.status(401).json({ error: 'missing bearer stream key' });
      const ch = await channelStore.resolveByKey(m[1].trim());
      if (!ch || ch.arn !== arn) return res.status(403).json({ error: 'invalid stream key' });
      const { enabled, intervalSeconds } = req.body || {};
      if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled (boolean) required' });
      const interval = parseInt(intervalSeconds, 10);
      if (!Number.isFinite(interval) || interval < 1) {
        return res.status(400).json({ error: 'intervalSeconds (positive integer) required' });
      }
      const updated = await channelStore.setThumbnailConfig(arn, { enabled, intervalSeconds: interval });
      if (!updated) return res.status(404).json({ error: 'not found' });
      // If disabled, tear down any running pipeline.
      if (!enabled && thumbnailManager) {
        thumbnailManager.stop(arn).catch(() => {});
      }
      res.json(updated);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // GET /:arn/recordings — list past recordings for channel
  r.get('/:arn/recordings', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!recordingManager) return res.json([]);
      const items = await recordingManager.listRecordings(arn);
      res.json(items);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // PUT /:arn/recording-config   Bearer streamKey, body { enabled, destination, s3? }
  r.put('/:arn/recording-config', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (!m) return res.status(401).json({ error: 'missing bearer stream key' });
      const ch = await channelStore.resolveByKey(m[1].trim());
      if (!ch || ch.arn !== arn) return res.status(403).json({ error: 'invalid stream key' });
      const { enabled, destination, s3 } = req.body || {};
      if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled (boolean) required' });
      const dest = destination === 's3' ? 's3' : 'local';
      if (dest === 's3' && (!s3 || !s3.bucket || !s3.region)) {
        return res.status(400).json({ error: 's3 destination requires {bucket, region}' });
      }
      const cfg = { enabled, destination: dest };
      if (dest === 's3') cfg.s3 = s3;
      const updated = await channelStore.setRecordingConfiguration(arn, cfg);
      if (!updated) return res.status(404).json({ error: 'not found' });
      res.json(updated);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // PUT /:arn/webhook  Bearer streamKey, body { url }
  r.put('/:arn/webhook', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (!m) return res.status(401).json({ error: 'missing bearer stream key' });
      const ch = await channelStore.resolveByKey(m[1].trim());
      if (!ch || ch.arn !== arn) return res.status(403).json({ error: 'invalid stream key' });
      const url = req.body && req.body.url;
      if (typeof url !== 'string') return res.status(400).json({ error: 'url required' });
      const updated = await channelStore.setWebhookUrl(arn, url);
      if (!updated) return res.status(404).json({ error: 'not found' });
      res.json(updated);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.get('/', async (req, res) => {
    try { res.json(await channelStore.list()); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.get('/:arn', async (req, res) => {
    try {
      const ch = await channelStore.get(decodeURIComponent(req.params.arn));
      if (!ch) return res.status(404).json({ error: 'not found' });
      res.json(ch);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.delete('/:arn', async (req, res) => {
    try {
      const ok = await channelStore.delete(decodeURIComponent(req.params.arn));
      if (!ok) return res.status(404).json({ error: 'not found' });
      res.status(204).end();
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/:arn/participant-tokens', participantTokensHandler(deps));

  r.post('/:arn/keys/rotate', async (req, res) => {
    try {
      const ch = await channelStore.rotateKey(decodeURIComponent(req.params.arn));
      if (!ch) return res.status(404).json({ error: 'not found' });
      res.json(ch);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Tap API (Phase F3) — fan-out producers to RTP / webhook-PCM / WHIP sinks.
  // POST /:arn/taps   Bearer streamKey, body { destination, kinds?, transcode? }
  r.post('/:arn/taps', async (req, res) => {
    try {
      if (!tapManager) return res.status(503).json({ error: 'tap manager not available' });
      const arn = decodeURIComponent(req.params.arn);
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (!m) return res.status(401).json({ error: 'missing bearer stream key' });
      const ch = await channelStore.resolveByKey(m[1].trim());
      if (!ch || ch.arn !== arn) return res.status(403).json({ error: 'invalid stream key' });
      const { destination, kinds, transcode } = req.body || {};
      if (!destination || !destination.type) return res.status(400).json({ error: 'destination.type required' });
      try {
        const tap = await tapManager.createTap({ arn, kinds, destination, transcode });
        res.status(201).json(tap);
      } catch (err) {
        if (err && err.code === 'NO_PRODUCERS') return res.status(409).json({ error: err.message });
        throw err;
      }
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // GET /:arn/taps — list taps for this channel (in-process view).
  r.get('/:arn/taps', async (req, res) => {
    try {
      if (!tapManager) return res.json([]);
      const arn = decodeURIComponent(req.params.arn);
      res.json(tapManager.listTaps(arn));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // DELETE /:arn/taps/:id   Bearer streamKey
  r.delete('/:arn/taps/:id', async (req, res) => {
    try {
      if (!tapManager) return res.status(503).json({ error: 'tap manager not available' });
      const arn = decodeURIComponent(req.params.arn);
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (!m) return res.status(401).json({ error: 'missing bearer stream key' });
      const ch = await channelStore.resolveByKey(m[1].trim());
      if (!ch || ch.arn !== arn) return res.status(403).json({ error: 'invalid stream key' });
      const ok = await tapManager.deleteTap(req.params.id);
      if (!ok) return res.status(404).json({ error: 'not found' });
      res.status(204).end();
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Channel-scoped media transport API (mediasoup-client compatible).
  r.use('/:arn', channelTransports(deps));

  return r;
};
