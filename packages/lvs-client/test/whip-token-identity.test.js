// LVS fixes a participant token's WHIP identity: `?memberId=` /
// `?participantId=` (first non-empty wins) must name the token's `mid` or
// `participantId` claim, optionally with `:screen`; anything else is a 403
// (src/api/channels/index.js whipParticipantFromToken). The fetch mock below
// applies that rule, so every publish path is checked against what the
// server would accept — including an `opts.participantId` override that
// differs from the token, which used to be sent verbatim.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  FakeMediaStreamTrack,
  makeFetchMock,
  makeTestJwt,
  fakeAnswerSdp,
  makeResponse,
} from './_mocks.js';

/** The server's rule for a participant JWT (mirrors whipParticipantFromToken). */
function serverAcceptsWhip(claims, url) {
  const q = new URL(url).searchParams;
  const requested = q.get('memberId') || q.get('participantId');
  const claimed = [claims.participantId, claims.mid].find((id) => typeof id === 'string' && id.trim());
  if (!claimed) return false;
  if (!requested) return true;
  const base = requested.endsWith(':screen') ? requested.slice(0, -':screen'.length) : requested;
  return [claims.mid, claims.participantId].some((id) => typeof id === 'string' && id !== '' && id === base);
}

function build(claims, extra = {}) {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const fetch = makeFetchMock([
    {
      url: /\/whip(\?|$)/,
      method: 'POST',
      handler: ({ url }) => (serverAcceptsWhip(claims, url)
        ? makeResponse({ status: 201, body: fakeAnswerSdp(['audio', 'video']), headers: { Location: '/api/channels/arn:c1/whip/abc' } })
        : makeResponse({ status: 403, statusText: 'Forbidden', body: '{"error":"participant identity does not match token"}' })),
    },
    { url: /\/whip\/|\/whep\//, method: 'DELETE', status: 204, body: '' },
  ]);
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ channelArn: 'arn:c1', ...claims }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    qualityHz: 0,
    ...extra,
  });
  client.on('error', () => {});
  return { client, fetch };
}

const whipUrls = (fetch) => fetch.calls
  .filter((c) => /\/whip(\?|$)/.test(c.url) && (c.init.method || 'GET') === 'POST')
  .map((c) => new URL(c.url));

const cases = [
  ['participantId claim only', { participantId: 'alice' }],
  ['participantId + mid claims', { participantId: 'alice', mid: 'mid-1', sub: 'user-a' }],
  ['mid claim only', { mid: 'mid-1', sub: 'user-a' }],
];

for (const [label, claims] of cases) {
  test(`camera and screen WHIP are accepted by the server's identity rule (${label})`, async () => {
    const { client, fetch } = build(claims);
    await client.connect();
    await client.publishCamera({ video: new FakeMediaStreamTrack('video') });
    await client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 'screen') });
    const [camera, screen] = whipUrls(fetch);
    assert.ok(camera && screen, 'both publishes reached the server');
    assert.ok(screen.searchParams.get('participantId').endsWith(':screen'));
    await client.leave();
  });

  test(`an opts.participantId override that differs from the token does not change the WHIP identity (${label})`, async () => {
    const { client, fetch } = build(claims, { participantId: 'someone-else' });
    assert.equal(client.participantId, 'someone-else', 'the override still names the local participant');
    await client.connect();
    await client.publishCamera({ video: new FakeMediaStreamTrack('video') });
    await client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 'screen') });
    const urls = whipUrls(fetch);
    assert.equal(urls.length, 2);
    for (const u of urls) {
      assert.ok(serverAcceptsWhip(claims, u.href), `server would 403 ${u.search}`);
      assert.ok(!u.search.includes('someone-else'), `override leaked onto the wire: ${u.search}`);
    }
    await client.leave();
  });
}

test('our own producers echoed under the token identity are not treated as a remote participant', async () => {
  const { client } = build({ participantId: 'alice' }, { participantId: 'someone-else' });
  const joined = [];
  client.on('participantJoined', ({ participant }) => joined.push(participant.id));
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'alice', producerId: 'p1', kind: 'video' });
  ws._deliver({ type: 'producer.added', participantId: 'alice:screen', producerId: 'p2', kind: 'video' });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(joined, []);
  assert.equal(client.participants().length, 0);
  await client.leave();
});

test('a stream-key style token (no identity claims) still publishes under the caller-chosen id', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const fetch = makeFetchMock([
    { url: /\/whip(\?|$)/, method: 'POST', status: 201, body: fakeAnswerSdp(['video']), headers: { Location: '/api/channels/arn:c1/whip/abc' } },
    { url: /\/whip\//, method: 'DELETE', status: 204, body: '' },
  ]);
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: 'opaque-stream-key',
    channelArn: 'arn:c1',
    participantId: 'encoder-1',
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    qualityHz: 0,
  });
  await client.connect();
  await client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  const [camera] = whipUrls(fetch);
  assert.equal(camera.searchParams.get('participantId'), 'encoder-1');
  assert.equal(camera.searchParams.get('memberId'), null);
  await client.leave();
});
