/**
 * POST /api/channels/:arn/timed-metadata → GET .../hls/playlist.m3u8.
 *
 * The real route handlers (timedMetadata.post and hls.playlist) on a real
 * express app over HTTP, sharing one real TimedMetadataQueue, with a stand-in
 * HLS muxer whose channel directory holds a playlist in the shape ffmpeg
 * writes. Pins:
 *   - a POST answers 202 and the next playlist fetch carries the tag, once;
 *   - server credentials only (admin, service token, this channel's stream
 *     key); participant tokens and other channels' keys get 403;
 *   - the 1 KB payload limit (413) and 5 requests/s per channel (429);
 *   - a pod without the channel's HLS output answers 421 (owner elsewhere,
 *     owner in X-SFU-Owner-Node) or 409 (not broadcasting) and queues
 *     nothing.
 *
 * Run: node --test test/api/channels/timed-metadata-route.test.js
 */

'use strict';

process.env.ADMIN_TOKEN = 'tm-admin-secret';
process.env.LVS_SERVICE_TOKEN = 'tm-service-secret';
process.env.JWT_KEY_DIR = require('path').join(__dirname, '__no_such_key_dir__');
delete process.env.HLS_INBAND_METADATA_ENABLED;
delete process.env.HLS_LOW_LATENCY;

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const { post } = require('../../../src/api/channels/timedMetadata');
const { playlist } = require('../../../src/api/channels/hls');
const { TimedMetadataQueue } = require('../../../src/hls/TimedMetadata');
const { sign } = require('../../../src/auth/participantTokens');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/tm-live';
const OTHER_ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/tm-other';
const OFF_ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/tm-offline';
const STREAM_KEY = 'sk_us-east-1_tmlive';
const OTHER_KEY = 'sk_us-east-1_tmother';

