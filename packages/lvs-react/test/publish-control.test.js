// Publish control in lvs-react: useLVSHangout rendered (test/_hookHarness.js)
// over the real LvsClient with lvs-client's in-memory WebSocket / RTC / fetch
// mocks, plus the pure pieces behind it — reducePublishState, the token
// refresher's forced path, and the member view's attributes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  makeFetchMock,
  makeResponse,
  fakeAnswerSdp,
} from '../../lvs-client/test/_mocks.js';
import { canRenderHooks, installFakeReact, installBrowserGlobals, until } from './_hookHarness.js';
import { reducePublishState, isPublishRevokedError, EMPTY_PUBLISH_STATE } from '../src/publishPermission.js';
import { makeLazyRefreshGetAuthToken } from '../src/tokenRefresh.js';

// useLVSHangout.js imports react: it is loaded only after installFakeReact()
// (a static import would resolve the real react before the redirect exists).
async function hangoutModule() {
  if (canRenderHooks) installFakeReact();
  return import('../src/useLVSHangout.js');
}

const ARN = 'arn:aws:ivs:us-east-1:123:stage/s1';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims, secsAhead = 3600) {
  return `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + secsAhead, ...claims })}.sig`;
}

// ── reducePublishState ────────────────────────────────────────────────

test('reducePublishState: revoke, grant, reset, and no-op actions keep the object', () => {
  let s = EMPTY_PUBLISH_STATE;
  assert.deepEqual(s, { canPublish: true, publishRevoked: false, reason: null });
  s = reducePublishState(s, { type: 'revoked', reason: 'off topic' });
  assert.deepEqual(s, { canPublish: false, publishRevoked: true, reason: 'off topic' });
  assert.equal(reducePublishState(s, { type: 'revoked', reason: 'off topic' }), s);
  assert.equal(reducePublishState(s, { type: 'revoked' }), s, 'a reasonless revoke (a refused WHIP) keeps the reason');
  assert.equal(reducePublishState(s, { type: 'revoked', reason: 'spam' }).reason, 'spam');
  s = reducePublishState(s, { type: 'granted' });
  assert.deepEqual(s, { canPublish: true, publishRevoked: false, reason: null });
  assert.equal(reducePublishState(s, { type: 'granted' }), s);
  assert.deepEqual(reducePublishState(s, { type: 'reset', canPublish: false }), { canPublish: false, publishRevoked: false, reason: null });
  assert.deepEqual(reducePublishState(s, { type: 'reset', publishRevoked: true }), { canPublish: false, publishRevoked: true, reason: null });
  assert.equal(reducePublishState(s, { type: 'reset', canPublish: true }), s);
  assert.equal(reducePublishState(s, { type: 'other' }), s);
  assert.equal(isPublishRevokedError(Object.assign(new Error('x'), { code: 'LVS_PUBLISH_REVOKED' })), true);
  assert.equal(isPublishRevokedError(new Error('WHIP: server returned 403')), false);
  assert.equal(isPublishRevokedError(null), false);
});

// ── forced refresh ────────────────────────────────────────────────────

function storage(initial) {
  let cur = initial;
  let inFlight = null;
  return {
    getCurrent: () => cur,
    setCurrent: (t) => { cur = t; },
    getInFlight: () => inFlight,
    setInFlight: (p) => { inFlight = p; },
  };
}

test('a forced refresh refreshes a long-lived token, and after a permanent failure', async () => {
  const fresh = jwt({ role: 'subscriber' });
  let calls = 0;
  let fail = null;
  const store = storage(fresh);
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { calls += 1; if (fail) throw fail; return `PUB-${calls}`; },
  });
  assert.equal(await get(), fresh, 'an ordinary call does not refresh a long-lived token');
  assert.equal(calls, 0);
  assert.equal(await get({ forceRefresh: true, reason: 'publish-granted' }), 'PUB-1');
  assert.equal(calls, 1);
  assert.equal(await get(), 'PUB-1');

  // A permanent failure stops ordinary refreshes, never a forced one.
  store.setCurrent(jwt({}, 30));
  fail = Object.assign(new Error('role mismatch'), { status: 409 });
  await get();
  const before = calls;
  await get();
  assert.equal(calls, before, 'ordinary calls stop after a 409');
  fail = null;
  assert.equal(await get({ forceRefresh: true }), `PUB-${before + 1}`);
});

