const express = require('express');
const channelTransports = require('./transports');
const whipHandler = require('./whip');
const whepHandler = require('./whep');
const participantTokensHandler = require('./participantTokens');
const { playlist: hlsPlaylist, segment: hlsSegment } = require('./hls');

module.exports = (deps) => {
  const { channelStore, recordingManager } = deps;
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
        recordingConfiguration: req.body && req.body.recordingConfiguration
      });
      res.status(201).json(channel);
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

  // Channel-scoped media transport API (mediasoup-client compatible).
  r.use('/:arn', channelTransports(deps));

  return r;
};
