const log = require('../../log').child({ subsystem: 'api-clips' });
const fs = require('fs');

/**
 * POST /api/channels/:arn/clips
 * Create a clip from a time range
 */
const createClip = (deps) => async (req, res) => {
  let arn;
  try {
    arn = decodeURIComponent(req.params.arn);
    const { startTime, endTime, name } = req.body || {};

    if (!startTime || !endTime) {
      return res.status(400).json({ error: 'startTime and endTime required' });
    }

    if (!deps.clipManager) {
      return res.status(503).json({ error: 'Clip manager not available' });
    }

    const clip = await deps.clipManager.createClip({
      arn,
      startTime,
      endTime,
      name,
    });

    res.status(201).json(clip);
  } catch (err) {
    if (err.code === 'CHANNEL_NOT_FOUND') {
      return res.status(404).json({ error: 'Channel not found' });
    }
    if (err.code === 'NO_SEGMENTS') {
      return res.status(404).json({ error: 'No segments found for time range' });
    }
    if (err.code === 'INVALID_TIME' || err.code === 'INVALID_RANGE') {
      return res.status(400).json({ error: err.message });
    }
    if (err.code === 'DURATION_TOO_LONG') {
      return res.status(400).json({ error: err.message });
    }

    log.error({ err: err.message, arn }, 'clip creation failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/channels/:arn/clips
 * List clips for a channel
 */
const listClips = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);

    if (!deps.clipManager) {
      return res.json([]);
    }

    const clips = await deps.clipManager.listClips(arn);
    res.json(clips);
  } catch (err) {
    log.error({ err: err.message }, 'list clips failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/channels/:arn/clips/:clipId
 * Get clip metadata and download URL
 */
const getClip = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);
    const { clipId } = req.params;

    if (!deps.clipManager) {
      return res.status(503).json({ error: 'Clip manager not available' });
    }

    const clip = await deps.clipManager.getClip(arn, clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    res.json(clip);
  } catch (err) {
    log.error({ err: err.message }, 'get clip failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/channels/:arn/clips/:clipId/download
 * Download clip file (for local storage only)
 */
const downloadClip = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);
    const { clipId } = req.params;

    if (!deps.clipManager) {
      return res.status(503).json({ error: 'Clip manager not available' });
    }

    const clip = await deps.clipManager.getClip(arn, clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    // Only works for local storage
    if (!deps.clipManager.storage.localPath) {
      return res.status(400).json({ error: 'Download not available for cloud storage' });
    }

    const filePath = deps.clipManager.storage.localPath(clip.storageKey);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Clip file not found' });
    }

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${clipId}.mp4"`);
    res.setHeader('Cache-Control', 'public, max-age=3600');

    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    log.error({ err: err.message }, 'download clip failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * DELETE /api/channels/:arn/clips/:clipId
 * Delete a clip
 */
const deleteClip = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);
    const { clipId } = req.params;

    if (!deps.clipManager) {
      return res.status(503).json({ error: 'Clip manager not available' });
    }

    const ok = await deps.clipManager.deleteClip(arn, clipId);
    if (!ok) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    res.status(204).end();
  } catch (err) {
    log.error({ err: err.message }, 'delete clip failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = {
  createClip,
  listClips,
  getClip,
  downloadClip,
  deleteClip,
};
