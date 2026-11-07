/**
 * GET /api/channels/:arn needs a credential for the channel (2026-11-07) and never
 * returns the stream key to a participant: the key mints publisher tokens
 * (POST /:arn/participant-tokens accepts it as a bearer). The admin token still sees
 * the whole row.
 */
'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');

const ARN = 'arn:local:ivs:channel/test-1';
const row = { arn: ARN, name: 'test', streamKey: 'sk_secret', ingestEndpoint: 'rtmp://x', playbackUrl: 'http://p' };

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
  const channelStore = { get: async (arn) => (arn === ARN ? { ...row } : null), list: async () => [row], resolveByKey: async () => null };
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
  await check('the admin token sees the stream key', async () => {
    const res = await request(server, path, { authorization: 'Bearer admin-test-token' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.streamKey, 'sk_secret');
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
