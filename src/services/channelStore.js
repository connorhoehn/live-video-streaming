// Redis-backed Channels store (IVS-shaped resource).
// Key layout:
//   channel:<arn>            HASH of {arn, name, streamKey, createdAt, ingestEndpoint, playbackUrl, webhookUrl?, recordingConfiguration?, thumbnailConfig?, tags?}
//   streamkey:<key>          STRING -> arn (reverse lookup for ingest auth)
//   channel:bucket:<n>       SET of arns assigned to this bucket (0-63, dual-write)
//
// recordingConfiguration / thumbnailConfig / tags are stored as JSON strings; decoded on read.
// playbackRestrictionPolicy (src/auth/playbackRestriction.js) is a JSON string
// too, present only when set; decoded to an object on read.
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
} = require('@connorhoehn/event-catalog');
const { CHANNEL_STORE_USE_BUCKET } = require('../config/flags');
const { purgeStreamSessions } = require('./streamSessionStore');
const { purgeParticipants } = require('./participantStore');
const { purgePublishControl } = require('./publishControl');
const { normalizePlaybackRestrictionPolicy } = require('../auth/playbackRestriction');

// The stored policy, or undefined when absent or unreadable (no restriction).
function decodePlaybackRestrictionPolicy(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return v && typeof v === 'object' && !Array.isArray(v) ? normalizePlaybackRestrictionPolicy(v) : undefined;
  } catch (_) {
    return undefined;
  }
}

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
  // Interval thumbnails during a recording
  // (src/recording/thumbnailConfiguration.js).
  'thumbnailConfiguration',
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

// Tags: a string→string map (IVS limits, enforced at the API by
// validateTags). Stored as a JSON string; a missing or unreadable field
// reads as {} so every channel has a tags object.
function decodeTags(raw) {
  if (!raw) return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v;
    return out;
  } catch (_) {
    return {};
  }
}

const TAG_LIMITS = Object.freeze({ maxTags: 50, maxKeyLength: 128, maxValueLength: 256 });

/**
 * Validate a channel `tags` value against IVS's limits: an object of at most
 * 50 string→string entries, keys 1–128 characters, values 0–256 characters,
 * and no key starting with `aws:` (reserved in IVS). Returns an error
 * message, or null when valid.
 */
function validateTags(tags) {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) return 'tags must be an object of string keys to string values';
  const entries = Object.entries(tags);
  if (entries.length > TAG_LIMITS.maxTags) return `tags may hold at most ${TAG_LIMITS.maxTags} entries`;
  for (const [k, v] of entries) {
    if (k.length < 1 || k.length > TAG_LIMITS.maxKeyLength) return `tag keys must be 1-${TAG_LIMITS.maxKeyLength} characters`;
    if (k.toLowerCase().startsWith('aws:')) return 'tag keys may not start with "aws:"';
    if (typeof v !== 'string') return `tag "${k}" must have a string value`;
    if (v.length > TAG_LIMITS.maxValueLength) return `tag values must be at most ${TAG_LIMITS.maxValueLength} characters`;
  }
  return null;
}

