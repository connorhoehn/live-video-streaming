// @local-ivs/sdk-shim
// AWS SDK-shaped client surface that routes to a local IVS-compatible cluster.
// No Command-pattern: methods are direct (createChannel/getChannel/...).
// Return shapes mirror @aws-sdk/client-ivs and @aws-sdk/client-ivs-realtime
// closely enough for thin substitution.

const DEFAULT_ENDPOINT = 'http://localhost:3001';

function joinUrl(base, path) {
  return base.replace(/\/+$/, '') + path;
}

async function request(endpoint, method, path, { body, bearer } = {}) {
  const headers = { 'accept': 'application/json' };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (bearer) headers['authorization'] = `Bearer ${bearer}`;
  const res = await fetch(joinUrl(endpoint, path), { method, headers, body: payload });
  if (res.status === 204) return null;
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error((data && data.error) || `HTTP ${res.status}`);
    err.statusCode = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

// Project a stored channel (channelStore shape) into the AWS IVS Channel shape.
function toAwsChannel(c) {
  if (!c) return null;
  return {
    arn: c.arn,
    name: c.name,
    ingestEndpoint: c.ingestEndpoint,
    playbackUrl: c.playbackUrl,
    type: 'STANDARD',
    latencyMode: 'LOW',
    authorized: false,
    recordingConfigurationArn: '',
    tags: {}
  };
}

function toAwsStreamKey(c) {
  if (!c || !c.streamKey) return undefined;
  return { value: c.streamKey, channelArn: c.arn, arn: `${c.arn}/streamkey`, tags: {} };
}

// Ivs (channels)
class IvsClient {
  constructor({ endpoint = DEFAULT_ENDPOINT, adminBearer } = {}) {
    this.endpoint = endpoint;
    this.adminBearer = adminBearer;
  }

  async createChannel({ name } = {}) {
    const c = await request(this.endpoint, 'POST', '/api/channels', {
      body: { name },
      bearer: this.adminBearer
    });
    return { channel: toAwsChannel(c), streamKey: toAwsStreamKey(c) };
  }

  async getChannel({ arn }) {
    if (!arn) throw new Error('arn required');
    const c = await request(this.endpoint, 'GET', `/api/channels/${encodeURIComponent(arn)}`, {
      bearer: this.adminBearer
    });
    return { channel: toAwsChannel(c) };
  }

  async listChannels() {
    const list = await request(this.endpoint, 'GET', '/api/channels', { bearer: this.adminBearer });
    return { channels: (list || []).map(toAwsChannel) };
  }

  async deleteChannel({ arn }) {
    if (!arn) throw new Error('arn required');
    await request(this.endpoint, 'DELETE', `/api/channels/${encodeURIComponent(arn)}`, {
      bearer: this.adminBearer
    });
    return {};
  }

  async getStreamKey({ arn }) {
    // Server's GET /api/channels/:arn includes streamKey for owners.
    if (!arn) throw new Error('arn required');
    const c = await request(this.endpoint, 'GET', `/api/channels/${encodeURIComponent(arn)}`, {
      bearer: this.adminBearer
    });
    const sk = toAwsStreamKey(c);
    if (!sk) {
      const err = new Error('streamKey not visible (admin bearer may be required)');
      err.statusCode = 403;
      throw err;
    }
    return { streamKey: sk };
  }
}

// IvsRealTime (Stages). Stages are modeled on top of channels in this cluster.
class IvsRealTimeClient {
  constructor({ endpoint = DEFAULT_ENDPOINT, adminBearer } = {}) {
    this.endpoint = endpoint;
    this.adminBearer = adminBearer;
  }

  async createStage({ name } = {}) {
    const c = await request(this.endpoint, 'POST', '/api/channels', {
      body: { name },
      bearer: this.adminBearer
    });
    return {
      stage: {
        arn: c.arn,
        name: c.name,
        activeSessionId: '',
        tags: {}
      },
      // Stash the streamKey alongside so callers can mint participant tokens.
      streamKey: toAwsStreamKey(c)
    };
  }

  // AWS shape: createParticipantToken({ stageArn, attributes?, capabilities?, duration? })
  // Local server requires Bearer streamKey. Caller must pass it via `streamKey`
  // (or default to the client's adminBearer).
  async createParticipantToken({ stageArn, attributes, capabilities, duration, streamKey } = {}) {
    if (!stageArn) throw new Error('stageArn required');
    const role = Array.isArray(capabilities) && capabilities.includes('PUBLISH')
      ? 'publisher'
      : 'subscriber';
    const ttlSeconds = duration ? Number(duration) * 60 : 3600;
    const data = await request(
      this.endpoint,
      'POST',
      `/api/channels/${encodeURIComponent(stageArn)}/participant-tokens`,
      {
        body: { role, ttlSeconds },
        bearer: streamKey || this.adminBearer
      }
    );
    return {
      participantToken: {
        token: data.token,
        expiresAt: data.expiresAt,
        capabilities: capabilities || (role === 'publisher' ? ['PUBLISH', 'SUBSCRIBE'] : ['SUBSCRIBE']),
        attributes: attributes || {},
        participantId: '',
        duration: duration || 60
      }
    };
  }
}

export { IvsClient, IvsRealTimeClient };
export default { IvsClient, IvsRealTimeClient };