test('a forced refresh waits for one in flight, then refreshes again; its failure rejects', async () => {
  let release;
  let calls = 0;
  const store = storage(jwt({}, 30));
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: () => {
      calls += 1;
      if (calls === 1) return new Promise((r) => { release = () => r('OLD-ROLE'); });
      if (calls === 2) return Promise.resolve('PUBLISHER');
      return Promise.reject(Object.assign(new Error('platform-api down'), { status: 503 }));
    },
  });
  const ordinary = get();
  const forced = get({ forceRefresh: true });
  await new Promise((r) => setImmediate(r));
  release();
  assert.equal(await ordinary, 'OLD-ROLE');
  assert.equal(await forced, 'PUBLISHER', 'the token from the refresh started before the grant is not reused');
  assert.equal(calls, 2);
  await assert.rejects(get({ forceRefresh: true }), /platform-api down/);
  assert.equal(store.getCurrent(), 'PUBLISHER', 'a failed forced refresh keeps the cached token');
});

// ── member view ───────────────────────────────────────────────────────

test('buildMemberView carries a copy of the attributes and publishRevoked', async () => {
  const { buildMemberView } = await hangoutModule();
  const lvsParticipant = { id: 'm1', isLocal: false, tracks: [], attributes: { seat: 'guest', userId: 'bob' }, publishRevoked: true, channelArn: ARN };
  const view = buildMemberView({ lvsParticipant, displayName: 'Bob', memberId: 'm1', userId: 'bob', isOwner: true, streams: [] });
  assert.deepEqual(view.attributes, { seat: 'guest', userId: 'bob' });
  assert.notEqual(view.attributes, lvsParticipant.attributes);
  assert.equal(view.publishRevoked, true);
  const bare = buildMemberView({ lvsParticipant: { id: 'm2', isLocal: true, tracks: [] }, displayName: 'Me', streams: [] });
  assert.deepEqual(bare.attributes, {});
  assert.equal(bare.publishRevoked, false);
});

// ── useLVSHangout rendered ────────────────────────────────────────────

