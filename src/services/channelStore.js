// Redis-backed Channels store (IVS-shaped resource).
// Key layout:
//   channel:<arn>            HASH of {arn, name, streamKey, createdAt, ingestEndpoint, playbackUrl, webhookUrl?, recordingConfiguration?, thumbnailConfig?}
//   streamkey:<key>          STRING -> arn (reverse lookup for ingest auth)
//   channel:bucket:<n>       SET of arns assigned to this bucket (0-63, dual-write)
//
// recordingConfiguration / thumbnailConfig are stored as JSON strings; decoded on read.
//
// Bucket index (Wave 8 Stream 8.1 — T2-1 fix):
//
//   Legacy list() issued `KEYS channel:*` + N×HGETALL — O(keyspace) blocking
//   call that halts Redis during the scan. At 10K channels this is tens of ms.
//
//   Bucket index maintains 64 Redis SETs keyed `channel:bucket:<0..63>`.
//   Every create/delete dual-writes to the matching bucket SET.
//   list() with CHANNEL_STORE_USE_BUCKET=true issues SUNION across all 64
//   buckets (one round-trip via multi-key SUNION) + N×HGETALL — the Redis
//   SUNION is O(total-members) but not a keyspace scan, so it does not block
//   Redis for other clients.
//
//   Bucket assignment: bucketId = stableHash(arn) % BUCKET_COUNT (64).
//   stableHash is an FNV-1a 32-bit hash — pure JS, no crypto module needed,
//   consistent across Node versions.
const crypto = require('crypto');
const {
  isRecordingProfile,
  resolveRecordingProfile,
  RECORDING_PROFILE_REGISTRY_VERSION,
} = require('@connorhoehn/event-catalog');
const { CHANNEL_STORE_USE_BUCKET } = require('../config/flags');

// ── Bucket index constants ────────────────────────────────────────────────────
const BUCKET_COUNT = 64;
const BUCKET_KEY_PREFIX = 'channel:bucket:';

/**
 * FNV-1a 32-bit hash. Returns an unsigned integer in [0, 2^32).
 * Stable across Node versions (no native bindings). Used to assign an ARN to
 * one of the BUCKET_COUNT bucket SETs so reads are O(buckets) not O(keyspace).
 *
 * @param {string} str
 * @returns {number}
 */
function fnv1a32(str) {
  let hash = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    // FNV prime multiplication — keep in 32-bit range via >>> 0.
    hash = (Math.imul(hash, 0x01000193)) >>> 0;
  }
  return hash;
}

/**
 * Return the bucket key for an ARN.
 * @param {string} arn
 * @returns {string}
 */
function bucketKey(arn) {
  return `${BUCKET_KEY_PREFIX}${fnv1a32(arn) % BUCKET_COUNT}`;
}

// destination: 'local' | 's3' | 'gcs' | 'azure'
// Backend-specific config lives under matching keys (s3/gcs/azure); each is an
// opaque passthrough object handed to the storage backend factory.
const DEFAULT_RECORDING_CONFIG = { enabled: true, destination: 'local' };
// `recordingProfile` is the canonical recording-shape identifier (Wave 3 /
// ADR-002). Registry lives in @connorhoehn/event-catalog and resolves the
// profile to {composePerPeer, transcribe, retentionDays, destination, maxLegs}.
// Legacy `composePerPeer` + `transcribe` fields are still accepted on the
// read path; resolveRecordingProfile() synthesizes a profile from them so
// pre-Wave-3 Redis rows remain interpretable without backfill.
const ALLOWED_RECORDING_KEYS = [
  'enabled', 'destination', 's3', 'gcs', 'azure',
  'recordingProfile', 'overrides',
  // How many publishing participants a channel waits for before recording
  // starts. Default 1 (RecordingManager) = record the first publisher, which
  // is what a broadcast wants. A conversation channel sets 2 so a 1:1 call
  // does not record the callee's ringing. Must be listed HERE or it is
  // silently dropped on write and the policy never reaches RecordingManager.
  'startWhenParticipants',
  // legacy — accepted on write for one release window, then strip
  'composePerPeer', 'transcribe',
];
const DEFAULT_THUMBNAIL_CONFIG = { enabled: true, intervalSeconds: 10 };

