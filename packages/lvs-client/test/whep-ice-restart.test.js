/**
 * Tests for WhepSubscriber ICE-restart recovery ladder (Wave 7 Stream 4.1,
 * G1 + G11).
 *
 * Recovery ladder under test:
 *   1. Disconnect → recover within deadline → no PATCH sent.
 *   2. Disconnect → deadline elapses → PATCH sent with ice-restart SDP fragment.
 *   3. Failed (skip deadline) → PATCH sent immediately.
 *   4. PATCH returns 5xx → fallback DELETE + POST.
 *   5. PATCH times out → fallback DELETE + POST.
 *   6. connectionStateChange event fires on each transition.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { WhepSubscriber } from '../src/whep.js';
import { FakeRTCPeerConnection, makeFetchMock, fakeAnswerSdp } from './_mocks.js';

/**
 * Build a started WhepSubscriber backed by a FakeRTCPeerConnection and a
 * controlled fetch mock. Returns { sub, pc, fetch }.
 *
 * @param {object} extraFetchRoutes  Additional routes layered on top of the
 *   default POST-201 route. Listed first so they override defaults.
 * @param {object} subOpts  Extra options forwarded to WhepSubscriber.
 */
async function makeStartedSub(extraFetchRoutes = [], subOpts = {}) {
  FakeRTCPeerConnection.reset();

  const defaultRoutes = [
    {
      url: /\/whep\?/,
      method: 'POST',
      status: 201,
      body: fakeAnswerSdp(['audio', 'video']),
      headers: { Location: '/api/channels/arn:c1/whep/transport-abc' },
    },
  ];

  const fetch = makeFetchMock([...extraFetchRoutes, ...defaultRoutes]);

  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    targetParticipantId: 'bob',
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
    // Short timeouts for fast tests.
    iceDisconnectDeadlineMs: 50,
    icePatchTimeoutMs: 50,
    ...subOpts,
  });

  await sub.start();
  const pc = FakeRTCPeerConnection.instances[0];

  return { sub, pc, fetch };
}

// ---------------------------------------------------------------------------
// Test 1: Disconnect → recover within deadline → no PATCH sent
// ---------------------------------------------------------------------------
test('WhepSubscriber ICE: disconnect + recovery within deadline → no PATCH', async (t) => {
  const { sub, pc, fetch } = await makeStartedSub();

  assert.equal(sub.state, 'open');

  // Simulate 'disconnected'.
  pc._emitIceConnectionStateChange('disconnected');
  // Should still be 'open' — deadline hasn't fired yet.
  assert.equal(sub.state, 'open');

  // Recover before the deadline.
  pc._emitIceConnectionStateChange('connected');

  // Wait longer than the deadline to confirm no PATCH fires.
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(sub.state, 'open');
  // Verify no PATCH was issued — only the initial POST.
  const patches = fetch.calls.filter((c) => c.init.method === 'PATCH');
  assert.equal(patches.length, 0, 'no PATCH should be sent when ICE self-recovers');
});

// ---------------------------------------------------------------------------
// Test 2: Disconnect → deadline elapses → PATCH sent with ice-restart fragment
// ---------------------------------------------------------------------------
test('WhepSubscriber ICE: disconnect deadline elapses → PATCH sent', async (t) => {
  const { sub, pc, fetch } = await makeStartedSub([
    {
      url: /\/whep\/transport-abc/,
      method: 'PATCH',
      status: 200,
      body: 'a=ice-ufrag:newufrag\r\na=ice-pwd:newpwd\r\n',
      headers: { 'Content-Type': 'application/trickle-ice-sdpfrag', ETag: '"new-etag"' },
    },
  ]);

  assert.equal(sub.state, 'open');

  // Simulate 'disconnected'.
  pc._emitIceConnectionStateChange('disconnected');

  // Wait for the deadline (50ms) + buffer.
  await new Promise((r) => setTimeout(r, 150));

  // PATCH must have been sent.
  const patches = fetch.calls.filter((c) => c.init.method === 'PATCH');
  assert.equal(patches.length, 1, 'exactly one PATCH should be sent after deadline');

  const patchCall = patches[0];
  // Content-Type must be the trickle-ice-sdpfrag type.
  assert.equal(
    patchCall.init.headers['Content-Type'],
    'application/trickle-ice-sdpfrag',
    'PATCH Content-Type must be application/trickle-ice-sdpfrag',
  );
  // If-Match: * triggers ICE-restart path on the server.
  assert.equal(patchCall.init.headers['If-Match'], '*', 'If-Match: * required');
  // Body must contain ICE credentials.
  assert.match(patchCall.init.body, /a=ice-ufrag:/, 'PATCH body must contain ice-ufrag');
  assert.match(patchCall.init.body, /a=ice-pwd:/, 'PATCH body must contain ice-pwd');

  // Subscriber should be open again.
  assert.equal(sub.state, 'open');
});

