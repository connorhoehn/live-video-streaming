'use strict';
/**
 * POST /api/sessions/:id/end (hard end) tears the call down like
 * DELETE /api/channels/:arn, but keeps its recording.
 *
 * Before: the hard end only deleted the channel row. Publisher and viewer
 * transports, the running recording, taps and room state stayed up after
 * the call "ended", and the recording was never finalized by the end.
 *
 * Now both routes share one teardown (src/api/channels/teardown.js): stop
 * and finalize the recording (awaited, before the row goes), delete taps,
 * close transports, tear down the room, purge chat state, delete the row.
 * Only the channel DELETE also removes recordings; ending a session keeps
 * the recording files and the Redis recording list, because platform-api
 * fetches the recording after the call.
 *
 * Uses the real TransportManager over a fake mediasoup router, mounted
 * through the real API router.
 *
 * Run: node --test test/api/sessions/session-end-teardown.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const SERVICE = 'session-end-service-token';
const ADMIN = 'session-end-admin';
process.env.LVS_SERVICE_TOKEN = SERVICE;
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.LVS_AUTH_BYPASS;
process.env.REAPER_TICK_INTERVAL_MS = '30000';

const TransportManager = require('../../../src/managers/TransportManager');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/end-a';
const OTHER = 'arn:aws:ivs:us-east-1:000000000000:channel/end-b';
const DELETED = 'arn:aws:ivs:us-east-1:000000000000:channel/end-c';
const safe = (arn) => arn.replace(/[^a-zA-Z0-9._-]/g, '_');

let nextId = 1;
function fakeTransport() {
  const closeHandlers = [];
  let closed = false;
  return {
    id: `t-${nextId++}`,
    iceParameters: {}, iceCandidates: [], dtlsParameters: {},
    on() {},
    observer: { once(ev, fn) { if (ev === 'close') closeHandlers.push(fn); } },
    close() {
      if (closed) return;
      closed = true;
      for (const h of closeHandlers) h();
    },
    get closed() { return closed; },
    async setMaxIncomingBitrate() {},
    async setMinOutgoingBitrate() {},
    async setMaxOutgoingBitrate() {},
  };
}

const made = new Map();
const router = {
  id: 'router-1',
  canConsume: () => true,
  createWebRtcTransport: async () => { const t = fakeTransport(); made.set(t.id, t); return t; },
};

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-session-end-'));
const recRoot = path.join(scratch, 'recordings');
for (const arn of [ARN, DELETED]) {
  fs.mkdirSync(path.join(recRoot, safe(arn), 'rec-1'), { recursive: true });
  fs.writeFileSync(path.join(recRoot, safe(arn), 'rec-1', 'recording.mp4'), 'media');
}

// Order of the observable steps, to prove the recording is finalized before
// the row goes.
const steps = [];
const known = new Map([ARN, OTHER, DELETED].map((a) => [a, { arn: a, createdAt: new Date(Date.now() - 5000).toISOString() }]));
const redisDeletes = [];

// RecordingManager stand-in: stopRecording finalizes asynchronously (as the
// real one does: ffmpeg exit, upload, manifest) and persists the record.
const persistedRecordings = new Map();
const activeRecordings = new Map([[ARN, { recordingId: 'rec-1' }], [DELETED, { recordingId: 'rec-1' }]]);
const recordingManager = {
  outputDir: recRoot,
  async stopRecording(arn) {
    const s = activeRecordings.get(arn);
    if (!s) return null;
    activeRecordings.delete(arn);
    await new Promise((r) => setTimeout(r, 30));
    const record = { channelArn: arn, recordingId: s.recordingId, state: 'completed' };
    persistedRecordings.set(`${arn}/${s.recordingId}`, record);
    steps.push(`recording-finalized:${arn}`);
    return record;
  },
  async listRecordings() { return []; },
};

const taps = new Map([
  ['tap_a1', { tapId: 'tap_a1', arn: ARN }],
  ['tap_b1', { tapId: 'tap_b1', arn: OTHER }],
]);
const tapManager = {
  listTaps: (arn) => [...taps.values()].filter((t) => !arn || t.arn === arn),
  deleteTap: async (id) => taps.delete(id),
};
const purgedChat = [];
const chatHub = { async purgeChannel(arn) { purgedChat.push(arn); } };

let tm;
let server;
let base;

before(async () => {
  tm = new TransportManager(router, {});
  if (tm._reaper) tm._reaper.stop();
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => known.get(arn) || null,
      resolveByKey: async () => null,
      delete: async (arn) => { steps.push(`row-deleted:${arn}`); return known.delete(arn); },
      redis: { client: { connected: true, async del(k) { redisDeletes.push(k); return 1; } } },
    },
    roomManager: { getRoom: () => null },
    transportManager: tm,
    tapManager,
    chatHub,
    recordingManager,
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  if (tm._reaper) tm._reaper.stop();
  fs.rmSync(scratch, { recursive: true, force: true });
});

function endSession(arn, body = { hard: true }) {
  return fetch(`${base}/sessions/${encodeURIComponent(arn)}/end`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/sessions/:id/end (hard end)', () => {
  it('closes the call: transports, taps, recording stopped and finalized before the row goes', async () => {
    const pub = await tm.createProducerTransport({ roomId: ARN, participantId: 'host' });
    const sub = await tm.createConsumerTransport({ roomId: ARN, participantId: 'guest' });
    const keep = await tm.createProducerTransport({ roomId: OTHER, participantId: 'p2' });

    const r = await endSession(ARN);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.sessionId, ARN);
    assert.ok(body.endedAt);

    assert.equal(made.get(pub.id).closed, true, 'publisher transport closed');
    assert.equal(made.get(sub.id).closed, true, 'viewer transport closed');
    assert.equal(tm.hasTransportForArn(ARN), false, 'no transports remain for the arn');
    assert.equal(made.get(keep.id).closed, false, 'other channel untouched');

    assert.equal(activeRecordings.has(ARN), false, 'recording stopped');
    assert.deepEqual(persistedRecordings.get(`${ARN}/rec-1`), { channelArn: ARN, recordingId: 'rec-1', state: 'completed' });
    assert.deepEqual(steps.filter((s) => s.endsWith(ARN)), [`recording-finalized:${ARN}`, `row-deleted:${ARN}`]);

    assert.deepEqual([...taps.keys()], ['tap_b1'], "the session's taps are deleted, others kept");
    assert.ok(purgedChat.includes(ARN), 'chat state purged');
    assert.equal(known.has(ARN), false, 'channel row removed');
  });

  it('keeps the recording: files on disk and the Redis recording list', async () => {
    assert.equal(fs.readFileSync(path.join(recRoot, safe(ARN), 'rec-1', 'recording.mp4'), 'utf8'), 'media');
    assert.ok(!redisDeletes.includes(`recordings:${ARN}`));
  });

  it('a second end is idempotent', async () => {
    const r = await endSession(ARN);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).durationMs, 0);
  });

  it('DELETE /api/channels/:arn, by contrast, removes the recordings', async () => {
    const r = await fetch(`${base}/channels/${encodeURIComponent(DELETED)}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(r.status, 204);
    assert.equal(fs.existsSync(path.join(recRoot, safe(DELETED))), false);
    assert.ok(redisDeletes.includes(`recordings:${DELETED}`));
    // It stops the recording first too.
    assert.deepEqual(steps.filter((s) => s.endsWith(DELETED)), [`recording-finalized:${DELETED}`, `row-deleted:${DELETED}`]);
  });
});
