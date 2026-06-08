// Redis-backed Channels store (IVS-shaped resource).
// Key layout:
//   channel:<arn>            HASH of {arn, name, streamKey, createdAt, ingestEndpoint, playbackUrl, webhookUrl?, recordingConfiguration?, thumbnailConfig?}
//   streamkey:<key>          STRING -> arn (reverse lookup for ingest auth)
//
// recordingConfiguration / thumbnailConfig are stored as JSON strings; decoded on read.
const crypto = require('crypto');
const {
  isRecordingProfile,
  resolveRecordingProfile,
  RECORDING_PROFILE_REGISTRY_VERSION,
} = require('@connorhoehn/event-catalog');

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

  async list() {
    if (!this.connected) return [];
    const keys = await this.client.keys('channel:*');
    const out = [];
    for (const k of keys) {
      const data = await this.client.hGetAll(k);
      const ch = normalizeChannel(data);
      if (ch) {
        // omit streamKey from list view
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