function whipFetch(state) {
  return makeFetchMock([
    {
      url: /\/whip(\?|$)/,
      method: 'POST',
      handler: () => {
        state.posts += 1;
        if (state.refuse) {
          return makeResponse({ status: 403, statusText: 'Forbidden', body: JSON.stringify({ error: 'publishing revoked', reason: 'publish_revoked' }) });
        }
        return makeResponse({ status: 201, body: fakeAnswerSdp(['audio', 'video']), headers: { Location: `/api/channels/x/whip/t${state.posts}` } });
      },
    },
    { url: /\/whip\/|\/whep\//, method: 'DELETE', status: 204, body: '' },
  ]);
}

async function mountHangout(t, { refuse = false, refreshStageToken, claims = {} } = {}) {
  const { useLVSHangout } = await hangoutModule();
  const { renderHook } = await import('./_fakeReact.js');
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const state = { posts: 0, refuse };
  const fetch = whipFetch(state);
  const media = installBrowserGlobals({ RTCPeerConnection: FakeRTCPeerConnection, WebSocket: FakeWebSocket, fetch });
  const stageToken = jwt({ arn: ARN, participantId: 'nia-j1', mid: 'mid-nia', sub: 'nia', role: 'publisher', ...claims });
  const hook = renderHook(useLVSHangout, {
    stageToken, participantId: 'nia-j1', userId: 'nia', baseUrl: 'https://lvs.example', rtcConfig: {}, refreshStageToken,
  });
  t.after(() => { hook.unmount(); media.restore(); });
  return { hook, state, fetch, media };
}

const stage = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
const whipAuth = (fetch) => fetch.calls.filter((c) => /\/whip(\?|$)/.test(c.url) && c.init.method === 'POST').map((c) => c.init.headers.Authorization);

test('a revoke keeps the call up as a viewer, releases the hook\'s media and blocks every republish path',
  { skip: !canRenderHooks && 'module.registerHooks not available' }, async (t) => {
    const { hook, state, fetch, media } = await mountHangout(t);
    await until(() => hook.result.isJoined, 2000, 'join');
    assert.equal(hook.result.canPublish, true);
    assert.equal(hook.result.isCameraEnabled, true);
    assert.equal(state.posts, 1);

    stage()._deliver({ type: 'participant.publish-revoked', participantId: 'nia-j1', userId: 'nia', reason: 'off topic' });
    await until(() => hook.result.publishRevoked, 2000, 'publishRevoked');
    const r = hook.result;
    assert.equal(r.canPublish, false);
    assert.equal(r.publishRevokedReason, 'off topic');
    assert.equal(r.isJoined, true);
    assert.equal(r.isCameraEnabled, false);
    assert.equal(r.connectionState, 'connected');
    assert.equal(r.error, null);
    assert.ok(media.tracks.every((tr) => tr.stopped), 'camera and microphone released');
    assert.equal(fetch.calls.filter((c) => c.init.method === 'DELETE').length, 0);
    const self = r.members.find((m) => m.isSelf);
    assert.equal(self.publishRevoked, true);

    await r.enableCamera();
    await r.disableCamera();
    await r.setCameraEnabled(true);
    await r.startScreenShare();
    assert.equal(await r.replaceLocalVideoTrack({ kind: 'video', stop() {} }), false);
    assert.equal(await r.startPublishing(), false);
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(state.posts, 1, 'nothing republished');
    assert.equal(media.calls.length, 1, 'no media acquired again');
  });

test('after a grant, startPublishing refreshes the token first and publishes; the grant alone does not',
  { skip: !canRenderHooks && 'module.registerHooks not available' }, async (t) => {
    let refreshes = 0;
    const promoted = jwt({ arn: ARN, participantId: 'nia-j1', mid: 'mid-nia', sub: 'nia', role: 'publisher', v: 2 });
    const { hook, state, fetch, media } = await mountHangout(t, { refreshStageToken: async () => { refreshes += 1; return promoted; } });
    await until(() => hook.result.isJoined, 2000, 'join');
    stage()._deliver({ type: 'participant.publish-revoked', participantId: 'nia-j1', userId: 'nia' });
    await until(() => hook.result.publishRevoked, 2000, 'revoked');

    stage()._deliver({ type: 'participant.publish-granted', participantId: 'nia-j1', userId: 'nia' });
    await until(() => !hook.result.publishRevoked, 2000, 'granted');
    assert.equal(hook.result.canPublish, true);
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(state.posts, 1, 'a grant does not publish');
    assert.equal(refreshes, 0);

    assert.equal(await hook.result.startPublishing(), true);
    assert.equal(refreshes, 1, 'the long-lived token was refreshed for the grant');
    assert.equal(state.posts, 2);
    assert.equal(whipAuth(fetch)[1], `Bearer ${promoted}`);
    assert.equal(media.calls.length, 2, 'media acquired again');
    await until(() => hook.result.isCameraEnabled, 2000, 'camera on');
    assert.equal(await hook.result.startPublishing(), true, 'already publishing');
    assert.equal(state.posts, 2);
  });

test('joining while revoked joins as a viewer instead of failing',
  { skip: !canRenderHooks && 'module.registerHooks not available' }, async (t) => {
    const { hook, state, media } = await mountHangout(t, { refuse: true });
    await until(() => hook.result.isJoined, 2000, 'join');
    await until(() => hook.result.publishRevoked, 2000, 'revoked');
    const r = hook.result;
    assert.equal(r.error, null);
    assert.equal(r.connectionState, 'connected');
    assert.equal(r.isCameraEnabled, false);
    assert.equal(r.canPublish, false);
    assert.equal(state.posts, 1, 'the refused WHIP is not retried');
    assert.ok(media.tracks.every((tr) => tr.stopped));
  });

test('remote members carry their token attributes and their publish revocation',
  { skip: !canRenderHooks && 'module.registerHooks not available' }, async (t) => {
    const { hook } = await mountHangout(t);
    await until(() => hook.result.isJoined, 2000, 'join');
    stage()._deliver({ type: 'producer.added', participantId: 'mid-bob', producerId: 'pb', kind: 'audio', userId: 'bob', displayName: 'Bob', attributes: { seat: 'guest' } });
    await until(() => hook.result.members.some((m) => m.participantId === 'mid-bob'), 2000, 'bob');
    let bob = hook.result.members.find((m) => m.participantId === 'mid-bob');
    assert.equal(bob.attributes.seat, 'guest');
    assert.equal(bob.publishRevoked, false);
    stage()._deliver({ type: 'participant.publish-revoked', participantId: 'bob-j1', userId: 'bob' });
    await until(() => hook.result.members.find((m) => m.participantId === 'mid-bob')?.publishRevoked, 2000, 'bob revoked');
    bob = hook.result.members.find((m) => m.participantId === 'mid-bob');
    assert.equal(bob.publishRevoked, true);
    assert.equal(hook.result.canPublish, true, 'our own permission is untouched');
  });