// Materialize the resolved profile view on top of a stored config. Always
// runs — even for the empty-config case — so consumers can read
// `cfg.resolved.{composePerPeer,transcribe,…}` without conditional code.
function attachResolvedProfile(cfg) {
  // Validate profile id; unknown strings fall through to legacy
  // synthesis at resolve time (see resolveRecordingProfile).
  if (cfg.recordingProfile !== undefined && !isRecordingProfile(cfg.recordingProfile)) {
    delete cfg.recordingProfile;
  }
  const resolved = resolveRecordingProfile(cfg);
  cfg.resolved = resolved;
  if (!cfg.recordingProfile) cfg.recordingProfile = resolved.profile;
  return cfg;
}

function decodeRecordingConfig(raw) {
  if (!raw) return attachResolvedProfile({ ...DEFAULT_RECORDING_CONFIG });
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const out = { ...DEFAULT_RECORDING_CONFIG };
    for (const k of ALLOWED_RECORDING_KEYS) {
      if (parsed[k] !== undefined) out[k] = parsed[k];
    }
    return attachResolvedProfile(out);
  } catch (_) {
    return attachResolvedProfile({ ...DEFAULT_RECORDING_CONFIG });
  }
}

// Strip the resolved-view field before serializing back to Redis. The
// `resolved` value is a read-time convenience for consumers; persisting
// it would freeze the registry expansion into storage and defeat the
// point of resolveRecordingProfile.
function serializeRecordingConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const { resolved: _resolved, ...rest } = cfg;
  return rest;
}

function decodeThumbnailConfig(raw) {
  if (!raw) return { ...DEFAULT_THUMBNAIL_CONFIG };
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return { ...DEFAULT_THUMBNAIL_CONFIG, ...parsed };
  } catch (_) {
    return { ...DEFAULT_THUMBNAIL_CONFIG };
  }
}

function normalizeChannel(data) {
  if (!data || !data.arn) return null;
  const { recordingConfiguration, thumbnailConfig, authorized, type, ...rest } = data;
  return {
    ...rest,
    recordingConfiguration: decodeRecordingConfig(recordingConfiguration),
    thumbnailConfig: decodeThumbnailConfig(thumbnailConfig),
    authorized: authorized === 'true' || authorized === true,
    type: type === 'PRIVATE' ? 'PRIVATE' : 'STANDARD'
  };
}

function newArn() {
  return `arn:local:ivs:channel/${crypto.randomUUID()}`;
}
function newStreamKey() {
  return 'sk_' + crypto.randomBytes(24).toString('base64url');
}

class ChannelStore {
  constructor({ redisMesh, ingestEndpoint, playbackBase }) {
    this.redis = redisMesh;
    this.ingestEndpoint = ingestEndpoint || process.env.INGEST_ENDPOINT || 'http://localhost:2020';
    this.playbackBase = playbackBase || process.env.PLAYBACK_BASE || 'http://localhost:2020';
  }

  get connected() { return this.redis && this.redis.connected; }
  get client() { return this.redis.client; }

  async create({ name, webhookUrl, recordingConfiguration, thumbnailConfig, authorized, type }) {
    if (!this.connected) throw new Error('Redis not connected');
    const arn = newArn();
    const streamKey = newStreamKey();
    const recCfg = decodeRecordingConfig(recordingConfiguration);
    const thumbCfg = decodeThumbnailConfig(thumbnailConfig);
    const channelType = type === 'PRIVATE' ? 'PRIVATE' : 'STANDARD';
    const channel = {
      arn,
      name: name || arn.split('/').pop(),
      streamKey,
      createdAt: new Date().toISOString(),
      ingestEndpoint: `${this.ingestEndpoint}/api/channels/${encodeURIComponent(arn)}/whip`,
      playbackUrl: `${this.playbackBase}/api/channels/${encodeURIComponent(arn)}/whep`,
      webhookUrl: webhookUrl || '',
      recordingConfiguration: JSON.stringify(serializeRecordingConfig(recCfg)),
      thumbnailConfig: JSON.stringify(thumbCfg),
      authorized: authorized ? 'true' : 'false',
      type: channelType
    };
    await this.client.hSet(`channel:${arn}`, channel);
    await this.client.set(`streamkey:${streamKey}`, arn);
    // Bucket dual-write — always-on regardless of CHANNEL_STORE_USE_BUCKET so
    // the bucket is warm before the flag is ever read. Failures are best-effort
    // (the channel HASH is the source of truth; the bucket SET is a fast-path
    // index for list()).
    try { await this.client.sAdd(bucketKey(arn), arn); } catch (_) { /* best-effort */ }
    return { ...channel, recordingConfiguration: recCfg, thumbnailConfig: thumbCfg, authorized: Boolean(authorized), type: channelType };
  }

