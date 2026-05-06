const log = require('../log').child({ subsystem: 'clips' });
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

/**
 * ClipManager - Create clips from live streams and recordings
 *
 * Clips are trimmed segments from either:
 * 1. Live HLS segments (buffered in memory for CLIP_BUFFER_MINUTES)
 * 2. Recorded segments from storage
 *
 * Clips are stored as MP4 files via the storage backend (local/S3/GCS/Azure)
 * and metadata is persisted in Redis.
 */
class ClipManager {
  /**
   * @param {object} config
   * @param {object} config.channelStore - Channel metadata store
   * @param {object} config.hlsMuxer - HLS muxer for live segment access
   * @param {object} config.recordingManager - Recording manager for recorded segments
   * @param {object} config.storage - Storage backend (from src/storage/index.js)
   * @param {object} config.redis - Redis client
   * @param {object} [config.coordination] - Cluster coordination facade (for distributed locks)
   * @param {string} [config.clipBufferMinutes=5] - Minutes of live segments to buffer for clipping
   * @param {string} [config.tempDir] - Temporary directory for clip processing
   */
  constructor(config) {
    this.channelStore = config.channelStore;
    this.hlsMuxer = config.hlsMuxer;
    this.recordingManager = config.recordingManager;
    this.storage = config.storage;
    this.redis = config.redis;
    this.coordination = config.coordination;
    this.clipBufferMinutes = parseInt(config.clipBufferMinutes || process.env.CLIP_BUFFER_MINUTES, 10) || 5;
    this.tempDir = config.tempDir || path.join(process.cwd(), 'tmp', 'clips');

    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  /**
   * Create a clip from a time range
   * @param {object} options
   * @param {string} options.arn - Channel ARN
   * @param {string} options.startTime - ISO 8601 start time
   * @param {string} options.endTime - ISO 8601 end time
   * @param {string} [options.name] - Clip name
   * @returns {Promise<object>} Clip metadata
   */
  async createClip(options) {
    const { arn, startTime, endTime, name } = options;

    // Validate time range
    const start = new Date(startTime);
    const end = new Date(endTime);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      const err = new Error('Invalid startTime or endTime');
      err.code = 'INVALID_TIME';
      throw err;
    }

    const durationMs = end - start;
    if (durationMs <= 0) {
      const err = new Error('endTime must be after startTime');
      err.code = 'INVALID_RANGE';
      throw err;
    }
    if (durationMs > 60000) {
      const err = new Error('Clip duration cannot exceed 60 seconds');
      err.code = 'DURATION_TOO_LONG';
      throw err;
    }

    // Check if channel exists
    const channel = await this.channelStore.get(arn);
    if (!channel) {
      const err = new Error('Channel not found');
      err.code = 'CHANNEL_NOT_FOUND';
      throw err;
    }

    // DC Phase 5: distributed lock to prevent concurrent clip creation for the
    // same channel+time range across pods. Use tryAcquire (non-blocking) so
    // concurrent requests fail fast with 409 instead of queuing.
    // Lock ID scoped to channel+startTime to allow parallel clips with different
    // time ranges on the same channel.
    let lockHandle = null;
    const useLock = this.coordination && this.coordination.lock && this.coordination.lock.isAvailable();

    if (useLock) {
      try {
        lockHandle = await this.coordination.lock.tryAcquire(`clip:${arn}:${startTime}`, { ttlMs: 30000 });
        if (!lockHandle) {
          const err = new Error('clip creation already in progress for this time range');
          err.code = 'CONFLICT';
          throw err;
        }
      } catch (err) {
        if (err.code === 'CONFLICT') throw err;
        // Lock unavailable (coordination not wired, cluster down) — log and proceed without lock
        log.warn({ arn, startTime, err: err.message }, 'lock unavailable, proceeding without fence');
      }
    }

    try {
      // Generate clip ID
      const clipId = `clip_${crypto.randomUUID()}`;

      // Find source segments (try live first, then recordings)
      let segments = await this._findLiveSegments(arn, start, end);
      let source = 'live';

      if (segments.length === 0) {
        segments = await this._findRecordedSegments(arn, start, end);
        source = 'recording';
      }

      if (segments.length === 0) {
        const err = new Error('No segments found for the specified time range');
        err.code = 'NO_SEGMENTS';
        throw err;
      }

      // Create clip via FFmpeg
      const tempClipPath = path.join(this.tempDir, `${clipId}.mp4`);
      await this._trimSegments(segments, start, end, tempClipPath);

      // Upload to storage
      const storageKey = `clips/${arn}/${clipId}.mp4`;
      await this.storage.upload(storageKey, tempClipPath);

      // Clean up temp file
      try {
        fs.unlinkSync(tempClipPath);
      } catch (_) {}

      // Store metadata in Redis
      const clip = {
        id: clipId,
        arn,
        name: name || `Clip ${new Date().toISOString()}`,
        startTime: start.toISOString(),
        endTime: end.toISOString(),
        durationMs,
        source,
        storageKey,
        createdAt: new Date().toISOString(),
      };

      await this.redis.hSet(`clips:${arn}:${clipId}`, clip);
      await this.redis.sAdd(`clips-index:${arn}`, clipId);
      // Global lookup and user index
      await this.redis.set(`clip:${clipId}`, JSON.stringify({ arn }));
      if (options && options.userId) {
        await this.redis.zAdd(`clips:user:${options.userId}`, { score: Date.now(), value: clipId });
      }

      log.info({ clipId, arn, source, durationMs }, 'clip created');

      return clip;
    } finally {
      if (lockHandle && useLock) {
        try {
          await this.coordination.lock.release(lockHandle);
        } catch (err) {
          log.warn({ arn, startTime, err: err.message }, 'lock release failed');
        }
      }
    }
  }

