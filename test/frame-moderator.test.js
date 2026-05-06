'use strict';

/**
 * Unit tests for src/workers/frame-moderator.js
 *
 * Note: tests run with BACKEND=none (default). The analyzeFrame function
 * returns {flagged:false} in this mode, making tick/checkSession paths
 * fully deterministic without external service calls.
 *
 *   - start() with BACKEND=none sets no timer
 *   - stop() clears the timer
 *   - _tick() with no LIVE sessions does nothing
 *   - _tick() with LIVE sessions but none moderated does nothing
 *   - _tick() with a moderated session calls _checkSession for it
 *   - _checkSession() with null snapshot returns early (no Redis writes)
 *   - _checkSession() with bytes persists unflagged event to Redis
 *   - _checkSession() when redisMesh absent completes without error
 */

const assert = require('assert');
const { FrameModerator, BACKEND } = require('../src/workers/frame-moderator');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makeRedis() {
  const store = {};
  const lists = {};
  return {
    rPush: async (key, val) => { (lists[key] = lists[key] || []).push(val); },
    lTrim: async () => {},
    incr:  async (key) => { store[key] = (store[key] || 0) + 1; return store[key]; },
    expire: async () => {},
    _lists: lists,
    _store: store,
  };
}

function makeSessionStore(sessions = []) {
  return { listByStatus: async () => sessions };
}

async function main() {
  const results = [];

  results.push(await run('BACKEND constant is "none" in test environment', async () => {
    assert.strictEqual(BACKEND, 'none', 'FRAME_MOD_BACKEND env not set — expected BACKEND=none');
  }));

  results.push(await run('start() with BACKEND=none sets no timer', async () => {
    const fm = new FrameModerator({
      sessionStore: makeSessionStore([]),
      redisMesh: null,
      chatHub: null,
    });
    fm.start(); // BACKEND=none → early return
    assert.strictEqual(fm._timer, null, 'timer should remain null when BACKEND=none');
    fm.stop();
  }));

  results.push(await run('stop() clears the timer', async () => {
    const fm = new FrameModerator({ sessionStore: makeSessionStore([]), redisMesh: null, chatHub: null });
    // Manually simulate a running timer
    fm._timer = setInterval(() => {}, 1_000_000);
    assert.ok(fm._timer !== null);
    fm.stop();
    assert.strictEqual(fm._timer, null, 'timer should be null after stop()');
  }));

  results.push(await run('_tick() with no LIVE sessions does nothing', async () => {
    const redis = makeRedis();
    const fm = new FrameModerator({
      sessionStore: makeSessionStore([]),
      redisMesh: { client: redis },
      chatHub: null,
    });
    await fm._tick();
    assert.deepStrictEqual(Object.keys(redis._lists), [], 'no Redis list writes expected');
  }));

  results.push(await run('_tick() with LIVE sessions but none with moderationEnabled', async () => {
    const sessions = [
      { id: 's-1', moderationEnabled: false, ownerId: 'u-1' },
      { id: 's-2', moderationEnabled: undefined, ownerId: 'u-2' },
    ];
    const redis = makeRedis();
    const fm = new FrameModerator({
      sessionStore: makeSessionStore(sessions),
      redisMesh: { client: redis },
      chatHub: null,
    });
    await fm._tick();
    assert.deepStrictEqual(Object.keys(redis._lists), [], 'no Redis writes for unmoderated sessions');
  }));

  results.push(await run('_tick() calls _checkSession for moderated LIVE sessions', async () => {
    const sessions = [
      { id: 's-mod', moderationEnabled: true, ownerId: 'u-1' },
      { id: 's-off', moderationEnabled: false, ownerId: 'u-2' },
    ];
    const checked = [];
    const snapshotFn = async (id) => { checked.push(id); return null; }; // null → early return in _checkSession
    const fm = new FrameModerator({
      sessionStore: makeSessionStore(sessions),
      redisMesh: null,
      chatHub: null,
      snapshotFn,
    });
    await fm._tick();
    // Allow async _checkSession calls to settle
    await new Promise(r => setImmediate(r));
    assert.ok(checked.includes('s-mod'), 'should call snapshotFn for moderated session');
    assert.ok(!checked.includes('s-off'), 'should not call snapshotFn for unmoderated session');
  }));

  results.push(await run('_checkSession() with null snapshot returns early without Redis writes', async () => {
    const redis = makeRedis();
    const fm = new FrameModerator({
      sessionStore: makeSessionStore([]),
      redisMesh: { client: redis },
      chatHub: null,
      snapshotFn: async () => null,
    });
    await fm._checkSession({ id: 's-null', moderationEnabled: true, ownerId: 'u-1' });
    assert.deepStrictEqual(Object.keys(redis._lists), [], 'no Redis writes when snapshot is null');
  }));

  results.push(await run('_checkSession() with bytes persists event to Redis (flagged=false with BACKEND=none)', async () => {
    const redis = makeRedis();
    const imageBytes = Buffer.from('fake-frame-data');
    const fm = new FrameModerator({
      sessionStore: makeSessionStore([]),
      redisMesh: { client: redis },
      chatHub: null,
      snapshotFn: async () => imageBytes,
    });
    await fm._checkSession({ id: 's-evt', moderationEnabled: true, ownerId: 'u-1' });

    const listKey = 'moderation:s-evt:events';
    assert.ok(redis._lists[listKey], 'event should be written to Redis list');
    assert.strictEqual(redis._lists[listKey].length, 1);
    const event = JSON.parse(redis._lists[listKey][0]);
    assert.strictEqual(event.sessionId, 's-evt');
    assert.strictEqual(event.flagged, false, 'BACKEND=none always returns flagged=false');
    assert.ok(Array.isArray(event.labels));
    assert.ok(typeof event.ts === 'number');
  }));

  results.push(await run('_checkSession() with no redisMesh completes without error', async () => {
    const imageBytes = Buffer.from('fake');
    const fm = new FrameModerator({
      sessionStore: makeSessionStore([]),
      redisMesh: null,
      chatHub: null,
      snapshotFn: async () => imageBytes,
    });
    // Should not throw
    await fm._checkSession({ id: 's-noredis', moderationEnabled: true, ownerId: 'u-1' });
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
