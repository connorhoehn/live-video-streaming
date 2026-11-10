'use strict';

// Interval thumbnails of a recording: the IVS recording-configuration
// `thumbnailConfiguration` block, carried on a channel's
// recordingConfiguration.
//
//   recordingMode          DISABLED | INTERVAL          (IVS default INTERVAL)
//   targetIntervalSeconds  integer 1..60                (IVS default 60)
//   storage                non-empty subset of SEQUENTIAL, LATEST
//                                                       (IVS default [SEQUENTIAL])
//   resolution             LOWEST_RESOLUTION | SD | HD | FULL_HD, or absent for
//                          the source resolution. Heights below; a source no
//                          taller than the target is stored as it is (never
//                          upscaled).
//
// A channel whose recordingConfiguration has no thumbnailConfiguration block
// records no interval thumbnails (unlike IVS, where every recording
// configuration has INTERVAL thumbnails by default): turning them on for every
// existing channel would start writing objects to their buckets. A block that
// is present but omits fields gets the IVS defaults for them. A stored block
// that does not validate is treated as DISABLED.
//
// Storage layout, under the recording's own key directory (the one every
// other file of the recording uses, and the one the recording GC deletes by
// prefix):
//
//   <arnSafe>/<recordingId>/media/thumbnails/thumb<N>.jpg     SEQUENTIAL, N from 0
//   <arnSafe>/<recordingId>/media/latest_thumbnail/thumb.jpg  LATEST, overwritten
//
// Keys are relative to the storage backend: an S3 backend prepends the
// channel's s3.prefix, a local backend resolves them under RECORDING_DIR.

const RECORDING_MODES = Object.freeze(['DISABLED', 'INTERVAL']);
const STORAGE_TYPES = Object.freeze(['SEQUENTIAL', 'LATEST']);
const RESOLUTION_HEIGHTS = Object.freeze({
  LOWEST_RESOLUTION: 360,
  SD: 480,
  HD: 720,
  FULL_HD: 1080,
});
const MIN_INTERVAL_SECONDS = 1;
const MAX_INTERVAL_SECONDS = 60;
const DEFAULT_INTERVAL_SECONDS = 60;
const FIELDS = Object.freeze(['recordingMode', 'targetIntervalSeconds', 'storage', 'resolution']);

const DISABLED = Object.freeze({ recordingMode: 'DISABLED' });

/**
 * Why `value` is not an acceptable thumbnailConfiguration, or null when it
 * is. `undefined` and `null` are acceptable (no change / remove the block).
 */
function thumbnailConfigurationError(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return 'thumbnailConfiguration must be an object';
  for (const k of Object.keys(value)) {
    if (!FIELDS.includes(k)) return `thumbnailConfiguration.${k} is not a known field (allowed: ${FIELDS.join(', ')})`;
  }
  const { recordingMode, targetIntervalSeconds, storage, resolution } = value;
  if (recordingMode !== undefined && !RECORDING_MODES.includes(recordingMode)) {
    return `thumbnailConfiguration.recordingMode must be one of: ${RECORDING_MODES.join(', ')}`;
  }
  if (targetIntervalSeconds !== undefined) {
    if (!Number.isInteger(targetIntervalSeconds)
        || targetIntervalSeconds < MIN_INTERVAL_SECONDS || targetIntervalSeconds > MAX_INTERVAL_SECONDS) {
      return `thumbnailConfiguration.targetIntervalSeconds must be an integer from ${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS}`;
    }
  }
  if (storage !== undefined) {
    if (!Array.isArray(storage) || storage.length === 0) {
      return `thumbnailConfiguration.storage must be a non-empty array of: ${STORAGE_TYPES.join(', ')}`;
    }
    for (const s of storage) {
      if (!STORAGE_TYPES.includes(s)) return `thumbnailConfiguration.storage entries must be one of: ${STORAGE_TYPES.join(', ')}`;
    }
    if (new Set(storage).size !== storage.length) return 'thumbnailConfiguration.storage must not repeat an entry';
  }
  if (resolution !== undefined && resolution !== null
      && !Object.prototype.hasOwnProperty.call(RESOLUTION_HEIGHTS, resolution)) {
    return `thumbnailConfiguration.resolution must be one of: ${Object.keys(RESOLUTION_HEIGHTS).join(', ')}`;
  }
  return null;
}

/**
 * The stored form of a valid block: every field present, IVS defaults
 * filled in, storage in canonical order. `resolution` is omitted for source
 * resolution. Throws on an invalid block.
 */
function normalizeThumbnailConfiguration(value) {
  const err = thumbnailConfigurationError(value);
  if (err) throw new Error(err);
  const v = value || {};
  const out = {
    recordingMode: v.recordingMode || 'INTERVAL',
    targetIntervalSeconds: v.targetIntervalSeconds !== undefined ? v.targetIntervalSeconds : DEFAULT_INTERVAL_SECONDS,
    storage: STORAGE_TYPES.filter((s) => (v.storage || ['SEQUENTIAL']).includes(s)),
  };
  if (v.resolution) out.resolution = v.resolution;
  return out;
}

/**
 * Apply a request's thumbnailConfiguration onto a recording configuration
 * being written (PUT recording-config, channel create). `undefined` leaves
 * the stored block as it is, `null` removes it (back to no interval
 * thumbnails). Returns an error message for a 400, or null.
 */
function applyThumbnailConfiguration(cfg, value) {
  const err = thumbnailConfigurationError(value);
  if (err) return err;
  if (value === null) delete cfg.thumbnailConfiguration;
  else if (value !== undefined) cfg.thumbnailConfiguration = normalizeThumbnailConfiguration(value);
  return null;
}

/**
 * What a recording made under `recordingConfiguration` does: a normalized
 * block, or `{ recordingMode: 'DISABLED' }` when the block is missing or does
 * not validate. Never throws.
 */
function effectiveThumbnailConfiguration(recordingConfiguration) {
  const raw = recordingConfiguration && recordingConfiguration.thumbnailConfiguration;
  if (raw === undefined || raw === null) return DISABLED;
  if (thumbnailConfigurationError(raw)) return DISABLED;
  return normalizeThumbnailConfiguration(raw);
}

function targetHeight(resolution) {
  return resolution && RESOLUTION_HEIGHTS[resolution] ? RESOLUTION_HEIGHTS[resolution] : null;
}

// Same mapping as RecordingManager's arnSafe().
function arnSafe(arn) {
  return String(arn).replace(/[^a-zA-Z0-9._-]/g, '_');
}

/** `<arnSafe>/<recordingId>/media` — the recording's thumbnail key prefix. */
function thumbnailKeyPrefix(arn, recordingId) {
  return `${arnSafe(arn)}/${recordingId}/media`;
}

function sequentialThumbnailKey(keyPrefix, index) {
  return `${keyPrefix}/thumbnails/thumb${index}.jpg`;
}

function latestThumbnailKey(keyPrefix) {
  return `${keyPrefix}/latest_thumbnail/thumb.jpg`;
}

module.exports = {
  RECORDING_MODES,
  STORAGE_TYPES,
  RESOLUTION_HEIGHTS,
  MIN_INTERVAL_SECONDS,
  MAX_INTERVAL_SECONDS,
  DEFAULT_INTERVAL_SECONDS,
  thumbnailConfigurationError,
  normalizeThumbnailConfiguration,
  applyThumbnailConfiguration,
  effectiveThumbnailConfiguration,
  targetHeight,
  thumbnailKeyPrefix,
  sequentialThumbnailKey,
  latestThumbnailKey,
};
