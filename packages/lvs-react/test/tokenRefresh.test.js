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

import {
  makeLazyRefreshGetAuthToken,
  REFRESH_THRESHOLD_SECONDS,
  REFRESH_RETRY_BASE_MS,
  refreshErrorStatus,
} from '../src/tokenRefresh.js';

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

// LVS refresh-token answers 409 when the role differs from the joined one
// (and 404/410 for an unknown participant / ended session). Retrying those
// on every SDK request — the stage socket reconnects every second during an
// outage — hammers platform-api with calls that cannot succeed.
for (const status of [409, 404, 410]) {
  test(`a ${status} from the refresh hook stops refreshing for that token (no retry loop)`, async () => {
    const initial = jwtWithExp(30);
    const store = makeStorage(initial);
    const logs = [];
    let calls = 0;
    const get = makeLazyRefreshGetAuthToken({
      ...store,
      refreshStageToken: async () => {
        calls += 1;
        const err = new Error(`refresh-token ${status}`);
        err.status = status;
        throw err;
      },
      log: (msg, level) => logs.push({ msg, level }),
    });
    for (let i = 0; i < 10; i += 1) assert.equal(await get(), initial, 'stale token still served');
    assert.equal(calls, 1, 'refused once, never retried');
    assert.match(logs[0].msg, /not retrying/);
  });
}

test('the status is read from statusCode and response.status too', async () => {
  for (const shape of [{ statusCode: 409 }, { response: { status: 409 } }]) {
    const store = makeStorage(jwtWithExp(30));
    let calls = 0;
    const get = makeLazyRefreshGetAuthToken({
      ...store,
      refreshStageToken: async () => { calls += 1; throw Object.assign(new Error('no'), shape); },
    });
    await get(); await get(); await get();
    assert.equal(calls, 1, JSON.stringify(shape));
  }
});

test('a permanent refusal is forgotten when a new token arrives', async () => {
  const store = makeStorage(jwtWithExp(30));
  let calls = 0;
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    refreshStageToken: async () => { calls += 1; throw Object.assign(new Error('role'), { status: 409 }); },
  });
  await get(); await get();
  assert.equal(calls, 1);
  store.setCurrent(jwtWithExp(45)); // the app re-joined and passed a fresh stageToken
  await get();
  assert.equal(calls, 2, 'the new token gets its own refresh attempt');
});

test('a transient failure backs off instead of retrying on every request', async () => {
  const store = makeStorage(jwtWithExp(30));
  let t = 1_000_000;
  let calls = 0;
  let fail = true;
  const fresh = jwtWithExp(3600);
  const get = makeLazyRefreshGetAuthToken({
    ...store,
    now: () => t,
    refreshStageToken: async () => {
      calls += 1;
      if (fail) throw Object.assign(new Error('platform-api down'), { status: 503 });
      return fresh;
    },
  });
  await get(); await get(); await get();
  assert.equal(calls, 1, 'no retry inside the backoff window');
  t += REFRESH_RETRY_BASE_MS;
  await get();
  assert.equal(calls, 2, 'retried once the window passed');
  t += REFRESH_RETRY_BASE_MS; // second window is 2x — not yet
  await get();
  assert.equal(calls, 2);
  t += REFRESH_RETRY_BASE_MS;
  fail = false;
  assert.equal(await get(), fresh);
  assert.equal(calls, 3);
});

test('refreshErrorStatus reads the common error shapes', () => {
  assert.equal(refreshErrorStatus({ status: 409 }), 409);
  assert.equal(refreshErrorStatus({ statusCode: 410 }), 410);
  assert.equal(refreshErrorStatus({ response: { status: 404 } }), 404);
  assert.equal(refreshErrorStatus(new Error('x')), null);
  assert.equal(refreshErrorStatus(null), null);
});
