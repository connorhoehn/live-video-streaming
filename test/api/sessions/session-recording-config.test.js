'use strict';
/**
 * POST /api/sessions applies the same create-time recording-config checks as
 * POST /api/channels (SEC-10).
 *
 * Before: the route passed the caller's recordingConfiguration to the channel
 * store unchecked, so a session could store an unlisted bucket, a channel
 * endpoint for the pod's credentials, or an internal endpoint. The run-time
 * check in createBackend still refused the bucket, but nothing refused it at
 * create time.
 *
 * Run: node --test test/api/sessions/session-recording-config.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const SERVICE = 'session-rc-service-token';
process.env.LVS_SERVICE_TOKEN = SERVICE;
process.env.ADMIN_TOKEN = 'session-rc-admin-token-0123456789';
delete process.env.LVS_AUTH_BYPASS;
delete process.env.OPS_TOKEN;
delete process.env.LVS_WEBHOOK_ALLOWED_HOSTS;
delete process.env.S3_ENDPOINT;

const apiRouter = require('../../../src/handlers/api/index');

const created = [];
let seq = 0;
const channelStore = {
  async create(input) {
    seq += 1;
    const ch = { arn: `arn:aws:ivs:us-east-1:000000000000:channel/rc-${seq}`, ...input, createdAt: new Date().toISOString() };
    created.push(ch);
    return ch;
  },
  async get() { return null; },
  async resolveByKey() { return null; },
};

async function lookup(host) {
  if (host.endsWith('.internal')) return [{ address: '10.0.0.7', family: 4 }];
  return [{ address: '93.184.216.34', family: 4 }];
}

let server;
let base;
before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore,
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map() },
    metricsManager: {},
    webhookTargetLookup: lookup,
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

async function createSession(recordingConfiguration) {
  const res = await fetch(`${base}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SERVICE}` },
    body: JSON.stringify({ creatorId: 'u1', recordingConfiguration }),
  });
  return { status: res.status, body: await res.json() };
}

describe('POST /api/sessions recordingConfiguration', () => {
  it('refuses an unlisted bucket without the channel\'s keys (403 BUCKET_NOT_ALLOWED) and creates nothing', async () => {
    delete process.env.RECORDING_BUCKET_ALLOWLIST;
    const before = created.length;
    const res = await createSession({ enabled: true, destination: 's3', s3: { bucket: 'someone-elses', region: 'us-east-1' } });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'BUCKET_NOT_ALLOWED');
    assert.equal(created.length, before);
  });

  it('refuses a listed bucket with a channel endpoint (403 ENDPOINT_NOT_ALLOWED)', async () => {
    process.env.RECORDING_BUCKET_ALLOWLIST = 'pod-recordings';
    try {
      const res = await createSession({
        enabled: true, destination: 's3',
        s3: { bucket: 'pod-recordings', region: 'us-east-1', endpoint: 'https://victim-bucket.s3.us-east-1.amazonaws.com' },
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'ENDPOINT_NOT_ALLOWED');
    } finally {
      delete process.env.RECORDING_BUCKET_ALLOWLIST;
    }
  });

  it('refuses an internal endpoint and an unknown destination (400)', async () => {
    const internal = await createSession({
      enabled: true, destination: 's3',
      s3: { bucket: 'own', region: 'us-east-1', endpoint: 'http://store.internal', accessKey: 'A', secretKey: 'S' },
    });
    assert.equal(internal.status, 400);
    assert.equal((await createSession({ destination: 'gcs' })).status, 400);
    assert.equal((await createSession('s3')).status, 400);
  });

  it('accepts an allowlisted bucket, and the default config', async () => {
    process.env.RECORDING_BUCKET_ALLOWLIST = 'pod-recordings';
    try {
      const res = await createSession({ enabled: true, destination: 's3', s3: { bucket: 'pod-recordings', region: 'us-east-1' } });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    } finally {
      delete process.env.RECORDING_BUCKET_ALLOWLIST;
    }
    assert.equal((await createSession(undefined)).status, 201);
  });
});