  async setWebhookUrl(arn, url) {
    if (!this.connected) return null;
    const ch = await this.get(arn);
    if (!ch) return null;
    await this.client.hSet(`channel:${arn}`, { webhookUrl: url || '' });
    return { ...ch, webhookUrl: url || '' };
  }

  async setRecordingConfiguration(arn, config) {
    if (!this.connected) return null;
    const ch = await this.get(arn);
    if (!ch) return null;
    const recCfg = decodeRecordingConfig(config);
    await this.client.hSet(`channel:${arn}`, { recordingConfiguration: JSON.stringify(serializeRecordingConfig(recCfg)) });
    return { ...ch, recordingConfiguration: recCfg };
  }

  async setThumbnailConfig(arn, config) {
    if (!this.connected) return null;
    const ch = await this.get(arn);
    if (!ch) return null;
    const thumbCfg = decodeThumbnailConfig(config);
    await this.client.hSet(`channel:${arn}`, { thumbnailConfig: JSON.stringify(thumbCfg) });
    return { ...ch, thumbnailConfig: thumbCfg };
  }

  async setAuthorized(arn, authorized) {
    if (!this.connected) return null;
    const ch = await this.get(arn);
    if (!ch) return null;
    await this.client.hSet(`channel:${arn}`, { authorized: authorized ? 'true' : 'false' });
    return { ...ch, authorized: Boolean(authorized) };
  }

  async setType(arn, type) {
    if (!this.connected) return null;
    const ch = await this.get(arn);
    if (!ch) return null;
    const channelType = type === 'PRIVATE' ? 'PRIVATE' : 'STANDARD';
    await this.client.hSet(`channel:${arn}`, { type: channelType });
    return { ...ch, type: channelType };
  }

  async get(arn) {
    if (!this.connected) return null;
    const data = await this.client.hGetAll(`channel:${arn}`);
    return normalizeChannel(data);
  }

  /**
   * List all channels.
   *
   * Read-path selection (Wave 8 Stream 8.1):
   *   - CHANNEL_STORE_USE_BUCKET=true (default) → `_listBucket()`: SUNION
   *     across 64 bucket SETs + N×HGETALL. O(channels) reads but avoids the
   *     blocking KEYS keyspace scan.
   *   - CHANNEL_STORE_USE_BUCKET=false → `_listLegacy()`: KEYS 'channel:*'
   *     fallback (preserved for the migration window / operator rollback).
   *
   * @returns {Promise<object[]>}
   */
  async list() {
    if (!this.connected) return [];
    if (CHANNEL_STORE_USE_BUCKET) {
      return this._listBucket();
    }
    return this._listLegacy();
  }

  /**
   * Legacy KEYS-scan list path (preserved for fallback / rollback).
   *
   * Issues `KEYS channel:*` — O(keyspace), blocking. Hot path at 10K channels
   * takes tens of ms. Kept so operators can flip CHANNEL_STORE_USE_BUCKET=false
   * during the migration window without losing functionality.
   *
   * @returns {Promise<object[]>}
   */
  async _listLegacy() {
    const keys = await this.client.keys('channel:*');
    const out = [];
    for (const k of keys) {
      // Skip non-channel keys that match the glob (bucket keys, tombstones, etc.)
      if (!k.startsWith('channel:') || k.startsWith(BUCKET_KEY_PREFIX)) continue;
      const data = await this.client.hGetAll(k);
      const ch = normalizeChannel(data);
      if (ch) {
        const { streamKey, ...rest } = ch;
        out.push(rest);
      }
    }
    return out;
  }