// ---------------------------------------------------------------------------
// Test 3: Failed (skip deadline) → PATCH sent immediately
// ---------------------------------------------------------------------------
test('WhepSubscriber ICE: failed state → PATCH sent without waiting for deadline', async (t) => {
  const { sub, pc, fetch } = await makeStartedSub([
    {
      url: /\/whep\/transport-abc/,
      method: 'PATCH',
      status: 200,
      body: 'a=ice-ufrag:x\r\na=ice-pwd:y\r\n',
      headers: { 'Content-Type': 'application/trickle-ice-sdpfrag' },
    },
  ]);

  assert.equal(sub.state, 'open');

  // Simulate 'failed' directly (no 'disconnected' first).
  pc._emitIceConnectionStateChange('failed');

  // A short wait — the PATCH should fire synchronously (via microtask / immediate).
  await new Promise((r) => setTimeout(r, 30));

  const patches = fetch.calls.filter((c) => c.init.method === 'PATCH');
  assert.ok(patches.length >= 1, 'PATCH must be sent on ICE failed');

  assert.equal(sub.state, 'open');
});

// ---------------------------------------------------------------------------
// Test 4: PATCH returns 5xx → fallback DELETE + POST
// ---------------------------------------------------------------------------
test('WhepSubscriber ICE: PATCH 5xx → fallback DELETE + POST', async (t) => {
  // Second POST returns 201 (new resource URL).
  let postCount = 0;
  const routes = [
    {
      url: /\/whep\/transport-abc/,
      method: 'PATCH',
      status: 500,
      body: 'ice restart failed',
    },
    {
      url: /\/whep\/transport-abc/,
      method: 'DELETE',
      status: 204,
      body: '',
    },
    {
      // Fresh POST for re-establish (second call).
      url: /\/whep\?/,
      method: 'POST',
      handler: () => {
        postCount++;
        return {
          ok: true,
          status: 201,
          statusText: 'Created',
          headers: { get: (k) => k.toLowerCase() === 'location' ? '/api/channels/arn:c1/whep/transport-xyz' : null },
          text: async () => fakeAnswerSdp(['audio', 'video']),
        };
      },
    },
  ];

  const { sub, pc, fetch } = await makeStartedSub(routes);

  // Record the postCount BEFORE the failure (first start() call).
  const initialPostCount = postCount;

  // Trigger failure.
  pc._emitIceConnectionStateChange('failed');

  // Wait for DELETE + re-POST.
  await new Promise((r) => setTimeout(r, 150));

  const deletes = fetch.calls.filter((c) => c.init.method === 'DELETE');
  assert.equal(deletes.length, 1, 'DELETE must be issued before re-POST');

  // Re-POST must have happened (postCount incremented from the fallback).
  assert.ok(postCount > initialPostCount, 'a fresh POST must be issued after DELETE');

  // After successful re-POST, state returns to 'open'.
  assert.equal(sub.state, 'open');
});

// ---------------------------------------------------------------------------
// Test 5: PATCH times out → fallback DELETE + POST
// ---------------------------------------------------------------------------
test('WhepSubscriber ICE: PATCH timeout → fallback DELETE + POST', async (t) => {
  // PATCH route hangs (never resolves within icePatchTimeoutMs=50ms).
  // NOTE: makeStartedSub() prepends extraFetchRoutes before the default POST
  // route. The initial start() POST is handled by the default POST route below
  // (Location: transport-abc). The reconnect POST (after DELETE) uses its own
  // route with Location: transport-reconnect. We keep them separate to avoid
  // the PATCH route accidentally matching the wrong resource URL.
  let patchStarted = false;
  const routes = [
    {
      url: /\/whep\/transport-abc/,
      method: 'PATCH',
      handler: async () => {
        patchStarted = true;
        // Hang longer than icePatchTimeoutMs (50ms).
        await new Promise((r) => setTimeout(r, 500));
        return { ok: true, status: 200, statusText: '', headers: { get: () => null }, text: async () => '' };
      },
    },
    {
      url: /\/whep\/transport-abc/,
      method: 'DELETE',
      status: 204,
      body: '',
    },
  ];

  // Build sub using the routes above. The default POST in makeStartedSub
  // gives Location: transport-abc, so the PATCH + DELETE routes match.
  const { sub, pc, fetch } = await makeStartedSub(routes, {
    // Override icePatchTimeoutMs via subOpts for this specific test.
    icePatchTimeoutMs: 50,
  });

  // Wire a second-POST route for the re-establish after DELETE.
  // We do this after start() so the initial POST already consumed the
  // default route (which is stateless and reusable) — no conflict.
  // The simplest approach: patch fetch's route list is not easily mutable
  // after construction, so we rely on the default POST in makeStartedSub
  // which returns a fresh 201 for every call (it's a stateless mock).
  // The reconnect POST will also hit the same default route.

  // Trigger failure.
  pc._emitIceConnectionStateChange('failed');

  // Wait: PATCH timeout (50ms) + fallback processing + buffer.
  await new Promise((r) => setTimeout(r, 300));

  assert.ok(patchStarted, 'PATCH must have been attempted');

  const deletes = fetch.calls.filter((c) => c.init.method === 'DELETE');
  assert.ok(deletes.length >= 1, 'DELETE must be issued after PATCH timeout');

  assert.equal(sub.state, 'open');
});

