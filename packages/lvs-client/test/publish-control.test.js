// Publish control on the LvsClient: the stage frames
// `participant.publish-revoked` / `participant.publish-granted`, a WHIP
// refused with 403 `publish_revoked`, the token refresh a grant asks for,
// token attributes on remote participants, and the SDK version LVS records.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import { VERSION } from '../src/version.js';
import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  FakeMediaStreamTrack,
  makeFetchMock,
  makeTestJwt,
  makeResponse,
  fakeAnswerSdp,
} from './_mocks.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const ARN = 'arn:c1';

/**
 * A client whose WHIP answers 201, or `whipRefusal` (a response) while set.
 * Claims default to a /api/sessions-shaped publisher token.
 */
function build({ claims = {}, ...extra } = {}) {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const state = { whipRefusal: null, whipSerial: 0 };
  const fetch = makeFetchMock([
    {
      url: /\/whip(\?|$)/,
      method: 'POST',
      handler: () => {
        if (state.whipRefusal) return state.whipRefusal;
        state.whipSerial += 1;
        return makeResponse({ status: 201, body: fakeAnswerSdp(['audio', 'video']), headers: { Location: `/api/channels/arn:c1/whip/t${state.whipSerial}` } });
      },
    },
    { url: /\/whip\/|\/whep\//, method: 'DELETE', status: 204, body: '' },
    { url: /\/whep\?/, method: 'POST', status: 201, body: fakeAnswerSdp(['audio', 'video']), headers: { Location: '/api/channels/arn:c1/whep/sub' } },
  ]);
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ channelArn: ARN, participantId: 'nia-j1', mid: 'mid-nia', sub: 'nia', role: 'publisher', ...claims }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    qualityHz: 0,
    ...extra,
  });
  const events = [];
  for (const ev of ['publishRevoked', 'publishGranted', 'trackUnpublished', 'participantUpdated', 'error']) {
    client.on(ev, (e) => events.push([ev, e]));
  }
  return { client, fetch, state, events };
}

const ws = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
const whipPosts = (fetch) => fetch.calls.filter((c) => /\/whip(\?|$)/.test(c.url) && c.init.method === 'POST');
const deletes = (fetch) => fetch.calls.filter((c) => c.init.method === 'DELETE');
const named = (events, name) => events.filter(([ev]) => ev === name).map(([, e]) => e);
const revokedResponse = () => makeResponse({
  status: 403, statusText: 'Forbidden',
  body: JSON.stringify({ error: 'publishing revoked', participantId: 'nia-j1', reason: 'publish_revoked' }),
});

async function publishBoth(client) {
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio'), video: new FakeMediaStreamTrack('video') });
  await client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 'screen') });
}

test('a revoke for the local participant releases camera and screen without DELETE, keeps viewing and does not republish', async () => {
  const { client, fetch, events } = build();
  await client.connect();
  await publishBoth(client);
  const pcs = [client._cameraPublisher.pc, client._screenPublisher.pc];
  assert.equal(client.canPublish, true);

  ws()._deliver({ type: 'participant.publish-revoked', participantId: 'nia-j1', userId: 'nia', reason: 'off topic' });
  await tick(5);

  const [revoked] = named(events, 'publishRevoked');
  assert.ok(revoked, 'publishRevoked fired');
  assert.equal(revoked.isLocal, true);
  assert.equal(revoked.participant, client.localParticipant);
  assert.equal(revoked.reason, 'off topic');
  assert.equal(revoked.source, 'stage');
  assert.equal(client._cameraPublisher, null);
  assert.equal(client._screenPublisher, null);
  assert.ok(pcs.every((pc) => pc._closed), 'both peer connections closed');
  assert.deepEqual(client.localParticipant.tracks, []);
  assert.equal(named(events, 'trackUnpublished').length, 3, 'audio, video and screen tracks unpublished');
  assert.equal(deletes(fetch).length, 0, 'LVS already closed the transports: no DELETE');
  assert.equal(client.publishRevoked, true);
  assert.equal(client.localParticipant.publishRevoked, true);
  assert.equal(client.canPublish, false);
  assert.equal(client.connectionState, 'connected', 'still in the stage');
  assert.equal(named(events, 'error').length, 0);

  await tick(30);
  assert.equal(whipPosts(fetch).length, 2, 'no republish');

  // A replay of the same frame is not announced again.
  ws()._deliver({ type: 'participant.publish-revoked', participantId: 'nia-j1', userId: 'nia', reason: 'off topic' });
  await tick(5);
  assert.equal(named(events, 'publishRevoked').length, 1);
  await client.leave();
});

test('a revoke naming our user id (another tab of the same user) is about us too', async () => {
  const { client, events } = build();
  await client.connect();
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio') });
  ws()._deliver({ type: 'participant.publish-revoked', participantId: 'nia-j2', userId: 'nia' });
  await tick(5);
  assert.equal(named(events, 'publishRevoked')[0].isLocal, true);
  assert.equal(client._cameraPublisher, null);
  await client.leave();
});

