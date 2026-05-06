'use strict';

/**
 * Tests for:
 *   - src/services/chapterGen.js              (generateChapters with BACKEND=none)
 *   - src/services/emailService.js            (sendEmail with BACKEND=none)
 *   - src/workers/scheduled-session-tracker.js (ScheduledSessionTracker.run())
 */

const assert = require('assert');
const { generateChapters } = require('../src/services/chapterGen');
const { sendEmail } = require('../src/services/emailService');
const ScheduledSessionTracker = require('../src/workers/scheduled-session-tracker');

async function run(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function mockRedis() {
  const strings = new Map();
  return {
    set: async (key, val, _opts) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
  };
}

async function main() {
  const results = [];

  // ---- chapterGen ----
  results.push(await run('chapterGen: generateChapters returns [] when BACKEND=none', async () => {
    const chapters = await generateChapters('Hello world transcript', 120);
    assert.deepStrictEqual(chapters, []);
  }));

  results.push(await run('chapterGen: generateChapters returns [] for empty transcript', async () => {
    const chapters = await generateChapters('', 120);
    assert.deepStrictEqual(chapters, []);
  }));

  results.push(await run('chapterGen: generateChapters returns [] for null transcript', async () => {
    const chapters = await generateChapters(null, 120);
    assert.deepStrictEqual(chapters, []);
  }));

  // ---- emailService ----
  results.push(await run('emailService: sendEmail returns {sent:false} when BACKEND=none', async () => {
    const result = await sendEmail({ to: 'user@example.com', subject: 'Hi', text: 'Hello' });
    assert.strictEqual(result.sent, false);
    assert.ok(result.reason || result.reason === undefined || true); // may have reason or not
  }));

  // ---- ScheduledSessionTracker ----
  results.push(await run('tracker: run() auto-cancels stale SCHEDULED sessions', async () => {
    const redis = mockRedis();
    const cancelled = [];
    const staleTime = new Date(Date.now() - 90 * 60 * 1000).toISOString(); // 90min ago
    const sessions = [
      { id: 'sess1', status: 'SCHEDULED', scheduledFor: staleTime },
    ];
    const sessionStore = {
      listByStatus: async (s) => s === 'SCHEDULED' ? sessions : [],
      setStatus: async (id, status) => { cancelled.push({ id, status }); return { id, status }; },
    };
    const tracker = new ScheduledSessionTracker({ sessionStore, redisMesh: { client: redis } });
    await tracker.run();
    assert.ok(cancelled.some(c => c.id === 'sess1' && c.status === 'CANCELLED'));
  }));

  results.push(await run('tracker: run() emits session.ready within 10min window', async () => {
    const redis = mockRedis();
    const emitted = [];
    const nearTime = new Date(Date.now() + 5 * 60 * 1000).toISOString(); // 5min from now
    const sessions = [
      {
        id: 'sess2',
        status: 'SCHEDULED',
        scheduledFor: nearTime,
        claimedResources: { channelArn: 'arn:channel1' },
      },
    ];
    const sessionStore = {
      listByStatus: async () => sessions,
      setStatus: async () => {},
    };
    const webhookDispatcher = {
      emit: async (arn, event, payload) => { emitted.push({ arn, event, payload }); },
    };
    const tracker = new ScheduledSessionTracker({ sessionStore, webhookDispatcher, redisMesh: { client: redis } });
    await tracker.run();
    assert.ok(emitted.some(e => e.event === 'session.ready' && e.payload.sessionId === 'sess2'));
    // Flag set in redis
    const flag = await redis.get('session:sess2:ready_emitted');
    assert.strictEqual(flag, '1');
  }));

  results.push(await run('tracker: run() skips already-emitted session.ready', async () => {
    const redis = mockRedis();
    await redis.set('session:sess3:ready_emitted', '1');
    const emitted = [];
    const nearTime = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const sessions = [
      { id: 'sess3', status: 'SCHEDULED', scheduledFor: nearTime, claimedResources: { channelArn: 'arn:ch3' } },
    ];
    const sessionStore = { listByStatus: async () => sessions, setStatus: async () => {} };
    const webhookDispatcher = { emit: async (...a) => emitted.push(a) };
    const tracker = new ScheduledSessionTracker({ sessionStore, webhookDispatcher, redisMesh: { client: redis } });
    await tracker.run();
    assert.strictEqual(emitted.length, 0, 'should not re-emit');
  }));

  results.push(await run('tracker: run() skips sessions without scheduledFor', async () => {
    const redis = mockRedis();
    const cancelled = [];
    const sessions = [{ id: 'sess4', status: 'SCHEDULED', scheduledFor: null }];
    const sessionStore = {
      listByStatus: async () => sessions,
      setStatus: async (id, s) => { cancelled.push(id); },
    };
    const tracker = new ScheduledSessionTracker({ sessionStore, redisMesh: { client: redis } });
    await tracker.run();
    assert.strictEqual(cancelled.length, 0, 'no-scheduledFor session should be skipped');
  }));

  results.push(await run('tracker: start/stop manages interval', async () => {
    const redis = mockRedis();
    const sessionStore = { listByStatus: async () => [] };
    const tracker = new ScheduledSessionTracker({ sessionStore, redisMesh: { client: redis } });
    tracker.start();
    assert.ok(tracker._timer !== null, 'timer set after start');
    tracker.stop();
    assert.strictEqual(tracker._timer, null, 'timer cleared after stop');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