// ---------------------------------------------------------------------------
// Test 6: connectionStateChange event fires on each transition
// ---------------------------------------------------------------------------
test('WhepSubscriber ICE: connectionStateChange event fires on each transition', async (t) => {
  const stateHistory = [];

  const { sub, pc } = await makeStartedSub([
    {
      url: /\/whep\/transport-abc/,
      method: 'PATCH',
      status: 200,
      body: 'a=ice-ufrag:x\r\na=ice-pwd:y\r\n',
      headers: { 'Content-Type': 'application/trickle-ice-sdpfrag' },
    },
  ]);

  sub.onConnectionStateChange((state) => stateHistory.push(state));

  // 1. Trigger failure → should emit 'recovering'.
  pc._emitIceConnectionStateChange('failed');

  // Wait for PATCH to complete.
  await new Promise((r) => setTimeout(r, 100));

  // Should have emitted 'recovering' then 'open'.
  assert.ok(stateHistory.includes('recovering'), `expected 'recovering' in ${JSON.stringify(stateHistory)}`);
  assert.ok(stateHistory.includes('open'), `expected 'open' in ${JSON.stringify(stateHistory)}`);

  // Confirm ordering: 'recovering' before 'open'.
  const iRecovering = stateHistory.lastIndexOf('recovering');
  const iOpen = stateHistory.lastIndexOf('open');
  assert.ok(iRecovering < iOpen, `'recovering' must come before 'open' in ${JSON.stringify(stateHistory)}`);
});

// ---------------------------------------------------------------------------
// Test 7: recover() can be called directly (test surface for direct invocation)
// ---------------------------------------------------------------------------
test('WhepSubscriber ICE: recover() callable directly — PATCH path', async (t) => {
  const { sub, fetch } = await makeStartedSub([
    {
      url: /\/whep\/transport-abc/,
      method: 'PATCH',
      status: 200,
      body: 'a=ice-ufrag:direct\r\na=ice-pwd:directpwd\r\n',
      headers: { 'Content-Type': 'application/trickle-ice-sdpfrag' },
    },
  ]);

  assert.equal(sub.state, 'open');

  await sub.recover();

  const patches = fetch.calls.filter((c) => c.init.method === 'PATCH');
  assert.equal(patches.length, 1, 'direct recover() call must issue PATCH');
  assert.equal(sub.state, 'open');
});

// ---------------------------------------------------------------------------
// A 401 on the whole ladder leaves the leg failed with the status on record
// ---------------------------------------------------------------------------
test('WhepSubscriber ICE: PATCH + re-POST 401 → failed, failureStatus 401', async () => {
  let posts = 0;
  const routes = [
    { url: /\/whep\/transport-abc/, method: 'PATCH', status: 401, body: 'unauthorized' },
    { url: /\/whep\/transport-abc/, method: 'DELETE', status: 401, body: 'unauthorized' },
    {
      url: /\/whep\?/,
      method: 'POST',
      handler: () => {
        posts++;
        if (posts === 1) {
          return {
            ok: true, status: 201, statusText: 'Created',
            headers: { get: (k) => (k.toLowerCase() === 'location' ? '/api/channels/arn:c1/whep/transport-abc' : null) },
            text: async () => fakeAnswerSdp(['audio', 'video']),
          };
        }
        return { ok: false, status: 401, statusText: 'Unauthorized', headers: { get: () => null }, text: async () => '' };
      },
    },
  ];
  const { sub, pc } = await makeStartedSub(routes);
  const seen = [];
  sub.onConnectionStateChange((s) => seen.push(s));
  pc._emitIceConnectionStateChange('failed');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sub.state, 'failed');
  assert.equal(sub.failureStatus, 401);
  assert.deepEqual(seen, ['recovering', 'failed']);
});