test('a revoke while the publisher transport is already down does not turn into LVS_UNREACHABLE', async () => {
  const { client, events } = build({ outageGraceMs: 40 });
  await client.connect();
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio'), video: new FakeMediaStreamTrack('video') });
  const pc = client._cameraPublisher.pc;
  pc.connectionState = 'failed';
  for (const h of pc._listeners.get('connectionstatechange') ?? []) h();
  assert.equal(client.connectionState, 'reconnecting');
  ws()._deliver({ type: 'participant.publish-revoked', participantId: 'nia-j1', userId: 'nia' });
  await tick(80);
  assert.equal(client.connectionState, 'connected');
  assert.equal(named(events, 'error').length, 0);
  await client.leave();
});

test('a WHIP refused with publish_revoked rejects with LVS_PUBLISH_REVOKED once, with no retry and no error event', async () => {
  const { client, fetch, state, events } = build();
  await client.connect();
  state.whipRefusal = revokedResponse();
  await assert.rejects(
    client.publishCamera({ audio: new FakeMediaStreamTrack('audio'), video: new FakeMediaStreamTrack('video') }),
    (err) => err.code === 'LVS_PUBLISH_REVOKED' && err.final === true && err.status === 403 && err.reason === 'publish_revoked',
  );
  await tick(30);
  assert.equal(whipPosts(fetch).length, 1, 'not retried');
  assert.equal(named(events, 'error').length, 0);
  const [revoked] = named(events, 'publishRevoked');
  assert.equal(revoked.isLocal, true);
  assert.equal(revoked.source, 'whip');
  assert.equal(client.canPublish, false);
  assert.ok(FakeRTCPeerConnection.instances[0]._closed, 'the refused publisher released its pc');

  // The frame that follows is not a second announcement.
  ws()._deliver({ type: 'participant.publish-revoked', participantId: 'nia-j1', userId: 'nia' });
  await tick(5);
  assert.equal(named(events, 'publishRevoked').length, 1);
  await client.leave();
});

test('any other WHIP refusal is still an error, now with status and reason', async () => {
  const { client, state, events } = build();
  await client.connect();
  state.whipRefusal = makeResponse({ status: 403, statusText: 'Forbidden', body: JSON.stringify({ error: 'participant denylisted', reason: 'denylist' }) });
  await assert.rejects(client.publishCamera({ audio: new FakeMediaStreamTrack('audio') }),
    (err) => err.code === undefined && err.status === 403 && err.reason === 'denylist');
  assert.equal(named(events, 'error').length, 1);
  assert.equal(named(events, 'publishRevoked').length, 0);
  assert.equal(client.canPublish, true);
  await client.leave();
});

test('a grant lets the next WHIP ask the token provider for a fresh token, once', async () => {
  const calls = [];
  let n = 0;
  const { client, fetch, state, events } = build({
    claims: { role: 'subscriber' },
    getAuthToken: async (ctx) => { calls.push(ctx); n += 1; return ctx && ctx.forceRefresh ? 'PUBLISHER-TOKEN' : `tok-${n}`; },
  });
  assert.equal(client.canPublish, false, 'a subscriber token cannot publish');
  await client.connect();
  state.whipRefusal = revokedResponse();
  await assert.rejects(client.publishCamera({ audio: new FakeMediaStreamTrack('audio') }), (err) => err.code === 'LVS_PUBLISH_REVOKED');
  state.whipRefusal = null;

  ws()._deliver({ type: 'participant.publish-granted', participantId: 'nia-j1', userId: 'nia' });
  await tick(5);
  const [granted] = named(events, 'publishGranted');
  assert.equal(granted.isLocal, true);
  assert.equal(client.canPublish, true);
  assert.equal(client.publishRevoked, false);
  assert.equal(whipPosts(fetch).length, 1, 'a grant does not publish by itself');

  calls.length = 0;
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio') });
  const posts = whipPosts(fetch);
  assert.equal(posts[posts.length - 1].init.headers.Authorization, 'Bearer PUBLISHER-TOKEN');
  assert.deepEqual(calls, [{ forceRefresh: true, reason: 'publish-granted' }]);

  // The next publish uses the ordinary call.
  calls.length = 0;
  await client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 's') });
  assert.deepEqual(calls, [undefined]);
  await client.leave();
});

test('a failing forced refresh keeps the request for the next WHIP', async () => {
  let fail = true;
  const seen = [];
  const { client } = build({
    getAuthToken: async (ctx) => {
      seen.push(ctx ? 'force' : 'plain');
      if (ctx && fail) throw Object.assign(new Error('platform-api down'), { status: 503 });
      return 'tok';
    },
  });
  client.on('error', () => {});
  await client.connect();
  ws()._deliver({ type: 'participant.publish-granted', participantId: 'nia-j1' });
  await tick(5);
  seen.length = 0;
  await assert.rejects(client.publishCamera({ audio: new FakeMediaStreamTrack('audio') }), /platform-api down/);
  fail = false;
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio') });
  assert.deepEqual(seen.filter((s) => s === 'force'), ['force', 'force']);
  await client.leave();
});

