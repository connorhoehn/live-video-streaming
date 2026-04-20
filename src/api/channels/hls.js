// GET /api/channels/:arn/hls/playlist.m3u8
// GET /api/channels/:arn/hls/:segment
// On playlist request: ensureChannel (idempotent spawn ffmpeg). Stream playlist file.
// On segment request: stream the .ts file from disk. CORS open; Cache-Control short for
// playlist, long for segments (segments are immutable once written).

const fs = require('fs');
const path = require('path');

function corsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
}

async function waitForFile(filePath, timeoutMs = 8000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

const playlist = (deps) => async (req, res) => {
  corsHeaders(res);
  try {
    const arn = decodeURIComponent(req.params.arn);
    const ch = await deps.channelStore.get(arn);
    if (!ch) return res.status(404).type('text/plain').send('channel not found');

    let dir;
    try {
      dir = await deps.hlsMuxer.ensureChannel(arn);
    } catch (err) {
      if (err.code === 'NO_PRODUCERS') {
        return res.status(503).type('text/plain').send('no active producers in channel');
      }
      throw err;
    }

    const playlistPath = path.join(dir, 'playlist.m3u8');
    const ready = await waitForFile(playlistPath);
    if (!ready) return res.status(503).type('text/plain').send('playlist not ready yet');

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'public, max-age=1');
    fs.createReadStream(playlistPath).pipe(res);
  } catch (err) {
    console.error('[HLS] playlist failed:', err);
    res.status(500).type('text/plain').send(err.message);
  }
};

const segment = (deps) => async (req, res) => {
  corsHeaders(res);
  try {
    const arn = decodeURIComponent(req.params.arn);
    const seg = req.params.segment;
    if (!/^[a-zA-Z0-9._-]+\.ts$/.test(seg)) {
      return res.status(400).type('text/plain').send('bad segment name');
    }
    const dir = deps.hlsMuxer.channelDir(arn);
    const segPath = path.join(dir, seg);
    if (!fs.existsSync(segPath)) {
      return res.status(404).type('text/plain').send('segment not found');
    }
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'public, max-age=600');
    fs.createReadStream(segPath).pipe(res);
  } catch (err) {
    console.error('[HLS] segment failed:', err);
    res.status(500).type('text/plain').send(err.message);
  }
};

module.exports = { playlist, segment };
