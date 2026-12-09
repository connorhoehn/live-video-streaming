'use strict';
/**
 * PUT /api/channels/:arn/recording-config updates the fields it is given and
 * keeps the rest of the stored recording configuration.
 *
 * Before: the handler rebuilt the config from { enabled, destination, s3,
 * gcs, azure }, so every PUT dropped `recordingProfile`,
 * `startWhenParticipants` and anything else stored. It accepted destinations
 * `gcs` / `azure`, which no storage backend implements (createBackend in
 * src/storage throws at recording time), and an `s3.endpoint` pointing at an
 * internal address. Its response, like the other owner write responses,
 * carried the stored S3 access and secret keys.
 *
 * Uses the real ChannelStore over an in-memory Redis stand-in.
 *
 * Run: node --test test/api/channels/recording-config-update.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'recording-config-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.LVS_WEBHOOK_ALLOWED_HOSTS;

const ChannelStore = require('../../../src/services/channelStore');
const apiRouter = require('../../../src/handlers/api/index');

function memoryRedis() {
  const store = new Map();
  return {
    connected: true,
    client: {
      async hSet(key, fields) { store.set(key, { ...(store.get(key) || {}), ...fields }); },
      async hGetAll(key) { return { ...(store.get(key) || {}) }; },
      async set(key, value) { store.set(key, value); },
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async del(key) { store.delete(key); },
      async sAdd() {},
    },
    _store: store,
  };
}

// DNS stand-in: names under .internal resolve to a private address, the rest
// to a public one.
async function lookup(host) {
  if (host.endsWith('.internal')) return [{ address: '10.0.0.7', family: 4 }];
  return [{ address: '93.184.216.34', family: 4 }];
}

const enc = encodeURIComponent;
let redis;
let channelStore;
let server;
let base;
let arn;
let streamKey;

before(async () => {
  redis = memoryRedis();
  channelStore = new ChannelStore({ redisMesh: redis });
  const app = express();
  app.use('/api', apiRouter({
    channelStore,
    webhookTargetLookup: lookup,
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map(), getProducer: () => null },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

beforeEach(async () => {
  const ch = await channelStore.create({
    name: 'rc',
    recordingConfiguration: {
      enabled: true,
      destination: 's3',
      recordingProfile: 'hangout',
      startWhenParticipants: 2,
      s3: { bucket: 'recs', region: 'us-east-1', accessKey: 'AKIA_STORED', secretKey: 'SECRET_STORED' },
    },
  });
  arn = ch.arn;
  streamKey = ch.streamKey;
});

function stored() {
  return JSON.parse(redis._store.get(`channel:${arn}`).recordingConfiguration);
}

async function put(path, body, token = streamKey) {
  const res = await fetch(`${base}/api/channels/${enc(arn)}${path}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

describe('PUT /:arn/recording-config merges onto the stored config', () => {
  it('turning recording off keeps the profile, the participant threshold and the destination', async () => {
    const res = await put('/recording-config', { enabled: false });
    assert.equal(res.status, 200, res.text);
    const cfg = stored();
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.recordingProfile, 'hangout');
    assert.equal(cfg.startWhenParticipants, 2);
    assert.equal(cfg.destination, 's3');
    assert.equal(cfg.s3.bucket, 'recs');
  });

  it('an s3 update without credentials keeps the stored credentials', async () => {
    const res = await put('/recording-config', { enabled: true, destination: 's3', s3: { bucket: 'recs2', region: 'eu-west-1' } });
    assert.equal(res.status, 200, res.text);
    const cfg = stored();
    assert.equal(cfg.s3.bucket, 'recs2');
    assert.equal(cfg.s3.region, 'eu-west-1');
    assert.equal(cfg.s3.accessKey, 'AKIA_STORED');
    assert.equal(cfg.s3.secretKey, 'SECRET_STORED');
    assert.equal(cfg.recordingProfile, 'hangout');
  });

  it('switching to local keeps the profile', async () => {
    const res = await put('/recording-config', { enabled: true, destination: 'local' });
    assert.equal(res.status, 200, res.text);
    assert.equal(stored().destination, 'local');
    assert.equal(stored().recordingProfile, 'hangout');
  });
});

describe('PUT /:arn/recording-config validation', () => {
  for (const destination of ['gcs', 'azure', 'ftp']) {
    it(`destination ${destination} has no storage backend and is refused`, async () => {
      const res = await put('/recording-config', { enabled: true, destination });
      assert.equal(res.status, 400, res.text);
      assert.equal(stored().destination, 's3');
    });
  }

  it('s3 still needs a bucket and region', async () => {
    const res = await put('/recording-config', { enabled: true, destination: 's3', s3: { bucket: '' } });
    assert.equal(res.status, 400, res.text);
  });

  for (const endpoint of ['http://169.254.169.254/', 'http://127.0.0.1:9000', 'http://minio.internal:9000', 'file:///etc/passwd']) {
    it(`an s3 endpoint of ${endpoint} is refused`, async () => {
      const res = await put('/recording-config', {
        enabled: true, destination: 's3', s3: { bucket: 'recs', region: 'us-east-1', endpoint },
      });
      assert.equal(res.status, 400, res.text);
      assert.equal(stored().s3.endpoint, undefined);
    });
  }

  it('a public s3 endpoint is accepted', async () => {
    const res = await put('/recording-config', {
      enabled: true, destination: 's3', s3: { bucket: 'recs', region: 'us-east-1', endpoint: 'https://objects.example.com' },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(stored().s3.endpoint, 'https://objects.example.com');
  });

  it('an operator-allowlisted internal endpoint is accepted', async () => {
    process.env.LVS_WEBHOOK_ALLOWED_HOSTS = 'minio.internal';
    try {
      const res = await put('/recording-config', {
        enabled: true, destination: 's3', s3: { bucket: 'recs', region: 'us-east-1', endpoint: 'http://minio.internal:9000' },
      });
      assert.equal(res.status, 200, res.text);
    } finally {
      delete process.env.LVS_WEBHOOK_ALLOWED_HOSTS;
    }
  });

  it('channel create applies the same endpoint and destination checks', async () => {
    const create = async (recordingConfiguration) => {
      const res = await fetch(`${base}/api/channels`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ name: 'x', recordingConfiguration }),
      });
      return { status: res.status, body: await res.json() };
    };
    assert.equal((await create({ enabled: true, destination: 'gcs' })).status, 400);
    assert.equal((await create({
      enabled: true, destination: 's3', s3: { bucket: 'b', region: 'r', endpoint: 'http://10.1.2.3' },
    })).status, 400);
    const ok = await create({
      enabled: true, destination: 's3', s3: { bucket: 'b', region: 'r', accessKey: 'AKIA_NEW', secretKey: 'SECRET_NEW' },
    });
    assert.equal(ok.status, 201);
    assert.ok(ok.body.streamKey, 'the creator still receives the stream key');
    assert.ok(!JSON.stringify(ok.body).includes('SECRET_NEW'), 'secretKey must not be returned');
    assert.ok(!JSON.stringify(ok.body).includes('AKIA_NEW'), 'accessKey must not be returned');
  });
});

describe('owner write responses carry no storage credentials', () => {
  const noSecrets = (text) => {
    assert.ok(!text.includes('SECRET_STORED'), 'secretKey must not be returned');
    assert.ok(!text.includes('AKIA_STORED'), 'accessKey must not be returned');
  };

  it('recording-config', async () => {
    const res = await put('/recording-config', { enabled: false });
    assert.equal(res.status, 200);
    assert.equal(res.body.recordingConfiguration.s3.bucket, 'recs');
    noSecrets(res.text);
  });

  it('webhook, thumbnail-config, authorized, type', async () => {
    for (const [path, body] of [
      ['/webhook', { url: 'https://hooks.example.com/x' }],
      ['/thumbnail-config', { enabled: true, intervalSeconds: 5 }],
      ['/authorized', { authorized: true }],
      ['/type', { type: 'PRIVATE' }],
    ]) {
      const res = await put(path, body);
      assert.equal(res.status, 200, `${path}: ${res.text}`);
      noSecrets(res.text);
    }
  });
});

// SEC-10: the pod's own AWS credentials reach only allowlisted buckets.
describe('a bucket without the channel\'s own keys must be allowlisted', () => {
  const createWith = async (recordingConfiguration) => {
    const res = await fetch(`${base}/api/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ name: 'x', recordingConfiguration }),
    });
    return { status: res.status, body: await res.json() };
  };

  it('channel create refuses an unlisted bucket with 403 BUCKET_NOT_ALLOWED', async () => {
    delete process.env.RECORDING_BUCKET_ALLOWLIST;
    const res = await createWith({ enabled: true, destination: 's3', s3: { bucket: 'someone-elses', region: 'us-east-1' } });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'BUCKET_NOT_ALLOWED');
    assert.match(res.body.error, /RECORDING_BUCKET_ALLOWLIST/);
  });

  it('channel create accepts an allowlisted bucket, or any bucket with the channel\'s own keys', async () => {
    process.env.RECORDING_BUCKET_ALLOWLIST = 'pod-recordings, other';
    try {
      assert.equal((await createWith({ enabled: true, destination: 's3', s3: { bucket: 'pod-recordings', region: 'us-east-1' } })).status, 201);
    } finally {
      delete process.env.RECORDING_BUCKET_ALLOWLIST;
    }
    assert.equal((await createWith({
      enabled: true, destination: 's3', s3: { bucket: 'own', region: 'us-east-1', accessKey: 'AKIA_OWN', secretKey: 'SECRET_OWN' },
    })).status, 201);
  });

  it('one key without the other does not count as the channel\'s own credentials', async () => {
    const res = await createWith({ enabled: true, destination: 's3', s3: { bucket: 'half', region: 'us-east-1', accessKey: 'AKIA_ONLY' } });
    assert.equal(res.status, 403);
  });

  it('PUT /recording-config checks the merged config: stored keys still count, an unlisted bucket without keys does not', async () => {
    // The stored config carries keys, so moving the bucket keeps them.
    assert.equal((await put('/recording-config', { enabled: true, s3: { bucket: 'recs3' } })).status, 200);
    const ch = await channelStore.create({ name: 'nokeys', recordingConfiguration: { enabled: false, destination: 'local' } });
    const res = await fetch(`${base}/api/channels/${enc(ch.arn)}/recording-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ch.streamKey}` },
      body: JSON.stringify({ enabled: true, destination: 's3', s3: { bucket: 'someone-elses', region: 'us-east-1' } }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'BUCKET_NOT_ALLOWED');
    const after = await channelStore.get(ch.arn);
    assert.notEqual(after.recordingConfiguration.destination, 's3', 'the refused config is not stored');
  });
});

// SEC-10 follow-up: the endpoint, not the bucket field, decides which bucket S3
// reads a signed request as. A listed bucket name with another bucket's host
// would have the pod's credentials sign for that other bucket.
describe('a channel endpoint is refused unless the channel brings its own keys', () => {
  const VHOST = 'https://victim-bucket.s3.us-east-1.amazonaws.com';
  const PATH = 'https://s3.us-east-1.amazonaws.com/victim-bucket';
  const createWith = async (recordingConfiguration) => {
    const res = await fetch(`${base}/api/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ name: 'x', recordingConfiguration }),
    });
    return { status: res.status, body: await res.json() };
  };
  const putAs = async (ch, body) => {
    const res = await fetch(`${base}/api/channels/${enc(ch.arn)}/recording-config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ch.streamKey}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  for (const [form, endpoint] of [['virtual-host', VHOST], ['path', PATH]]) {
    it(`channel create refuses a listed bucket with a ${form} endpoint (403 ENDPOINT_NOT_ALLOWED)`, async () => {
      process.env.RECORDING_BUCKET_ALLOWLIST = 'pod-recordings';
      try {
        const res = await createWith({ enabled: true, destination: 's3', s3: { bucket: 'pod-recordings', region: 'us-east-1', endpoint } });
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'ENDPOINT_NOT_ALLOWED');
      } finally {
        delete process.env.RECORDING_BUCKET_ALLOWLIST;
      }
    });

    it(`PUT /recording-config with a stream key refuses a listed bucket with a ${form} endpoint and stores nothing`, async () => {
      process.env.RECORDING_BUCKET_ALLOWLIST = 'pod-recordings';
      try {
        const ch = await channelStore.create({ name: 'ep', recordingConfiguration: { enabled: false, destination: 'local' } });
        const res = await putAs(ch, { enabled: true, destination: 's3', s3: { bucket: 'pod-recordings', region: 'us-east-1', endpoint } });
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'ENDPOINT_NOT_ALLOWED');
        const after = await channelStore.get(ch.arn);
        assert.notEqual(after.recordingConfiguration.destination, 's3', 'the refused config is not stored');
      } finally {
        delete process.env.RECORDING_BUCKET_ALLOWLIST;
      }
    });
  }

  it('a channel with its own complete key pair may still set its endpoint', async () => {
    const res = await createWith({
      enabled: true, destination: 's3',
      s3: { bucket: 'own', region: 'us-east-1', endpoint: VHOST, accessKey: 'AKIA_OWN', secretKey: 'SECRET_OWN' },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  });
});