function normalizeChannel(data) {
  if (!data || !data.arn) return null;
  const { recordingConfiguration, thumbnailConfig, authorized, type, tags, playbackRestrictionPolicy, ...rest } = data;
  const policy = decodePlaybackRestrictionPolicy(playbackRestrictionPolicy);
  return {
    ...rest,
    ...(policy ? { playbackRestrictionPolicy: policy } : {}),
    recordingConfiguration: decodeRecordingConfig(recordingConfiguration),
    thumbnailConfig: decodeThumbnailConfig(thumbnailConfig),
    authorized: authorized === 'true' || authorized === true,
    type: type === 'PRIVATE' ? 'PRIVATE' : 'STANDARD',
    tags: decodeTags(tags),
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

  async create({ name, webhookUrl, recordingConfiguration, thumbnailConfig, authorized, type, tags }) {
    if (!this.connected) throw new Error('Redis not connected');
    const arn = newArn();
    const streamKey = newStreamKey();
    const recCfg = decodeRecordingConfig(recordingConfiguration);
    const thumbCfg = decodeThumbnailConfig(thumbnailConfig);
    const channelType = type === 'PRIVATE' ? 'PRIVATE' : 'STANDARD';
    const channelTags = decodeTags(tags);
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
      type: channelType,
      tags: JSON.stringify(channelTags),
    };
    await this.client.hSet(`channel:${arn}`, channel);
    await this.client.set(`streamkey:${streamKey}`, arn);
    // Bucket dual-write — always-on regardless of CHANNEL_STORE_USE_BUCKET so
    // the bucket is warm before the flag is ever read. Failures are best-effort
    // (the channel HASH is the source of truth; the bucket SET is a fast-path
    // index for list()).
    try { await this.client.sAdd(bucketKey(arn), arn); } catch (_) { /* best-effort */ }
    return { ...channel, recordingConfiguration: recCfg, thumbnailConfig: thumbCfg, authorized: Boolean(authorized), type: channelType, tags: channelTags };
  }

  /**
   * Apply several mutable fields in one HSET (atomic in Redis), for
   * PATCH /api/channels/:arn. Accepts name, type, authorized, tags,
   * webhookUrl, thumbnailConfig and playbackRestrictionPolicy (null
   * removes it; validate with src/auth/playbackRestriction.js); the caller validates the values
   * (src/api/channels/index.js). Other keys are ignored. Recording
   * configuration is not accepted: its own route has side effects.
   *
   * @returns {Promise<object|null>} the updated channel, null if not found
   */
  async update(arn, fields) {
    if (!this.connected) return null;
    const ch = await this.get(arn);
    if (!ch) return null;
    const f = fields || {};
    const write = {};
    if (f.name !== undefined) write.name = String(f.name);
    if (f.type !== undefined) write.type = f.type === 'PRIVATE' ? 'PRIVATE' : 'STANDARD';
    if (f.authorized !== undefined) write.authorized = f.authorized ? 'true' : 'false';
    if (f.tags !== undefined) write.tags = JSON.stringify(decodeTags(f.tags));
    if (f.webhookUrl !== undefined) write.webhookUrl = f.webhookUrl || '';
    if (f.thumbnailConfig !== undefined) write.thumbnailConfig = JSON.stringify(decodeThumbnailConfig(f.thumbnailConfig));
    const clearPolicy = f.playbackRestrictionPolicy === null;
    if (f.playbackRestrictionPolicy !== undefined && !clearPolicy) {
      write.playbackRestrictionPolicy = JSON.stringify(normalizePlaybackRestrictionPolicy(f.playbackRestrictionPolicy));
    }
    if (Object.keys(write).length) await this.client.hSet(`channel:${arn}`, write);
    if (clearPolicy) await this.client.hDel(`channel:${arn}`, 'playbackRestrictionPolicy');
    return this.get(arn);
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

  /**
   * One page of channels, without the stream key, for GET /api/channels.
   *
   * Walk order is (bucket index, ARN): both are fixed for a channel's
   * lifetime, so the cursor `{ b, a }` (the last bucket and ARN returned)
   * stays valid however channels are created or deleted in between. A
   * channel that exists for the whole walk is returned exactly once; one
   * created during the walk is returned only if it sorts after the cursor;
   * a deleted one is not returned once its row is gone. Only the ARNs of the
   * buckets walked are read, plus one HGETALL per channel on the page (sent
   * together, so node-redis pipelines them). A page can hold fewer than
   * maxResults channels when bucket members have no row (dual-write skew);
   * the cursor still advances.
   *
   * @param {{ maxResults: number, after?: { b: number, a: string } | null }} opts
   * @returns {Promise<{ items: object[], next: { b: number, a: string } | null }>}
   */
  async listPage({ maxResults, after = null }) {
    if (!this.connected) return { items: [], next: null };
    if (!CHANNEL_STORE_USE_BUCKET) return this._pageInMemory(await this._listLegacy(), maxResults, after);

    const refs = [];
    let anyMember = false;
    const firstBucket = after ? after.b : 0;
    // Fetch bucket memberships a few at a time until the page (+1, to know
    // whether there is more) is filled.
    const CHUNK = 8;
    for (let b = firstBucket; b < BUCKET_COUNT && refs.length <= maxResults; b += CHUNK) {
      const ids = [];
      for (let i = b; i < Math.min(b + CHUNK, BUCKET_COUNT); i++) ids.push(i);
      const sets = await Promise.all(ids.map((i) => this.client.sMembers(`${BUCKET_KEY_PREFIX}${i}`)));
      for (let j = 0; j < ids.length && refs.length <= maxResults; j++) {
        const members = (Array.isArray(sets[j]) ? sets[j] : []).slice().sort();
        if (members.length) anyMember = true;
        for (const arn of members) {
          if (after && ids[j] === after.b && arn <= after.a) continue;
          refs.push({ b: ids[j], a: arn });
          if (refs.length > maxResults) break;
        }
      }
    }

    // Same migration guard as _listBucket: an empty index while channel rows
    // exist means old pods are not dual-writing yet; serve from the rows.
    if (!after && !anyMember) {
      let legacyCount = 0;
      try {
        legacyCount = (await this.client.keys('channel:*'))
          .filter((k) => k.startsWith('channel:') && !k.startsWith(BUCKET_KEY_PREFIX)).length;
      } catch (_) { /* best-effort */ }
      if (legacyCount > 0) return this._pageInMemory(await this._listLegacy(), maxResults, null);
    }

    const pageRefs = refs.slice(0, maxResults);
    const rows = await Promise.all(pageRefs.map((r) => this.client.hGetAll(`channel:${r.a}`)));
    const items = [];
    for (const data of rows) {
      const ch = normalizeChannel(data);
      if (!ch) continue;
      const { streamKey, ...rest } = ch;
      items.push(rest);
    }
    const last = pageRefs[pageRefs.length - 1];
    return { items, next: refs.length > maxResults && last ? { b: last.b, a: last.a } : null };
  }

  // Page an already-loaded channel list in the same (bucket, ARN) order.
  _pageInMemory(all, maxResults, after) {
    const keyed = all.map((ch) => ({ b: fnv1a32(ch.arn) % BUCKET_COUNT, a: ch.arn, ch }))
      .sort((x, y) => (x.b - y.b) || (x.a < y.a ? -1 : x.a > y.a ? 1 : 0));
    const rest = after
      ? keyed.filter((k) => k.b > after.b || (k.b === after.b && k.a > after.a))
      : keyed;
    const page = rest.slice(0, maxResults);
    const last = page[page.length - 1];
    return {
      items: page.map((k) => k.ch),
      next: rest.length > maxResults && last ? { b: last.b, a: last.a } : null,
    };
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
    // Stream session history belongs to the channel. Purged here so every
    // deletion path (DELETE, session end, the reaper, admin prune) drops it.
    try { await purgeStreamSessions(this.client, arn); } catch (_) { /* best-effort */ }
    // So are its participants and their publish permissions.
    try { await purgeParticipants(this.client, arn); } catch (_) { /* best-effort */ }
    try { await purgePublishControl(this.client, arn); } catch (_) { /* best-effort */ }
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
module.exports.validateTags = validateTags;
module.exports.TAG_LIMITS = TAG_LIMITS;
