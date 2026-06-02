/**
 * makeLazyRefreshGetAuthToken — pure factory test.
 *
 * Locks the contract that closes hub#1249's consumer side:
 *   1. No refreshStageToken hook → static getter, never refreshes.
 *   2. Token >90s from expiry → cached value, no refresh call.
 *   3. Token <90s from expiry + hook wired → refresh fires, new token cached.
 *   4. Concurrent callers share one in-flight refresh.
 *   5. Refresh failure logs + returns stale token (call survives).
 *   6. Non-JWT placeholder tokens (no exp) are NOT refreshed (treated opaque).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import { makeLazyRefreshGetAuthToken, REFRESH_THRESHOLD_SECONDS } from '../src/tokenRefresh.js';

// Build a fake JWT whose `exp` claim is `now + secsAhead`. Body-only — we
// don't sign because jwtSecondsRemaining only decodes the payload.
function jwtWithExp(secsAhead) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { exp: now + secsAhead };
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64(payload)}.sig`;
}

function makeStorage(initial) {
  let cur = initial;
  let inFlight = null;
  return {
    getCurrent: () => cur,
    setCurrent: (t) => { cur = t; },
    getInFlight: () => inFlight,
    setInFlight: (p) => { inFlight = p; },
    peek: () => cur,
  };
}

test('threshold constant is 90 seconds', () => {
  assert.equal(REFRESH_THRESHOLD_SECONDS, 90);
});

test('no refresh hook → static getter, never refreshes', async () => {
  const initial = jwtWithExp(5);  // about to expire — would refresh if hook wired
  const store = makeStorage(initial);
  const get = makeLazyRefreshGetAuthToken({ ...store, refreshStageToken: null });
  const out = await get();
  assert.equal(out, initial);
  // Storage unchanged.
  assert.equal(store.peek(), initial);
});

test('token >90s from expiry → cached, no refresh call', async () => {
  const initial = jwtWithExp(600);
  const store = makeStorage(initial);
  let calls = 0;
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { calls += 1; return 'WRONG'; },
  });
  const out = await get();
  assert.equal(out, initial);
  assert.equal(calls, 0);
});

test('token <90s from expiry + hook → refresh fires + new token cached', async () => {
  const initial = jwtWithExp(30);
  const next = jwtWithExp(3600);
  const store = makeStorage(initial);
  let calls = 0;
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { calls += 1; return next; },
  });

  const out = await get();
  assert.equal(out, next);
  assert.equal(calls, 1);
  assert.equal(store.peek(), next);

  // Second call within fresh window → no extra refresh.
  const out2 = await get();
  assert.equal(out2, next);
  assert.equal(calls, 1, 'no redundant refresh once token is fresh');
});

test('concurrent callers share one in-flight refresh', async () => {
  const initial = jwtWithExp(30);
  const next = jwtWithExp(3600);
  const store = makeStorage(initial);
  let calls = 0;
  let resolveRefresh;
  const refreshPromise = new Promise((res) => { resolveRefresh = res; });
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => {
      calls += 1;
      const r = await refreshPromise;
      return r;
    },
  });

  // Fire 5 concurrent callers BEFORE the refresh resolves.
  const promises = [get(), get(), get(), get(), get()];
  resolveRefresh(next);
  const results = await Promise.all(promises);
  for (const r of results) assert.equal(r, next);
  assert.equal(calls, 1, 'refresh hook called exactly once for 5 concurrent callers');
});

test('refresh failure logs + returns stale token (call survives)', async () => {
  const initial = jwtWithExp(30);
  const store = makeStorage(initial);
  const logs = [];
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { throw new Error('boom'); },
    log: (msg, level) => logs.push({ msg, level }),
  });

  const out = await get();
  assert.equal(out, initial, 'returns stale token on failure');
  assert.equal(logs.length, 1);
  assert.match(logs[0].msg, /refreshStageToken failed/);
  assert.equal(logs[0].level, 'warn');

  // Subsequent call retries since in-flight cleared on failure.
  let nextCalls = 0;
  const get2 = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { nextCalls += 1; return jwtWithExp(3600); },
    log: () => {},
  });
  await get2();
  assert.equal(nextCalls, 1, 'retry on next request');
});

test('non-JWT opaque tokens (no decodable exp) are not refreshed', async () => {
  const opaque = 'opaque-stream-key-123';
  const store = makeStorage(opaque);
  let calls = 0;
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { calls += 1; return 'REFRESHED'; },
  });
  const out = await get();
  assert.equal(out, opaque);
  assert.equal(calls, 0, 'opaque tokens treated as non-expiring');
});

test('empty token returns empty (no refresh attempted)', async () => {
  const store = makeStorage('');
  let calls = 0;
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { calls += 1; return 'NEW'; },
  });
  const out = await get();
  assert.equal(out, '');
  assert.equal(calls, 0);
});

test('refresh returning empty string keeps the old token (defensive)', async () => {
  const initial = jwtWithExp(30);
  const store = makeStorage(initial);
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => '',  // misbehaving hook
  });
  const out = await get();
  assert.equal(out, initial, 'empty refresh result is ignored');
  assert.equal(store.peek(), initial);
});

test('caller-supplied threshold overrides default', async () => {
  const initial = jwtWithExp(120);  // would NOT refresh at default 90s
  const next = jwtWithExp(3600);
  const store = makeStorage(initial);
  let calls = 0;
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { calls += 1; return next; },
    thresholdSeconds: 180,  // tight threshold → 120s IS within window
  });
  const out = await get();
  assert.equal(out, next);
  assert.equal(calls, 1);
});
