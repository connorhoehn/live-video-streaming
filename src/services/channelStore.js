// Redis-backed Channels store (IVS-shaped resource).
// Key layout:
//   channel:<arn>            HASH of {arn, name, streamKey, createdAt, ingestEndpoint, playbackUrl, webhookUrl?}
//   streamkey:<key>          STRING -> arn (reverse lookup for ingest auth)
const crypto = require('crypto');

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

  async create({ name, webhookUrl }) {
    if (!this.connected) throw new Error('Redis not connected');
    const arn = newArn();
    const streamKey = newStreamKey();
    const channel = {
      arn,
      name: name || arn.split('/').pop(),
      streamKey,
      createdAt: new Date().toISOString(),
      ingestEndpoint: `${this.ingestEndpoint}/api/channels/${encodeURIComponent(arn)}/whip`,
      playbackUrl: `${this.playbackBase}/api/channels/${encodeURIComponent(arn)}/whep`,
      webhookUrl: webhookUrl || ''
    };
    await this.client.hSet(`channel:${arn}`, channel);
    await this.client.set(`streamkey:${streamKey}`, arn);
    return channel;
  }

  async setWebhookUrl(arn, url) {
    if (!this.connected) return null;
    const ch = await this.get(arn);
    if (!ch) return null;
    await this.client.hSet(`channel:${arn}`, { webhookUrl: url || '' });
    return { ...ch, webhookUrl: url || '' };
  }

  async get(arn) {
    if (!this.connected) return null;
    const data = await this.client.hGetAll(`channel:${arn}`);
    return data && data.arn ? data : null;
  }

  async list() {
    if (!this.connected) return [];
    const keys = await this.client.keys('channel:*');
    const out = [];
    for (const k of keys) {
      const data = await this.client.hGetAll(k);
      if (data && data.arn) {
        // omit streamKey from list view
        const { streamKey, ...rest } = data;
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
    return true;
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
