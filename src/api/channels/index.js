const express = require('express');
const fs = require('fs');
const path = require('path');
const channelTransports = require('./transports');
const whipHandler = require('./whip');
const whepHandler = require('./whep');
const participantTokensHandler = require('./participantTokens');
const { playlist: hlsPlaylist, segment: hlsSegment } = require('./hls');
const DvrPlaylist = require('../../dvr/DvrPlaylist');

// Returns the channel if the Bearer token is either a valid stream key for the
// given ARN or matches the admin token. Returns null if auth fails.
async function resolveChannelAuth(channelStore, arn, authHeader) {
  const m = (authHeader || '').match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const tok = m[1].trim();
  const adminToken = process.env.ADMIN_TOKEN || 'admin';
  if (tok === adminToken) {
    return channelStore.get(arn);
  }
  const ch = await channelStore.resolveByKey(tok);
  return (ch && ch.arn === arn) ? ch : null;
}

function dvrCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
}

// Range-aware file streamer for DVR segment serving. Supports a single
// `bytes=start-end` range (sufficient for HLS players + curl).
function serveFileRange(req, res, filePath, contentType) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (_) {
    return res.status(404).type('text/plain').send('segment not found');
  }
  const total = stat.size;
  const range = req.headers.range;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=600');
  if (!range) {
    res.setHeader('Content-Length', total);
    return fs.createReadStream(filePath).pipe(res);
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m) {
    res.setHeader('Content-Length', total);
    return fs.createReadStream(filePath).pipe(res);
  }
  let start = m[1] === '' ? null : parseInt(m[1], 10);
  let end = m[2] === '' ? null : parseInt(m[2], 10);
  if (start == null && end != null) { start = total - end; end = total - 1; }
  if (start == null) start = 0;
  if (end == null) end = total - 1;
  if (start >= total || end >= total || start > end) {
    res.status(416).setHeader('Content-Range', `bytes */${total}`);
    return res.end();
  }
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  res.setHeader('Content-Length', end - start + 1);
  fs.createReadStream(filePath, { start, end }).pipe(res);
}

module.exports = (deps) => {
  const { channelStore, recordingManager, thumbnailManager, tapManager, recordingDir } = deps;
  const r = express.Router();

  // WHIP: raw SDP body
  r.post('/:arn/whip', express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }), whipHandler(deps));
  // WHEP: raw SDP body
  r.post('/:arn/whep', express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }), whepHandler(deps));

  // HLS playback (per-channel ffmpeg muxer; idempotent ensure on first playlist hit)
  r.get('/:arn/hls/playlist.m3u8', hlsPlaylist(deps));
  r.get('/:arn/hls/:segment', hlsSegment(deps));

  // DVR / time-shifted playback (Phase F6) — synthesize HLS m3u8 from past
  // recordings overlapping [from, to]. Defaults: from = now-1h, to = now.
  r.get('/:arn/dvr/playlist.m3u8', async (req, res) => {
    dvrCors(res);
    try {
      const arn = decodeURIComponent(req.params.arn);
      const ch = await channelStore.get(arn);
      if (!ch) return res.status(404).type('text/plain').send('channel not found');
      const now = new Date();
      const fromIso = req.query.from || new Date(now.getTime() - 3600 * 1000).toISOString();
      const toIso = req.query.to || now.toISOString();
      let result;
      try {
        result = await DvrPlaylist.synthesize({
          arn, fromIso, toIso, channelStore,
          recordingDir: recordingDir || (recordingManager && recordingManager.outputDir)
        });
      } catch (err) {
        if (err.code === 'NO_SEGMENTS') {
          return res.status(404).type('text/plain').send('no recordings overlap [from, to]');
        }
        if (err.code === 'BAD_RANGE') {
          return res.status(400).type('text/plain').send(err.message);
        }
        throw err;
      }
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(result.body);
    } catch (e) {
      console.error('[DVR] playlist failed:', e);
      res.status(500).type('text/plain').send(e.message);
    }
  });

  // DVR segment by index — re-synthesizes (cheap) to map idx -> path, then streams.
  r.get('/:arn/dvr/segments/:idx', async (req, res) => {
    dvrCors(res);
    try {
      const arn = decodeURIComponent(req.params.arn);
      const idx = parseInt(req.params.idx, 10);
      if (!Number.isInteger(idx) || idx < 0) {
        return res.status(400).type('text/plain').send('bad segment index');
      }
      const now = new Date();
      const fromIso = req.query.from || new Date(now.getTime() - 3600 * 1000).toISOString();
      const toIso = req.query.to || now.toISOString();
      let result;
      try {
        result = await DvrPlaylist.synthesize({
          arn, fromIso, toIso, channelStore,
          recordingDir: recordingDir || (recordingManager && recordingManager.outputDir)
        });
      } catch (err) {
        if (err.code === 'NO_SEGMENTS') return res.status(404).type('text/plain').send('no segments');
        throw err;
      }
      const seg = result.segments[idx];
      if (!seg) return res.status(404).type('text/plain').send('segment index out of range');
      const ext = path.extname(seg.path).toLowerCase();
      const ctype = ext === '.m4s' || ext === '.mp4' ? 'video/mp4' : 'application/octet-stream';
      serveFileRange(req, res, seg.path, ctype);
    } catch (e) {
      console.error('[DVR] segment failed:', e);
      res.status(500).type('text/plain').send(e.message);
    }
  });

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

  // PUT /:arn/thumbnail-config  Bearer streamKey or admin token, body { enabled, intervalSeconds }
  r.put('/:arn/thumbnail-config', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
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

  // PUT /:arn/recording-config   Bearer streamKey or admin token
  // body { enabled, destination: 'local'|'s3'|'gcs'|'azure', s3?, gcs?, azure? }
  r.put('/:arn/recording-config', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      const { enabled, destination, s3, gcs, azure } = req.body || {};
      if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled (boolean) required' });
      const dest = ['s3', 'gcs', 'azure', 'local'].includes(destination) ? destination : 'local';
      if (dest === 's3' && (!s3 || !s3.bucket || !s3.region)) {
        return res.status(400).json({ error: 's3 destination requires {bucket, region}' });
      }
      const cfg = { enabled, destination: dest };
      if (s3) cfg.s3 = s3;
      if (gcs) cfg.gcs = gcs;
      if (azure) cfg.azure = azure;
      const updated = await channelStore.setRecordingConfiguration(arn, cfg);
      if (!updated) return res.status(404).json({ error: 'not found' });
      res.json(updated);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // PUT /:arn/webhook  Bearer streamKey or admin token, body { url }
  r.put('/:arn/webhook', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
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
  // POST /:arn/taps   Bearer streamKey or admin token, body { destination, kinds?, transcode? }
  r.post('/:arn/taps', async (req, res) => {
    try {
      if (!tapManager) return res.status(503).json({ error: 'tap manager not available' });
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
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

  // DELETE /:arn/taps/:id   Bearer streamKey or admin token
  r.delete('/:arn/taps/:id', async (req, res) => {
    try {
      if (!tapManager) return res.status(503).json({ error: 'tap manager not available' });
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      const ok = await tapManager.deleteTap(req.params.id);
      if (!ok) return res.status(404).json({ error: 'not found' });
      res.status(204).end();
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Channel-scoped media transport API (mediasoup-client compatible).
  r.use('/:arn', channelTransports(deps));

  return r;
};
