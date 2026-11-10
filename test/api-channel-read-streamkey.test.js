/**
 * GET /api/channels/:arn needs a credential for the channel (2026-11-07) and never
 * returns the stream key to a participant: the key mints publisher tokens
 * (POST /:arn/participant-tokens accepts it as a bearer). The admin token still sees
 * the stream key.
 *
 * Only the channel owner (stream key or admin token) sees the configuration
 * (webhook URL, recording destination). A participant or playback token gets
 * a viewer projection. Storage credentials (s3 accessKey / secretKey) are
 * returned to nobody, on the read and on the admin list.
 */
'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');

const ARN = 'arn:local:ivs:channel/test-1';
const row = {
  arn: ARN, name: 'test', streamKey: 'sk_secret', ingestEndpoint: 'rtmp://x', playbackUrl: 'http://p',
  type: 'STANDARD', authorized: false, webhookUrl: 'https://hooks.example/lvs',
  recordingConfiguration: {
    enabled: true, destination: 's3', recordingProfile: 'broadcast',
    s3: { bucket: 'recs', region: 'us-east-1', endpoint: 'https://s3.example', accessKey: 'AKIA_SECRET', secretKey: 'sk3_SECRET' },
  },
  thumbnailConfig: { enabled: true, intervalSeconds: 10 },
};

function assertNoStorageSecrets(body) {
  const json = JSON.stringify(body);
  assert.ok(!json.includes('AKIA_SECRET'), 'accessKey must not be returned');
  assert.ok(!json.includes('sk3_SECRET'), 'secretKey must not be returned');
}

function request(server, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null }));
    }).on('error', reject);
  });
}

async function main() {
  process.env.ADMIN_TOKEN = 'admin-test-token';
  const clone = () => JSON.parse(JSON.stringify(row));
  const channelStore = {
    get: async (arn) => (arn === ARN ? clone() : null),
    list: async () => [clone()],
    // GET /api/channels reads one page (ChannelStore.listPage).
    listPage: async () => ({ items: [clone()], next: null }),
    resolveByKey: async (key) => (key === 'sk_secret' ? clone() : null),
  };
  const router = require('../src/api/channels/index.js')({ channelStore });
  const app = express();
  app.use(express.json());
  app.use('/api/channels', router);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  let failed = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`✔ ${name}`); } catch (err) { failed += 1; console.error(`✘ ${name}: ${err.message}`); }
  };
  const path = `/api/channels/${encodeURIComponent(ARN)}`;
  await check('an unauthenticated read is refused', async () => {
    const res = await request(server, path);
    assert.strictEqual(res.status, 401);
  });
  await check('a wrong bearer is refused', async () => {
    const res = await request(server, path, { authorization: 'Bearer nope' });
    assert.strictEqual(res.status, 403);
  });
  await check('a participant reads the channel without its stream key', async () => {
    const { sign } = require('../src/auth/participantTokens');
    const tok = sign({ arn: ARN, role: 'subscriber', participantId: 'v' });
    const res = await request(server, path, { authorization: `Bearer ${tok}` });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.arn, ARN);
    assert.strictEqual(res.body.playbackUrl, 'http://p');
    assert.ok(!('streamKey' in res.body), 'streamKey must not be returned');
  });
  await check('a participant gets the viewer projection: no webhook, no recording destination', async () => {
    const { sign } = require('../src/auth/participantTokens');
    const tok = sign({ arn: ARN, role: 'publisher', participantId: 'guest' });
    const res = await request(server, path, { authorization: `Bearer ${tok}` });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.name, 'test');
    assert.strictEqual(res.body.type, 'STANDARD');
    assert.ok(!('webhookUrl' in res.body), 'webhookUrl must not be returned');
    assert.deepStrictEqual(res.body.recordingConfiguration, { enabled: true, recordingProfile: 'broadcast' });
    assertNoStorageSecrets(res.body);
    assert.ok(!JSON.stringify(res.body).includes('s3.example'), 'storage endpoint must not be returned');
  });
  await check('a playback token gets the viewer projection', async () => {
    const { generatePlaybackToken } = require('../src/auth/playbackAuth');
    const res = await request(server, path, { authorization: `Bearer ${generatePlaybackToken(ARN)}` });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.playbackUrl, 'http://p');
    assert.ok(!('webhookUrl' in res.body), 'webhookUrl must not be returned');
    assert.ok(!('s3' in (res.body.recordingConfiguration || {})), 'storage config must not be returned');
    assertNoStorageSecrets(res.body);
  });
  await check('the stream key sees the configuration but not the storage credentials', async () => {
    const res = await request(server, path, { authorization: 'Bearer sk_secret' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.webhookUrl, 'https://hooks.example/lvs');
    assert.strictEqual(res.body.recordingConfiguration.s3.bucket, 'recs');
    assert.strictEqual(res.body.recordingConfiguration.s3.endpoint, 'https://s3.example');
    assertNoStorageSecrets(res.body);
  });
  await check('the admin token sees the stream key but not the storage credentials', async () => {
    const res = await request(server, path, { authorization: 'Bearer admin-test-token' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.streamKey, 'sk_secret');
    assert.strictEqual(res.body.recordingConfiguration.s3.bucket, 'recs');
    assertNoStorageSecrets(res.body);
  });
  await check('the admin channel list carries no storage credentials', async () => {
    const res = await request(server, '/api/channels', { authorization: 'Bearer admin-test-token' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.length, 1);
    assert.strictEqual(res.body[0].recordingConfiguration.s3.bucket, 'recs');
    assertNoStorageSecrets(res.body);
  });
  await check('a missing channel is 404', async () => {
    const res = await request(server, `/api/channels/${encodeURIComponent('arn:local:ivs:channel/none')}`, { authorization: 'Bearer admin-test-token' });
    assert.strictEqual(res.status, 404);
  });
  server.close();
  if (failed) { console.error(`${failed} failed`); process.exit(1); }
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