test('revoke and grant of a remote participant mark it and are announced once each', async () => {
  const { client, events } = build({ autoSubscribe: false });
  await client.connect();
  ws()._deliver({ type: 'producer.added', participantId: 'mid-bob', producerId: 'pb', kind: 'audio', userId: 'bob', attributes: { seat: 'guest' } });
  await tick(1);
  const bob = client.participants()[0];
  assert.equal(bob.publishRevoked, false);
  events.length = 0;

  // The frame names bob's per-join participantId; the roster keys bob by memberId.
  ws()._deliver({ type: 'participant.publish-revoked', participantId: 'bob-j1', userId: 'bob', reason: 'spam' });
  ws()._deliver({ type: 'participant.publish-revoked', participantId: 'bob-j1', userId: 'bob', reason: 'spam' });
  await tick(1);
  assert.equal(bob.publishRevoked, true);
  const revoked = named(events, 'publishRevoked');
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].isLocal, false);
  assert.equal(revoked[0].participant, bob);
  assert.equal(revoked[0].participantId, 'bob-j1');
  assert.equal(named(events, 'participantUpdated').length, 1);
  assert.equal(client.canPublish, true, 'our own permission is untouched');

  ws()._deliver({ type: 'participant.publish-granted', participantId: 'bob-j1', userId: 'bob' });
  await tick(1);
  assert.equal(bob.publishRevoked, false);
  assert.equal(named(events, 'publishGranted').length, 1);

  // Someone not in the roster: announced with participant null.
  ws()._deliver({ type: 'participant.publish-revoked', participantId: 'carol-j1' });
  await tick(1);
  assert.equal(named(events, 'publishRevoked')[1].participant, null);
  await client.leave();
});

test('token attributes reach remote participants from producer.added and the subscribed snapshot', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  class SnapshotWebSocket extends FakeWebSocket {
    send(data) {
      this.sent.push(data);
      const msg = JSON.parse(data);
      if (msg.type === 'subscribe-channel') {
        queueMicrotask(() => this._deliver({
          type: 'subscribed',
          channelArn: msg.channelArn,
          producers: [{ producerId: 'pd', participantId: 'mid-dana', kind: 'audio', userId: 'dana', displayName: 'Dana', attributes: { seat: 'host' } }],
        }));
      }
    }
  }
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ channelArn: ARN, participantId: 'nia-j1', attributes: { seat: 'guest' } }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: SnapshotWebSocket,
    fetchImpl: makeFetchMock([]),
    autoSubscribe: false,
    audioLevelHz: 0,
    qualityHz: 0,
  });
  const updates = [];
  client.on('participantUpdated', (e) => updates.push(e.participant.id));
  await client.connect();
  await tick(1);
  assert.deepEqual(client.localParticipant.attributes, { seat: 'guest' });
  const dana = client.participants().find((p) => p.id === 'mid-dana');
  assert.deepEqual(dana.attributes, { seat: 'host', displayName: 'Dana', userId: 'dana' });

  // A live producer.added: a new participant gets its attributes; non-string values are dropped.
  ws()._deliver({ type: 'producer.added', participantId: 'mid-eve', producerId: 'pe', kind: 'audio', attributes: { team: 'blue', n: 5 } });
  await tick(1);
  assert.deepEqual(client.participants().find((p) => p.id === 'mid-eve').attributes, { team: 'blue' });

  // Attributes arriving on a later producer merge in and announce the update.
  ws()._deliver({ type: 'producer.added', participantId: 'mid-dana', producerId: 'pd2', kind: 'video', attributes: { seat: 'host', mic: 'on' } });
  await tick(1);
  assert.deepEqual(dana.attributes, { seat: 'host', displayName: 'Dana', userId: 'dana', mic: 'on' });
  assert.deepEqual(updates, ['mid-dana']);
  // The same attributes again change nothing.
  ws()._deliver({ type: 'producer.added', participantId: 'mid-dana', producerId: 'pd3', kind: 'video', attributes: { mic: 'on' } });
  await tick(1);
  assert.deepEqual(updates, ['mid-dana']);
  assert.deepEqual(client._producerIndex.get('pd2').attributes, { seat: 'host', mic: 'on' });
  await client.leave();
});

test('WHIP carries X-LVS-SDK-Version and the stage socket ?sdkVersion=', async () => {
  const { client, fetch } = build();
  await client.connect();
  assert.equal(new URL(ws().url).searchParams.get('sdkVersion'), `lvs-client/${VERSION}`);
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio') });
  assert.equal(whipPosts(fetch)[0].init.headers['X-LVS-SDK-Version'], `lvs-client/${VERSION}`);
  await client.leave();
});
