const log = require('../../log').child({ subsystem: 'api-clips' });

// Clips: VOD cuts of a finished recording (src/clips/ClipManager.js).
//
//   POST   /:arn/clips                       { recordingId, startSeconds, endSeconds,
//                                              accurate?: boolean, name?: string }
//                                             → 201 clip
//   GET    /:arn/clips                       → clips, newest first
//   GET    /:arn/clips/:clipId               → clip
//   GET    /:arn/clips/:clipId/download      → video/mp4
//   DELETE /:arn/clips/:clipId               → 204
//
// Auth is applied where the routes are mounted (./index.js): create and
// delete take a publisher credential, list/get any channel credential, and
// download any channel credential including ?token= playback tokens.
// Errors are JSON { error, code }; the status comes from the ClipManager
// error (`err.status`), 500 otherwise.

// What a caller sees of a clip record (the storage snapshot stays inside).
function publicClip(arn, clip) {
  const { storage, ...rest } = clip; // eslint-disable-line no-unused-vars
  return {
    ...rest,
    downloadUrl: `/api/channels/${encodeURIComponent(arn)}/clips/${encodeURIComponent(clip.clipId)}/download`,
  };
}

function sendError(req, res, err, what) {
  if (err && err.status) {
    if (err.nodeId) res.setHeader('X-SFU-Owner-Node', err.nodeId);
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  (req.log || log).error({ err: err && err.message }, `${what} failed`);
  return res.status(500).json({ error: 'internal error', code: 'INTERNAL' });
}

function unavailable(res) {
  return res.status(503).json({ error: 'clips are not available on this node', code: 'CLIPS_UNAVAILABLE' });
}

const createClip = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  if (!deps.clipManager) return unavailable(res);
  try {
    const clip = await deps.clipManager.createClip(arn, req.body || {});
    res.status(201).json(publicClip(arn, clip));
  } catch (err) {
    sendError(req, res, err, 'clip creation');
  }
};

const listClips = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  if (!deps.clipManager) return unavailable(res);
  try {
    const clips = await deps.clipManager.listClips(arn);
    res.json(clips.map((c) => publicClip(arn, c)));
  } catch (err) {
    sendError(req, res, err, 'list clips');
  }
};

const getClip = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  if (!deps.clipManager) return unavailable(res);
  try {
    const clip = await deps.clipManager.getClip(arn, req.params.clipId);
    if (!clip) return res.status(404).json({ error: 'clip not found', code: 'CLIP_NOT_FOUND' });
    res.json(publicClip(arn, clip));
  } catch (err) {
    sendError(req, res, err, 'get clip');
  }
};

const downloadClip = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  if (!deps.clipManager) return unavailable(res);
  let opened;
  try {
    opened = await deps.clipManager.openClipStream(arn, req.params.clipId);
  } catch (err) {
    return sendError(req, res, err, 'download clip');
  }
  if (!opened) return res.status(404).json({ error: 'clip not found', code: 'CLIP_NOT_FOUND' });
  const { clip, stream } = opened;
  stream.on('error', (err) => {
    if (!res.headersSent) {
      for (const h of ['Content-Type', 'Content-Length', 'Content-Disposition', 'Cache-Control']) res.removeHeader(h);
      res.status(404).json({ error: 'clip media not found', code: 'CLIP_MEDIA_MISSING' });
    } else {
      (req.log || log).warn({ arn, clipId: clip.clipId, err: err.message }, 'clip download interrupted');
      res.destroy(err);
    }
  });
  res.setHeader('Content-Type', 'video/mp4');
  if (Number.isFinite(clip.sizeBytes) && clip.sizeBytes > 0) res.setHeader('Content-Length', String(clip.sizeBytes));
  res.setHeader('Content-Disposition', `attachment; filename="${clip.clipId}.mp4"`);
  // Served only to an authenticated caller: never to shared caches.
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.on('close', () => { if (typeof stream.destroy === 'function') stream.destroy(); });
  stream.pipe(res);
};

const deleteClip = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  if (!deps.clipManager) return unavailable(res);
  try {
    const ok = await deps.clipManager.deleteClip(arn, req.params.clipId);
    if (!ok) return res.status(404).json({ error: 'clip not found', code: 'CLIP_NOT_FOUND' });
    res.status(204).end();
  } catch (err) {
    sendError(req, res, err, 'delete clip');
  }
};

module.exports = {
  createClip,
  listClips,
  getClip,
  downloadClip,
  deleteClip,
};
