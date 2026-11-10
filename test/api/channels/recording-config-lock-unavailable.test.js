'use strict';
/**
 * PUT /api/channels/:arn/recording-config with `enabled: true` starts the
 * recording at once. When the coordination lock's Redis is down,
 * RecordingManager.startRecording refuses with `code: 'LOCK_UNAVAILABLE'`.
 *
 * Before: the start was fire-and-forget, so the caller got 200 (as if the
 * recording were starting) and the refusal was logged as an error. Now the
 * caller gets 503 with Retry-After and `configSaved: true`; the stored config
 * is updated either way. Other outcomes are unchanged: a start that succeeds
 * or fails with NO_PRODUCERS answers 200.
 *
 * Run: node --test test/api/channels/recording-config-lock-unavailable.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'recording-config-lock-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;

const channelsRouter = require('../../../src/api/channels/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/rc-lock';

let server;
let base;
let stored;
let startOutcome;
const starts = [];

function codeError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

before(async () => {
  const deps = {
    channelStore: {
      async get(arn) { return arn === ARN ? { arn, recordingConfiguration: stored } : null; },
      async resolveByKey() { return null; },
      async setRecordingConfiguration(arn, cfg) { stored = cfg; return { arn, recordingConfiguration: cfg }; },
    },
    recordingManager: {
      async startRecording(arn) { starts.push(arn); return startOutcome(); },
      async stopRecording() { return null; },
    },
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map(), getProducer: () => null },
  };
  const app = express();
  app.use('/api/channels', channelsRouter(deps));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/channels/${encodeURIComponent(ARN)}/recording-config`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { stored = { enabled: false }; starts.length = 0; });

function put(body) {
  return fetch(base, {
    method: 'PUT',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('PUT /:arn/recording-config when the recording start is refused', () => {
  it('LOCK_UNAVAILABLE → 503 with Retry-After; the config is saved', async () => {
    startOutcome = async () => { throw codeError('LOCK_UNAVAILABLE'); };
    const r = await put({ enabled: true });
    assert.equal(r.status, 503);
    assert.ok(Number(r.headers.get('retry-after')) > 0, 'Retry-After set');
    const body = await r.json();
    assert.equal(body.code, 'LOCK_UNAVAILABLE');
    assert.equal(body.configSaved, true);
    assert.equal(stored.enabled, true, 'config persisted');
    assert.deepEqual(starts, [ARN]);
  });

  it('NO_PRODUCERS (nothing live here) → 200, as before', async () => {
    startOutcome = async () => { throw codeError('NO_PRODUCERS'); };
    const r = await put({ enabled: true });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).recordingConfiguration.enabled, true);
  });

  it('a start that succeeds → 200', async () => {
    startOutcome = async () => ({ recordingId: 'r1' });
    assert.equal((await put({ enabled: true })).status, 200);
  });

  it('disabling never starts a recording', async () => {
    startOutcome = async () => { throw codeError('LOCK_UNAVAILABLE'); };
    assert.equal((await put({ enabled: false })).status, 200);
    assert.deepEqual(starts, []);
  });
});
