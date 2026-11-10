'use strict';
/**
 * Recordings, transcripts and the recording event stream need a credential
 * scoped to the channel.
 *
 * Before: GET /api/channels/:arn/recordings, the segment route (MP4s and
 * transcript.json), the recording thumbnail and the cross-channel
 * /api/channels/recordings/events SSE stream took no auth, answered with
 * `Access-Control-Allow-Origin: *` and `Cache-Control: public`.
 *
 * Accepted now, per arn: ADMIN_TOKEN (platform-api's server-side reads), the
 * channel's stream key, a participant JWT for the arn, or a playback token
 * for the arn. Only a playback token may ride in `?token=` (a <video src>
 * cannot send headers); everything else must be a Bearer header. The SSE
 * stream spans every channel, so it is admin-only.
 *
 * The media routes also must not let `:recordingId` (Express decodes %2F in
 * params) or the arn walk out of the channel's own recording directory: a
 * credential for channel A used to read channel B's transcript via
 * `..%2F<B's dir>%2F<id>`.
 *
 * Run: node --test test/api/channels/recordings-auth.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const ADMIN = 'recordings-auth-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;

const { sign } = require('../../../src/auth/participantTokens');
const { generatePlaybackToken } = require('../../../src/auth/playbackAuth');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/rec-a';
const OTHER = 'arn:aws:ivs:us-east-1:000000000000:channel/rec-b';
// Same shape RecordingManager mints: ISO start time with ':' and '.' → '-', then 8 hex.
const REC = '2026-11-09T10-00-00-000Z-0a1b2c3d';
const OTHER_REC = '2026-11-09T11-00-00-000Z-deadbeef';
const safe = (arn) => arn.replace(/[^a-zA-Z0-9._-]/g, '_');
const STREAM_KEY = 'sk_us-east-1_recA';
const enc = encodeURIComponent;

// The recording root sits one level below a scratch dir we own, so an
// escape to its parent lands on a decoy file instead of the real tmpdir.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-rec-auth-'));
const dir = path.join(scratch, 'recordings');
const recDir = path.join(dir, safe(ARN), REC);
fs.mkdirSync(recDir, { recursive: true });
fs.writeFileSync(path.join(recDir, 'composed.mp4'), Buffer.alloc(64, 1));
fs.writeFileSync(path.join(recDir, 'transcript.json'), '{"segments":[]}');
fs.writeFileSync(path.join(recDir, 'thumbnail.jpg'), Buffer.alloc(16, 2));
const otherRecDir = path.join(dir, safe(OTHER), OTHER_REC);
fs.mkdirSync(otherRecDir, { recursive: true });
fs.writeFileSync(path.join(otherRecDir, 'transcript.json'), '{"secret":"channel-b"}');
fs.writeFileSync(path.join(otherRecDir, 'thumbnail.jpg'), Buffer.alloc(16, 3));
const decoyDir = path.join(scratch, REC);
fs.mkdirSync(decoyDir, { recursive: true });
fs.writeFileSync(path.join(decoyDir, 'transcript.json'), '{"secret":"outside-root"}');

let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (arn === ARN ? { arn: ARN } : null),
      resolveByKey: async (k) => (k === STREAM_KEY ? { arn: ARN } : null),
    },
    recordingManager: { outputDir: dir, listRecordings: async () => [{ recordingId: REC }] },
    streamEventsHub: { subscribeAll: () => () => {} },
    roomManager: { getRoom: () => null },
    transportManager: {},
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function get(p, token) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const ac = new AbortController();
  const res = await fetch(base + p, { headers, signal: ac.signal });
  const out = { status: res.status, headers: res.headers };
  ac.abort(); // the SSE route never ends on its own
  return out;
}

const routes = {
  list: `/api/channels/${enc(ARN)}/recordings`,
  mp4: `/api/channels/${enc(ARN)}/recordings/${REC}/segments/composed.mp4`,
  transcript: `/api/channels/${enc(ARN)}/recordings/${REC}/segments/transcript.json`,
  thumb: `/api/channels/${enc(ARN)}/recordings/${REC}/thumbnail.jpg`,
  events: '/api/channels/recordings/events',
};

describe('each recording route returns 401 without a token', () => {
  for (const [name, p] of Object.entries(routes)) {
    it(`${name}: ${p}`, async () => {
      assert.equal((await get(p)).status, 401);
    });
  }
});

describe('scoped credentials', () => {
  it('the admin token reads everything, including the event stream', async () => {
    for (const p of Object.values(routes)) {
      assert.equal((await get(p, ADMIN)).status, 200, p);
    }
  });

  it('the stream key for this channel reads its recordings', async () => {
    assert.equal((await get(routes.mp4, STREAM_KEY)).status, 200);
    assert.equal((await get(routes.list, STREAM_KEY)).status, 200);
  });

  it('a participant token for this channel reads the transcript', async () => {
    const tok = sign({ arn: ARN, role: 'subscriber', participantId: 'p' });
    assert.equal((await get(routes.transcript, tok)).status, 200);
  });

  it('a participant token for another channel is refused', async () => {
    const tok = sign({ arn: OTHER, role: 'subscriber', participantId: 'p' });
    assert.equal((await get(routes.transcript, tok)).status, 403);
    assert.equal((await get(routes.mp4, tok)).status, 403);
  });

  it('a playback token for this channel works in ?token= (for <video src>)', async () => {
    const tok = generatePlaybackToken(ARN);
    assert.equal((await get(`${routes.mp4}?token=${enc(tok)}`)).status, 200);
    assert.equal((await get(`${routes.thumb}?token=${enc(tok)}`)).status, 200);
  });

  it('a playback token for another channel is refused', async () => {
    const tok = generatePlaybackToken(OTHER);
    assert.equal((await get(`${routes.mp4}?token=${enc(tok)}`)).status, 403);
  });

  it('the admin token is not accepted in the query string', async () => {
    assert.equal((await get(`${routes.mp4}?token=${ADMIN}`)).status, 403);
  });

  it('a non-admin credential cannot open the cross-channel event stream', async () => {
    const tok = sign({ arn: ARN, role: 'subscriber', participantId: 'p' });
    assert.equal((await get(routes.events, tok)).status, 401);
    assert.equal((await get(routes.events, STREAM_KEY)).status, 401);
  });
});

describe('response headers', () => {
  it('no wildcard CORS and no public caching on recording media', async () => {
    for (const p of [routes.mp4, routes.transcript, routes.thumb]) {
      const out = await get(p, ADMIN);
      assert.equal(out.status, 200, p);
      assert.equal(out.headers.get('access-control-allow-origin'), null, p);
      assert.doesNotMatch(out.headers.get('cache-control') || '', /public/, p);
    }
  });
});

// Raw request so neither fetch nor the URL parser normalises dot segments.
function rawGet(rawPath, token) {
  const http = require('http');
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: rawPath, method: 'GET',
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('recording media paths stay inside the channel directory', () => {
  const sub = () => sign({ arn: ARN, role: 'subscriber', participantId: 'p' });
  const escapeId = `..%2F${enc(safe(OTHER))}%2F${OTHER_REC}`;

  it("a credential for channel A cannot read channel B's transcript through recordingId", async () => {
    for (const token of [STREAM_KEY, sub(), ADMIN]) {
      const out = await rawGet(`/api/channels/${enc(ARN)}/recordings/${escapeId}/segments/transcript.json`, token);
      assert.equal(out.status, 400, token);
      assert.doesNotMatch(out.body, /channel-b/);
    }
  });

  it("a credential for channel A cannot read channel B's recording thumbnail through recordingId", async () => {
    const out = await rawGet(`/api/channels/${enc(ARN)}/recordings/${escapeId}/thumbnail.jpg`, STREAM_KEY);
    assert.equal(out.status, 400);
  });

  it('a playback token in ?token= cannot escape either', async () => {
    const tok = generatePlaybackToken(ARN);
    const out = await rawGet(
      `/api/channels/${enc(ARN)}/recordings/${escapeId}/segments/transcript.json?token=${enc(tok)}`);
    assert.equal(out.status, 400);
  });

  it('recording ids that are not in the RecordingManager format are refused', async () => {
    for (const id of ['rec-1', '..', '.', `${REC}%2F..`, `${REC}%00`]) {
      const out = await rawGet(`/api/channels/${enc(ARN)}/recordings/${id}/segments/transcript.json`, ADMIN);
      assert.equal(out.status, 400, id);
    }
  });

  it('an arn that maps to the recording root or its parent is refused', async () => {
    for (const arn of ['%2E%2E', '%2E']) {
      const out = await rawGet(`/api/channels/${arn}/recordings/${REC}/segments/transcript.json`, ADMIN);
      assert.equal(out.status, 400, arn);
      assert.doesNotMatch(out.body, /outside-root/);
    }
  });

  it('a well-formed id for this channel still streams', async () => {
    const out = await rawGet(`/api/channels/${enc(ARN)}/recordings/${REC}/segments/transcript.json`, STREAM_KEY);
    assert.equal(out.status, 200);
  });
});
