'use strict';
/**
 * Every /api/channels/:arn/* route needs a credential for that channel.
 *
 * Before (security review round 2, 2026-11-07): DELETE /api/channels/:arn,
 * stream-key rotation, clips, chat bans, the channel read, producers,
 * viewers, recording status, taps, the live thumbnail, DVR and WHIP DELETE answered with no credential at all — rotation even returned
 * the new stream key.
 *
 * Reads take any credential for the arn (participant JWT, stream key, admin,
 * or a playback token); writes need the publisher role (or stream key /
 * admin); deleting a channel needs the ops or admin token.
 *
 * Run: node --test test/api/channels/channel-routes-auth.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'channel-routes-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;

const { sign } = require('../../../src/auth/participantTokens');
const { generatePlaybackToken } = require('../../../src/auth/playbackAuth');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/routes-a';
const OTHER = 'arn:aws:ivs:us-east-1:000000000000:channel/routes-b';
const enc = encodeURIComponent;
const A = `/api/channels/${enc(ARN)}`;

let server;
let base;
let deleted = 0;
const deletedTaps = [];
const createdTaps = [];

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (arn === ARN ? { arn: ARN, name: 'a', streamKey: 'sk_secret' } : null),
      resolveByKey: async (key) => (key === 'sk_secret' ? { arn: ARN, name: 'a', streamKey: 'sk_secret' } : null),
      delete: async () => { deleted += 1; return true; },
      rotateKey: async () => ({ arn: ARN, streamKey: 'sk_new' }),
    },
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map(), getProducer: () => null },
    // Same record shape TapManager.listTaps() / createTap() return: `tapId`.
    tapManager: {
      // tap_a1 an operator made (captions, the assistant's sink), tap_c1 the
      // channel's stream key made, tap_legacy a record from before createdBy.
      listTaps: (arn) => (arn === ARN ? [
        { tapId: 'tap_a1', arn: ARN, kinds: ['audio'], createdBy: 'operator' },
        { tapId: 'tap_c1', arn: ARN, kinds: ['audio'], createdBy: 'channel' },
        { tapId: 'tap_legacy', arn: ARN, kinds: ['audio'] },
      ] : []),
      deleteTap: async (id) => { deletedTaps.push(id); return true; },
      createTap: async (args) => { createdTaps.push(args); return { tapId: `tap_n${createdTaps.length}`, ...args }; },
    },
    hlsMuxer: { sessions: new Map() },
    viewerTracker: { getViewerCount: async () => 0 },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

async function call(method, path, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method, headers, body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body || {}),
  });
  return res.status;
}

const ROUTES = [
  ['GET', `${A}`],
  ['GET', `${A}/producers`],
  ['GET', `${A}/viewers`],
  ['GET', `${A}/recording`],
  ['GET', `${A}/taps`],
  ['GET', `${A}/thumbnail.jpg`],
  ['GET', `${A}/dvr/playlist.m3u8`],
  ['GET', `${A}/dvr/segments/0`],
  ['GET', `${A}/stream`],
  ['DELETE', `${A}/whip/t-1`],
  ['DELETE', `${A}`],
  ['POST', `${A}/keys/rotate`],
  ['POST', `${A}/clips`],
  ['GET', `${A}/clips`],
  ['GET', `${A}/clips/c-1`],
  ['GET', `${A}/clips/c-1/download`],
  ['DELETE', `${A}/clips/c-1`],
  ['POST', `${A}/chat/ban`],
  ['DELETE', `${A}/chat/ban/u-1`],
  ['GET', `${A}/chat/bans`],
  ['DELETE', `${A}/taps/tap-1`],
];

describe('each channel route returns 401 without a token', () => {
  for (const [method, path] of ROUTES) {
    it(`${method} ${path.replace(enc(ARN), ':arn')}`, async () => {
      assert.equal(await call(method, path), 401);
    });
  }
  it('no unauthenticated call deleted anything', () => assert.equal(deleted, 0));
});

describe('credential levels', () => {
  const ok = (s) => s !== 401 && s !== 403;

  it('a subscriber token for this channel can read', async () => {
    const sub = sign({ arn: ARN, role: 'subscriber', participantId: 'v' });
    for (const p of [A, `${A}/viewers`, `${A}/recording`, `${A}/clips`, `${A}/chat/bans`]) {
      assert.ok(ok(await call('GET', p, { token: sub })), p);
    }
  });

  it('a token for another channel cannot read', async () => {
    const other = sign({ arn: OTHER, role: 'publisher', participantId: 'x' });
    assert.equal(await call('GET', A, { token: other }), 403);
  });

  it('a playback token works for DVR in ?token=', async () => {
    const tok = generatePlaybackToken(ARN);
    assert.ok(ok(await call('GET', `${A}/dvr/playlist.m3u8?token=${enc(tok)}`)));
  });

  it('a subscriber token cannot write (ban, clip, WHIP DELETE)', async () => {
    const sub = sign({ arn: ARN, role: 'subscriber', participantId: 'v' });
    assert.equal(await call('POST', `${A}/chat/ban`, { token: sub, body: { userId: 'u' } }), 403);
    assert.equal(await call('POST', `${A}/clips`, { token: sub, body: {} }), 403);
    assert.equal(await call('DELETE', `${A}/whip/t-1`, { token: sub }), 403);
  });

  it('a publisher token can write', async () => {
    const pub = sign({ arn: ARN, role: 'publisher', participantId: 'p' });
    assert.ok(ok(await call('POST', `${A}/clips`, { token: pub, body: {} })));
    assert.ok(ok(await call('DELETE', `${A}/whip/t-1`, { token: pub })));
  });

  it('deleting a channel needs the ops or admin token, not a publisher token', async () => {
    const pub = sign({ arn: ARN, role: 'publisher', participantId: 'p' });
    assert.equal(await call('DELETE', A, { token: pub }), 403);
    assert.equal(deleted, 0);
    assert.equal(await call('DELETE', A, { token: ADMIN }), 204);
    assert.equal(deleted, 1);
  });

  it('only the stream key or admin token may rotate the stream key (the response carries the new key)', async () => {
    const pub = sign({ arn: ARN, role: 'publisher', participantId: 'guest' });
    assert.equal(await call('POST', `${A}/keys/rotate`, { token: pub }), 403);
    const sub = sign({ arn: ARN, role: 'subscriber', participantId: 'v' });
    assert.equal(await call('POST', `${A}/keys/rotate`, { token: sub }), 403);
    assert.equal(await call('POST', `${A}/keys/rotate`, { token: ADMIN }), 200);
  });

  // ledger D-11: a tap destination can carry a secret in its path (a
  // per-call sink token), so only the operator may list taps.
  it('only the admin token may list taps; every other credential is 403', async () => {
    const pub = sign({ arn: ARN, role: 'publisher', participantId: 'guest' });
    const sub = sign({ arn: ARN, role: 'subscriber', participantId: 'v' });
    for (const token of [pub, sub, 'sk_secret', 'not-a-token']) {
      assert.equal(await call('GET', `${A}/taps`, { token }), 403);
    }
    const res = await fetch(`${base}${A}/taps`, { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).map((t) => t.tapId), ['tap_a1', 'tap_c1', 'tap_legacy']);
  });

  it('listing taps fails closed when ADMIN_TOKEN is unset', async () => {
    delete process.env.ADMIN_TOKEN;
    try {
      assert.equal(await call('GET', `${A}/taps`, { token: ADMIN }), 500);
      assert.equal(await call('GET', `${A}/taps`, { token: 'anything' }), 500);
    } finally {
      process.env.ADMIN_TOKEN = ADMIN;
    }
  });

  it('a tap is deleted by the tapId the API handed out', async () => {
    // The channel delete above also deleted the channel's taps.
    deletedTaps.length = 0;
    assert.equal(await call('DELETE', `${A}/taps/tap_a1`, { token: ADMIN }), 204);
    assert.deepEqual(deletedTaps, ['tap_a1']);
  });

  // An operator's tap (live captions, the meeting assistant's sink) must not
  // be switched off by a stream-key holder or a guest publisher.
  it("only the admin token may delete an operator's tap; stream key and publisher JWT are 403", async () => {
    deletedTaps.length = 0;
    const pub = sign({ arn: ARN, role: 'publisher', participantId: 'guest' });
    for (const id of ['tap_a1', 'tap_legacy']) {
      assert.equal(await call('DELETE', `${A}/taps/${id}`, { token: 'sk_secret' }), 403, id);
      assert.equal(await call('DELETE', `${A}/taps/${id}`, { token: pub }), 403, id);
    }
    assert.deepEqual(deletedTaps, []);
    assert.equal(await call('DELETE', `${A}/taps/tap_legacy`, { token: ADMIN }), 204);
    assert.deepEqual(deletedTaps, ['tap_legacy']);
  });

  it('the stream key may delete a tap the stream key created; a publisher JWT may not', async () => {
    deletedTaps.length = 0;
    const pub = sign({ arn: ARN, role: 'publisher', participantId: 'guest' });
    assert.equal(await call('DELETE', `${A}/taps/tap_c1`, { token: pub }), 403);
    assert.deepEqual(deletedTaps, []);
    assert.equal(await call('DELETE', `${A}/taps/tap_c1`, { token: 'sk_secret' }), 204);
    assert.equal(await call('DELETE', `${A}/taps/tap_c1`, { token: ADMIN }), 204);
    assert.deepEqual(deletedTaps, ['tap_c1', 'tap_c1']);
  });

  it("a tap id that is not this channel's is 404 and nothing is deleted", async () => {
    deletedTaps.length = 0;
    assert.equal(await call('DELETE', `${A}/taps/tap_other`, { token: ADMIN }), 404);
    assert.deepEqual(deletedTaps, []);
  });

  it('the old HLS debug route is gone (it was shadowed and unauthenticated)', async () => {
    const res = await fetch(`${base}${A}/hls/debug`, { headers: { authorization: `Bearer ${ADMIN}` } });
    const text = await res.text();
    assert.doesNotMatch(text, /transport_|"status":"active"/);
  });
});

// G-L1: the DELETE rule rests on createdBy, so pin that the POST handler takes
// it from the credential and never from the body.
describe('a tap\'s createdBy comes from the credential, not the body', () => {
  const rtp = { type: 'rtp', target: '93.184.216.34:5004' };
  async function postTap(authorization, body) {
    const res = await fetch(`${base}${A}/taps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization },
      body: JSON.stringify(body),
    });
    return res.status;
  }

  it('a stream key\'s tap is "channel" even when the body claims "operator"', async () => {
    createdTaps.length = 0;
    assert.equal(await postTap('Bearer sk_secret', { destination: rtp, createdBy: 'operator', arn: OTHER }), 201);
    assert.equal(createdTaps.length, 1);
    assert.equal(createdTaps[0].createdBy, 'channel');
    assert.equal(createdTaps[0].arn, ARN, 'the arn comes from the path');
    assert.deepEqual(Object.keys(createdTaps[0]).sort(), ['arn', 'createdBy', 'destination', 'kinds', 'transcode']);
  });

  it('the admin token\'s tap is "operator" even when the body claims "channel"', async () => {
    createdTaps.length = 0;
    assert.equal(await postTap(`Bearer ${ADMIN}`, { destination: rtp, createdBy: 'channel' }), 201);
    assert.equal(createdTaps[0].createdBy, 'operator');
  });

  // G-L5: one way to read the scheme. It was case-insensitive for listing
  // taps and case-sensitive for create and delete.
  it('the bearer scheme is matched case-insensitively on create, list and delete alike', async () => {
    createdTaps.length = 0;
    deletedTaps.length = 0;
    assert.equal(await postTap(`bearer ${ADMIN}`, { destination: rtp }), 201);
    assert.equal(createdTaps[0].createdBy, 'operator');
    const list = await fetch(`${base}${A}/taps`, { headers: { authorization: `BEARER ${ADMIN}` } });
    assert.equal(list.status, 200);
    const del = await fetch(`${base}${A}/taps/tap_a1`, { method: 'DELETE', headers: { authorization: `bearer ${ADMIN}` } });
    assert.equal(del.status, 204);
    assert.deepEqual(deletedTaps, ['tap_a1']);
  });
});