function writePlaylist(dir, firstStartMs) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:10'];
  for (let i = 0; i < 6; i++) {
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(firstStartMs + i * 2000).toISOString()}`);
    lines.push('#EXTINF:2.000000,');
    lines.push(`seg_${String(10 + i).padStart(5, '0')}.ts`);
  }
  fs.writeFileSync(path.join(dir, 'playlist.m3u8'), lines.join('\n') + '\n');
}

describe('timed metadata over HTTP', () => {
  let server;
  let base;
  let tmp;
  let deps;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-route-'));
    const channels = {
      [ARN]: { arn: ARN, type: 'BASIC', streamKey: STREAM_KEY },
      [OTHER_ARN]: { arn: OTHER_ARN, type: 'BASIC', streamKey: OTHER_KEY },
      [OFF_ARN]: { arn: OFF_ARN, type: 'BASIC' },
    };
    deps = {
      nodeId: 'sfu-0',
      channelStore: {
        async get(arn) { return channels[arn] || null; },
        async resolveByKey(key) { return Object.values(channels).find((c) => c.streamKey === key) || null; },
      },
      timedMetadataQueue: new TimedMetadataQueue(),
      hlsMuxer: {
        isRunning: (arn) => arn === ARN || arn === OTHER_ARN,
        isAbrEnabled: () => false,
        async ensureChannel() { return tmp; },
        channelDir() { return tmp; },
      },
      owners: {},
      coordination: { async routeChannel(arn) { return deps.owners[arn] || null; } },
    };
    const app = express();
    app.post('/api/channels/:arn/timed-metadata', express.json({ limit: '4kb' }), post(deps));
    app.get('/api/channels/:arn/hls/playlist.m3u8', playlist(deps));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/channels`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    deps.timedMetadataQueue.clear();
    deps.owners = {};
    // The live window started 10 s ago and runs to 2 s from now.
    writePlaylist(tmp, Date.now() - 10_000);
  });

  function putMetadata(arn, body, token = process.env.ADMIN_TOKEN) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    return fetch(`${base}/${encodeURIComponent(arn)}/timed-metadata`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
  }

  async function fetchPlaylist(arn = ARN) {
    const r = await fetch(`${base}/${encodeURIComponent(arn)}/hls/playlist.m3u8`);
    assert.strictEqual(r.status, 200);
    return r.text();
  }

  function tags(text) {
    return text.split('\n').filter((l) => l.startsWith('#EXT-X-DATERANGE:'));
  }

  it('202, then the playlist carries the payload as one DATERANGE at the right time', async () => {
    const before = Date.now();
    const r = await putMetadata(ARN, { payload: '{"product":"sku-42"}', id: 'overlay-1' });
    assert.strictEqual(r.status, 202);
    const body = await r.json();
    assert.strictEqual(body.id, 'overlay-1');
    assert.strictEqual(body.channelArn, ARN);
    assert.ok(body.startMs >= before && body.startMs <= Date.now());

    for (let i = 0; i < 2; i++) { // every refresh while the segment is listed
      const text = await fetchPlaylist();
      const t = tags(text);
      assert.strictEqual(t.length, 1, text);
      assert.ok(t[0].includes('ID="overlay-1"'));
      assert.ok(t[0].includes(`START-DATE="${new Date(body.startMs).toISOString()}"`));
      const m = t[0].match(/X-COM-LIVE-VIDEO-PAYLOAD="([^"]*)"/);
      assert.strictEqual(decodeURIComponent(m[1]), '{"product":"sku-42"}');
    }
    // The other channel's playlist is untouched.
    assert.strictEqual(tags(await fetchPlaylist(OTHER_ARN)).length, 0);
  });

  it('drops the tag once the window has moved past it', async () => {
    assert.strictEqual((await putMetadata(ARN, { payload: 'old news' })).status, 202);
    assert.strictEqual(tags(await fetchPlaylist()).length, 1);
    writePlaylist(tmp, Date.now() + 1000); // every listed segment is newer now
    assert.strictEqual(tags(await fetchPlaylist()).length, 0);
  });

  it('accepts the service token and the channel stream key', async () => {
    assert.strictEqual((await putMetadata(ARN, { payload: 'svc' }, process.env.LVS_SERVICE_TOKEN)).status, 202);
    assert.strictEqual((await putMetadata(ARN, { payload: 'key' }, STREAM_KEY)).status, 202);
    assert.strictEqual(tags(await fetchPlaylist()).length, 2);
  });

  it('refuses viewers and publishers: 401 without a credential, 403 for tokens and other keys', async () => {
    assert.strictEqual((await putMetadata(ARN, { payload: 'x' }, null)).status, 401);
    assert.strictEqual((await putMetadata(ARN, { payload: 'x' }, 'garbage')).status, 401);
    const pub = sign({ arn: ARN, role: 'publisher', participantId: 'host-1' });
    const sub = sign({ arn: ARN, role: 'subscriber', participantId: 'viewer-1' });
    assert.strictEqual((await putMetadata(ARN, { payload: 'x' }, pub)).status, 403);
    assert.strictEqual((await putMetadata(ARN, { payload: 'x' }, sub)).status, 403);
    assert.strictEqual((await putMetadata(ARN, { payload: 'x' }, OTHER_KEY)).status, 403);
    assert.strictEqual(tags(await fetchPlaylist()).length, 0);
  });

  it('413 for a payload over 1 KB', async () => {
    const r = await putMetadata(ARN, { payload: 'x'.repeat(1025) });
    assert.strictEqual(r.status, 413);
    assert.strictEqual((await putMetadata(ARN, { payload: 'x'.repeat(1024) })).status, 202);
  });

  it('429 after 5 requests in a second on one channel', async () => {
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await putMetadata(ARN, { payload: `n${i}` })).status);
    assert.deepStrictEqual(statuses, [202, 202, 202, 202, 202, 429]);
  });

  it('400 for a when outside the live window, an unknown when, or no payload', async () => {
    assert.strictEqual((await putMetadata(ARN, { payload: 'x', when: Date.now() - 60_000 })).status, 400);
    assert.strictEqual((await putMetadata(ARN, { payload: 'x', when: 'tomorrow' })).status, 400);
    assert.strictEqual((await putMetadata(ARN, {})).status, 400);
  });

  it('421 with the owner node when another pod runs the channel; nothing is queued', async () => {
    deps.owners[OFF_ARN] = { nodeId: 'sfu-2' };
    const r = await putMetadata(OFF_ARN, { payload: 'x' });
    assert.strictEqual(r.status, 421);
    assert.strictEqual(r.headers.get('x-sfu-owner-node'), 'sfu-2');
    assert.strictEqual(deps.timedMetadataQueue.active(OFF_ARN).length, 0);
  });

  it('409 when the channel is not broadcasting here and no other pod owns it', async () => {
    const r = await putMetadata(OFF_ARN, { payload: 'x' });
    assert.strictEqual(r.status, 409);
    deps.owners[OFF_ARN] = { nodeId: 'sfu-0' }; // owned by this pod, but no HLS output
    assert.strictEqual((await putMetadata(OFF_ARN, { payload: 'x' })).status, 409);
    assert.strictEqual(deps.timedMetadataQueue.active(OFF_ARN).length, 0);
  });

  it('404 for an unknown channel', async () => {
    assert.strictEqual((await putMetadata('arn:aws:ivs:us-east-1:000000000000:channel/nope', { payload: 'x' })).status, 404);
  });
});