  /**
   * Bucket-index list path (Wave 8 Stream 8.1).
   *
   * Reads all 64 bucket SETs via a single SUNION call, then fetches each
   * channel HASH individually. No KEYS scan — O(channels + buckets) with
   * bounded Redis blocking per individual command.
   *
   * Migration safety: if all bucket SETs are empty but legacy KEYS would find
   * channels, logs a warning (dual-write skew during a rolling deploy where
   * old pods haven't started writing buckets yet).
   *
   * @returns {Promise<object[]>}
   */
  async _listBucket() {
    // Build the list of all 64 bucket key names.
    const bucketKeys = [];
    for (let i = 0; i < BUCKET_COUNT; i++) {
      bucketKeys.push(`${BUCKET_KEY_PREFIX}${i}`);
    }
    // SUNION returns the union of all member SETs in one round-trip.
    let arns = [];
    try {
      const result = await this.client.sUnion(bucketKeys);
      if (Array.isArray(result)) arns = result;
    } catch (err) {
      // Fall through to legacy on SUNION error (e.g. old Redis version).
      process.emitWarning(
        `channelStore._listBucket: SUNION failed (${err && err.message}); falling back to legacy KEYS scan`,
        'ChannelStoreBucketWarn'
      );
      return this._listLegacy();
    }

    // Migration safety check: if bucket result is empty, verify legacy path
    // also agrees. A discrepancy means dual-write skew (old pods rolling).
    if (arns.length === 0) {
      let legacyCount = 0;
      try {
        const legacyKeys = await this.client.keys('channel:*');
        // Filter to real channel keys (not bucket keys, tombstones, etc.)
        legacyCount = legacyKeys.filter(
          k => k.startsWith('channel:') && !k.startsWith(BUCKET_KEY_PREFIX)
        ).length;
      } catch (_) { /* best-effort */ }
      if (legacyCount > 0) {
        process.emitWarning(
          `channelStore._listBucket: bucket index is empty but legacy KEYS found ${legacyCount} channel(s) — dual-write skew during rolling deploy`,
          'ChannelStoreBucketSkewWarn'
        );
        // Return legacy data during the skew window rather than returning [].
        return this._listLegacy();
      }
    }

    const out = [];
    for (const arn of arns) {
      const data = await this.client.hGetAll(`channel:${arn}`);
      const ch = normalizeChannel(data);
      if (ch) {
        const { streamKey, ...rest } = ch;
        out.push(rest);
      }
    }
    return out;
  }

  async delete(arn) {
    if (!this.connected) return false;
    const ch = await this.get(arn);
    if (!ch) return false;
    await this.client.del(`channel:${arn}`);
    if (ch.streamKey) await this.client.del(`streamkey:${ch.streamKey}`);
    // Tombstone so callers (eg POST /api/sessions/:id/join) can distinguish
    // "channel was deleted out from under you" (410 Gone — gateway FE should
    // clear stale state) from "channel ARN never existed" (404 — likely a
    // typo / wrong region). 1h TTL is plenty for any stale client/tab to
    // discover the deletion before we let the ARN look like a 404 again.
    try { await this.client.set(`tombstone:${arn}`, '1', { EX: 3600 }); }
    catch (_) { /* tombstone is best-effort; missing it falls back to 404 */ }
    // Bucket dual-write — remove from bucket SET. Always-on, best-effort.
    try { await this.client.sRem(bucketKey(arn), arn); } catch (_) { /* best-effort */ }
    return true;
  }

  async wasDeleted(arn) {
    if (!this.connected) return false;
    try {
      const v = await this.client.get(`tombstone:${arn}`);
      return v != null;
    } catch (_) {
      return false;
    }
  }

  async rotateKey(arn) {
    const ch = await this.get(arn);
    if (!ch) return null;
    if (ch.streamKey) await this.client.del(`streamkey:${ch.streamKey}`);
    const streamKey = newStreamKey();
    await this.client.hSet(`channel:${arn}`, { streamKey });
    await this.client.set(`streamkey:${streamKey}`, arn);
    return { ...ch, streamKey };
  }

  async resolveByKey(streamKey) {
    if (!this.connected) return null;
    const arn = await this.client.get(`streamkey:${streamKey}`);
    return arn ? this.get(arn) : null;
  }
}

module.exports = ChannelStore;
module.exports.BUCKET_COUNT = BUCKET_COUNT;
module.exports.BUCKET_KEY_PREFIX = BUCKET_KEY_PREFIX;
module.exports.bucketKey = bucketKey;
module.exports.fnv1a32 = fnv1a32;