  /**
   * List clips for a channel
   * @param {string} arn - Channel ARN
   * @returns {Promise<Array>} List of clip metadata
   */
  async listClips(arn) {
    const clipIds = await this.redis.sMembers(`clips-index:${arn}`);
    const clips = [];

    for (const clipId of clipIds) {
      const data = await this.redis.hGetAll(`clips:${arn}:${clipId}`);
      if (data && data.id) {
        clips.push(data);
      }
    }

    return clips.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  /**
   * Get clip metadata
   * @param {string} arn - Channel ARN
   * @param {string} clipId - Clip ID
   * @returns {Promise<object|null>} Clip metadata with download URL
   */
  async getClip(arn, clipId) {
    const data = await this.redis.hGetAll(`clips:${arn}:${clipId}`);
    if (!data || !data.id) return null;

    // Generate presigned download URL if using cloud storage
    if (this.storage.getDownloadUrl) {
      data.downloadUrl = await this.storage.getDownloadUrl(data.storageKey);
    } else {
      // For local storage, use direct path
      data.downloadUrl = `/api/channels/${encodeURIComponent(arn)}/clips/${clipId}/download`;
    }

    return data;
  }

  /**
   * Delete a clip
   * @param {string} arn - Channel ARN
   * @param {string} clipId - Clip ID
   * @returns {Promise<boolean>} True if deleted
   */
  async deleteClip(arn, clipId) {
    const clip = await this.redis.hGetAll(`clips:${arn}:${clipId}`);
    if (!clip || !clip.id) return false;

    // Delete from storage
    try {
      await this.storage.delete(clip.storageKey);
    } catch (err) {
      log.warn({ err: err.message, storageKey: clip.storageKey }, 'clip storage delete failed');
    }

    // Delete from Redis
    await this.redis.del(`clips:${arn}:${clipId}`);
    await this.redis.sRem(`clips-index:${arn}`, clipId);

    log.info({ clipId, arn }, 'clip deleted');

    return true;
  }

  /**
   * Find live HLS segments in time range
   * @private
   */
  async _findLiveSegments(arn, start, end) {
    if (!this.hlsMuxer) return [];

    const channelDir = this.hlsMuxer.channelDir(arn);
    if (!fs.existsSync(channelDir)) return [];

    const files = fs.readdirSync(channelDir).filter(f => f.endsWith('.ts'));
    const segments = [];

    for (const file of files) {
      const filePath = path.join(channelDir, file);
      const stat = fs.statSync(filePath);
      const fileTime = new Date(stat.mtime);

      // Check if segment overlaps with requested range
      // Assuming each segment is ~2s (this is approximate)
      const segmentDuration = 2000;
      const segmentStart = new Date(fileTime.getTime() - segmentDuration);
      const segmentEnd = fileTime;

      if (segmentEnd >= start && segmentStart <= end) {
        segments.push({
          path: filePath,
          startTime: segmentStart,
          endTime: segmentEnd,
        });
      }
    }

    return segments.sort((a, b) => a.startTime - b.startTime);
  }

  /**
   * Find recorded segments in time range
   * @private
   */
  async _findRecordedSegments(arn, start, end) {
    if (!this.recordingManager) return [];

    try {
      const recordings = await this.recordingManager.listRecordings(arn);
      const segments = [];

      for (const rec of recordings) {
        const recStart = new Date(rec.startedAt);
        const recEnd = new Date(rec.endedAt || Date.now());

        // Check if recording overlaps with requested range
        if (recEnd >= start && recStart <= end) {
          // Get recording segments
          const recPath = rec.path || rec.outputPath;
          if (fs.existsSync(recPath)) {
            segments.push({
              path: recPath,
              startTime: recStart,
              endTime: recEnd,
            });
          }
        }
      }

      return segments;
    } catch (err) {
      log.warn({ err: err.message }, 'failed to find recorded segments');
      return [];
    }
  }

  /**
   * Trim segments using FFmpeg
   * @private
   */
  async _trimSegments(segments, start, end, outputPath) {
    return new Promise((resolve, reject) => {
      // Build FFmpeg command
      // If multiple segments, concat them first, then trim
      const inputFiles = segments.map(s => s.path);

      let ffmpegArgs;
      if (inputFiles.length === 1) {
        // Single input - simple trim
        const segmentStart = segments[0].startTime;
        const seekOffset = Math.max(0, (start - segmentStart) / 1000);
        const duration = (end - start) / 1000;

        ffmpegArgs = [
          '-ss', seekOffset.toFixed(3),
          '-i', inputFiles[0],
          '-t', duration.toFixed(3),
          '-c', 'copy',
          '-movflags', '+faststart',
          '-y',
          outputPath
        ];
      } else {
        // Multiple inputs - concat then trim
        const concatList = path.join(this.tempDir, `concat_${Date.now()}.txt`);
        fs.writeFileSync(concatList, inputFiles.map(f => `file '${f}'`).join('\n'));

        const firstSegmentStart = segments[0].startTime;
        const seekOffset = Math.max(0, (start - firstSegmentStart) / 1000);
        const duration = (end - start) / 1000;

        ffmpegArgs = [
          '-f', 'concat',
          '-safe', '0',
          '-i', concatList,
          '-ss', seekOffset.toFixed(3),
          '-t', duration.toFixed(3),
          '-c', 'copy',
          '-movflags', '+faststart',
          '-y',
          outputPath
        ];
      }

      log.debug({ ffmpegArgs }, 'running FFmpeg for clip trim');

      const ffmpeg = spawn('ffmpeg', ffmpegArgs);
      let stderr = '';

      ffmpeg.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      ffmpeg.on('close', (code) => {
        if (code !== 0) {
          log.error({ code, stderr }, 'FFmpeg clip trim failed');
          return reject(new Error(`FFmpeg failed with code ${code}`));
        }

        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
          return reject(new Error('FFmpeg produced empty output'));
        }

        resolve();
      });

      ffmpeg.on('error', (err) => {
        reject(new Error(`FFmpeg spawn failed: ${err.message}`));
      });
    });
  }
}

module.exports = ClipManager;
