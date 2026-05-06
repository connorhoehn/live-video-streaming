'use strict';

/**
 * Unit tests for src/workers/scheduled-session-tracker.js
 *   - run() auto-cancels sessions 60+ min past scheduledFor, releases pool resources
 *   - run() emits session.ready within 10-min lead window (first time only)
 *   - run() skips session.ready when Redis dedup flag already set
 *   - run() skips sessions with missing/invalid scheduledFor
 *   - run() handles sessionStore errors gracefully
 *   - stop() clears the interval timer
 */

const assert = require('assert');
const ScheduledSessionTracker = require('../src/workers/scheduled-session-tracker');

const CANCEL_AFTER_MS = 60 * 60 * 1000; // 60 min
const READY_LEAD_MS   = 10 * 60 * 1000; // 10 min

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makeRedis(store = {}) {
  return {
    get: async (key) => store[key] || null,
    set: async (key, val) => { store[key] = val; },
    _store: store,
  };
}

function makeSessionStore(sessions = []) {
  const statuses = {};
  return {
    listByStatus: async () => sessions,
    setStatus: async (id, status) => { statuses[id] = status; },
    _statuses: statuses,
  };
}

function makeWebhookDispatcher() {
  const emitted = [];
  return {
    emit: async (arn, event, payload) => { emitted.push({ arn, event, payload }); },
    _emitted: emitted,
  };
}

function makePoolService() {
  const released = [];
  return {
    release: async (type, id) => { released.push({ type, id }); },
    _released: released,
  };
}

async function main() {
  const results = [];

  results.push(await run('run() auto-cancels session 60+ min past scheduledFor', async () => {
    const pastTime = new Date(Date.now() - CANCEL_AFTER_MS - 1000).toISOString();
    const sessions = [{ id: 'sess-1', scheduledFor: pastTime, claimedResources: null }];
    const sessionStore = makeSessionStore(sessions);

    const tracker = new ScheduledSessionTracker({ sessionStore, webhookDispatcher: null, poolService: null, redisMesh: null });
    await tracker.run();

    assert.strictEqual(sessionStore._statuses['sess-1'], 'CANCELLED', 'should cancel stale session');
  }));

  results.push(await run('run() releases pool resources on auto-cancel', async () => {
    const pastTime = new Date(Date.now() - CANCEL_AFTER_MS - 5000).toISOString();
    const sessions = [{
      id: 'sess-2',
      scheduledFor: pastTime,
      claimedResources: { channelArn: 'ch-arn', stageId: 'st-id', chatRoomArn: 'rm-arn' },
    }];
    const sessionStore = makeSessionStore(sessions);
    const poolService = makePoolService();

    const tracker = new ScheduledSessionTracker({ sessionStore, webhookDispatcher: null, poolService, redisMesh: null });
    await tracker.run();

    const types = poolService._released.map(r => r.type);
    assert.ok(types.includes('CHANNEL'), 'should release CHANNEL');
    assert.ok(types.includes('STAGE'),   'should release STAGE');
    assert.ok(types.includes('ROOM'),    'should release ROOM');
  }));

  results.push(await run('run() emits session.ready within 10-min lead window', async () => {
    const soonTime = new Date(Date.now() + READY_LEAD_MS - 30_000).toISOString(); // 30s into window
    const sessions = [{
      id: 'sess-3',
      scheduledFor: soonTime,
      claimedResources: { channelArn: 'ch-ready' },
    }];
    const webhookDispatcher = makeWebhookDispatcher();
    const redis = makeRedis({});

    const tracker = new ScheduledSessionTracker({
      sessionStore: makeSessionStore(sessions),
      webhookDispatcher,
      poolService: null,
      redisMesh: { client: redis },
    });
    await tracker.run();

    assert.strictEqual(webhookDispatcher._emitted.length, 1, 'should emit one event');
    assert.strictEqual(webhookDispatcher._emitted[0].event, 'session.ready');
    assert.strictEqual(webhookDispatcher._emitted[0].payload.sessionId, 'sess-3');
  }));

  results.push(await run('run() skips session.ready when Redis dedup flag already set', async () => {
    const soonTime = new Date(Date.now() + READY_LEAD_MS - 30_000).toISOString();
    const sessions = [{
      id: 'sess-4',
      scheduledFor: soonTime,
      claimedResources: { channelArn: 'ch-dedup' },
    }];
    const webhookDispatcher = makeWebhookDispatcher();
    // Pre-set the dedup flag
    const redis = makeRedis({ 'session:sess-4:ready_emitted': '1' });

    const tracker = new ScheduledSessionTracker({
      sessionStore: makeSessionStore(sessions),
      webhookDispatcher,
      poolService: null,
      redisMesh: { client: redis },
    });
    await tracker.run();

    assert.strictEqual(webhookDispatcher._emitted.length, 0, 'should not re-emit when dedup flag is set');
  }));

  results.push(await run('run() skips sessions with missing scheduledFor', async () => {
    const sessions = [{ id: 'sess-5', scheduledFor: null }];
    const sessionStore = makeSessionStore(sessions);

    const tracker = new ScheduledSessionTracker({ sessionStore, webhookDispatcher: null, poolService: null, redisMesh: null });
    await tracker.run();

    assert.deepStrictEqual(sessionStore._statuses, {}, 'should not mutate any session');
  }));

  results.push(await run('run() skips sessions with invalid scheduledFor (NaN)', async () => {
    const sessions = [{ id: 'sess-6', scheduledFor: 'not-a-date' }];
    const sessionStore = makeSessionStore(sessions);

    const tracker = new ScheduledSessionTracker({ sessionStore, webhookDispatcher: null, poolService: null, redisMesh: null });
    await tracker.run();

    assert.deepStrictEqual(sessionStore._statuses, {}, 'should skip session with invalid date');
  }));

  results.push(await run('run() handles sessionStore.listByStatus throwing', async () => {
    const errStore = { listByStatus: async () => { throw new Error('DB down'); } };

    const tracker = new ScheduledSessionTracker({ sessionStore: errStore, webhookDispatcher: null, poolService: null, redisMesh: null });
    // Should not throw
    await tracker.run();
  }));

  results.push(await run('stop() clears the timer (no leaked interval)', async () => {
    const tracker = new ScheduledSessionTracker({
      sessionStore: makeSessionStore([]),
      webhookDispatcher: null,
      poolService: null,
      redisMesh: null,
    });
    tracker._timer = setInterval(() => {}, 1_000_000); // simulate running timer
    assert.ok(tracker._timer !== null);
    tracker.stop();
    assert.strictEqual(tracker._timer, null, 'timer should be null after stop()');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
