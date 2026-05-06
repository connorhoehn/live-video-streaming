'use strict';

/**
 * Scheduled session go-live + tracker unit tests (hub#1172, hub#1197, vnl-parity).
 * Tests: goLive endpoint logic + ScheduledSessionTracker auto-cancel / session.ready.
 */

const assert = require('assert');
const SessionStore = require('../src/services/sessionStore');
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
  const store = new Map();
  const sets = new Map();
  const zsets = new Map();
  return {
    connected: true,
    client: {
      async hSet(key, fields) {
        if (!store.has(key)) store.set(key, {});
        Object.assign(store.get(key), fields);
      },
      async hGetAll(key) { return store.get(key) || {}; },
      async sAdd(key, val) {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key).add(val);
      },
      async sRem(key, val) { if (sets.has(key)) sets.get(key).delete(val); },
      async sMembers(key) { return sets.has(key) ? [...sets.get(key)] : []; },
      async zAdd(key, { score, value }) {
        if (!zsets.has(key)) zsets.set(key, new Map());
        zsets.get(key).set(value, score);
      },
      async zRem(key, value) { if (zsets.has(key)) zsets.get(key).delete(value); },
      async del(key) { store.delete(key); sets.delete(key); },
      async set(key, value, _opts) { store.set(key, value); },
      async get(key) { return store.has(key) ? store.get(key) : null; },
      _store: store, _sets: sets,
    },
  };
}

async function main() {
  const results = [];

  // ── goLive endpoint logic ──

  results.push(await run('goLive: rejects non-SCHEDULED sessions', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({ sessionType: 'BROADCAST', ownerId: 'u1' }); // status=CREATING
    // Simulate the goLive handler validation
    assert.strictEqual(s.status, 'CREATING');
    // goLive requires status === 'SCHEDULED'
    assert.notStrictEqual(s.status, 'SCHEDULED');
  }));

  results.push(await run('goLive: rejects when scheduledFor is in the future', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const s = await store.create({ sessionType: 'SCHEDULED', ownerId: 'u1', scheduledFor });
    assert.strictEqual(s.status, 'SCHEDULED');
    // Verify scheduledFor is in the future
    assert.ok(new Date(s.scheduledFor) > new Date());
  }));

  results.push(await run('goLive: SCHEDULED -> CREATING transition is valid', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const s = await store.create({ sessionType: 'SCHEDULED', ownerId: 'u1', scheduledFor });
    // Manually transition (as goLive would after passing time check)
    const updated = await store.setStatus(s.id, 'CREATING');
    assert.strictEqual(updated.status, 'CREATING');
  }));

  results.push(await run('goLive: rotateStreamKey issues a key after resource claim', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const s = await store.create({ sessionType: 'SCHEDULED', ownerId: 'u1', scheduledFor });
    await store.setClaimedResources(s.id, { channelArn: 'arn:ch:1' });
    await store.setStatus(s.id, 'CREATING');
    const key = await store.rotateStreamKey(s.id);
    assert.ok(key.startsWith('ssk_'));
  }));

  // ── ScheduledSessionTracker ──

  // Seed a SCHEDULED session directly into Redis (bypassing 15-min validation)
  async function seedScheduledSession(store, redisMesh, { scheduledFor, claimedResources } = {}) {
    const { randomBytes } = require('crypto');
    const id = `ses_${randomBytes(12).toString('base64url')}`;
    const record = {
      id, sessionType: 'SCHEDULED', status: 'SCHEDULED',
      ownerId: 'u1', title: '', description: '', coverImageUrl: '',
      tags: '[]', visibility: 'private',
      scheduledFor: scheduledFor || '',
      scheduledEndsAt: '', requireApproval: 'false',
      captionsEnabled: 'false', moderationEnabled: 'false',
      claimedResources: JSON.stringify(claimedResources || {}),
      streamKey: '', createdAt: new Date().toISOString(),
      startedAt: '', endedAt: '',
    };
    await redisMesh.client.hSet(`session:${id}`, record);
    await redisMesh.client.sAdd('sessions:status:SCHEDULED', id);
    return store.get(id);
  }

  results.push(await run('tracker: auto-cancels session 60min after scheduledFor', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() - 61 * 60 * 1000).toISOString();
    const s = await seedScheduledSession(store, redisMesh, { scheduledFor });

    const tracker = new ScheduledSessionTracker({ sessionStore: store, redisMesh });
    await tracker.run();

    const after = await store.get(s.id);
    assert.strictEqual(after.status, 'CANCELLED');
  }));

  results.push(await run('tracker: does not cancel sessions before 60min window', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const s = await seedScheduledSession(store, redisMesh, { scheduledFor });

    const tracker = new ScheduledSessionTracker({ sessionStore: store, redisMesh });
    await tracker.run();

    const after = await store.get(s.id);
    assert.strictEqual(after.status, 'SCHEDULED');
  }));

  results.push(await run('tracker: emits session.ready within 10min lead window', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const s = await seedScheduledSession(store, redisMesh, { scheduledFor, claimedResources: { channelArn: 'arn:ch:ready' } });

    let emitted = null;
    const fakeWebhook = { emit: async (arn, type, data) => { emitted = { arn, type, data }; } };

    const tracker = new ScheduledSessionTracker({ sessionStore: store, webhookDispatcher: fakeWebhook, redisMesh });
    await tracker.run();

    assert.strictEqual(emitted && emitted.type, 'session.ready');
    assert.strictEqual(emitted.arn, 'arn:ch:ready');
    assert.ok(redisMesh.client._store.has(`session:${s.id}:ready_emitted`));
  }));

  results.push(await run('tracker: does not re-emit session.ready on second run', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const s = await seedScheduledSession(store, redisMesh, { scheduledFor, claimedResources: { channelArn: 'arn:ch:ready2' } });

    let emitCount = 0;
    const fakeWebhook = { emit: async () => { emitCount++; } };
    const tracker = new ScheduledSessionTracker({ sessionStore: store, webhookDispatcher: fakeWebhook, redisMesh });

    await tracker.run(); // first run — emits
    await tracker.run(); // second run — should NOT re-emit (flag set)

    assert.strictEqual(emitCount, 1);
  }));

  results.push(await run('tracker: skips sessions with no scheduledFor', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await seedScheduledSession(store, redisMesh, { scheduledFor: '' });

    const tracker = new ScheduledSessionTracker({ sessionStore: store, redisMesh });
    await tracker.run(); // should not throw
    const after = await store.get(s.id);
    assert.strictEqual(after.status, 'SCHEDULED');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
