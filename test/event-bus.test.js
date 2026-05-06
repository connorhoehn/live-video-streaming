'use strict';

/**
 * Unit tests for src/events/eventBus.js (hub#1230)
 *   - subscribe / unsubscribe
 *   - _dispatch: exact match, wildcard (topic.*), multiple handlers
 *   - publish: no-op when disconnected; local dispatch when connected
 *   - getInstance: returns the same singleton
 */

const assert = require('assert');
const { EventBus, getInstance } = require('../src/events/eventBus');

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

function mockRedisMesh({ connected = true } = {}) {
  const published = [];
  return {
    connected,
    client: {
      publish: async (ch, msg) => { published.push({ ch, msg }); return 1; },
      set: async () => null, // NX: null = key exists (dedup blocks)
      _published: published,
    },
  };
}

// Flush the Promise microtask queue so _dispatch's Promise.resolve().then() calls land.
function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

async function main() {
  const results = [];

  results.push(await run('subscribe: handler called on exact topic match', async () => {
    const bus = new EventBus({ redisMesh: null });
    const received = [];
    bus.subscribe('session.created', (e) => received.push(e));
    bus._dispatch({ topic: 'session.created', payload: { id: '1' } });
    await flushMicrotasks();
    assert.strictEqual(received.length, 1);
    assert.deepStrictEqual(received[0].payload, { id: '1' });
  }));

  results.push(await run('subscribe: handler NOT called for different topic', async () => {
    const bus = new EventBus({ redisMesh: null });
    const received = [];
    bus.subscribe('session.created', (e) => received.push(e));
    bus._dispatch({ topic: 'recording.completed', payload: {} });
    await flushMicrotasks();
    assert.strictEqual(received.length, 0);
  }));

  results.push(await run('subscribe: wildcard pattern matches sub-topics', async () => {
    const bus = new EventBus({ redisMesh: null });
    const received = [];
    bus.subscribe('recording.*', (e) => received.push(e.topic));
    bus._dispatch({ topic: 'recording.completed', payload: {} });
    bus._dispatch({ topic: 'recording.failed', payload: {} });
    bus._dispatch({ topic: 'session.created', payload: {} }); // should NOT match
    await flushMicrotasks();
    assert.deepStrictEqual(received, ['recording.completed', 'recording.failed']);
  }));

  results.push(await run('subscribe: wildcard does not match unrelated prefix', async () => {
    const bus = new EventBus({ redisMesh: null });
    const received = [];
    bus.subscribe('session.*', (e) => received.push(e));
    bus._dispatch({ topic: 'sessions.all', payload: {} }); // different prefix
    await flushMicrotasks();
    assert.strictEqual(received.length, 0);
  }));

  results.push(await run('subscribe: multiple handlers all receive dispatch', async () => {
    const bus = new EventBus({ redisMesh: null });
    const a = [], b = [];
    bus.subscribe('transcript.*', (e) => a.push(e));
    bus.subscribe('transcript.ready', (e) => b.push(e));
    bus._dispatch({ topic: 'transcript.ready', payload: {} });
    await flushMicrotasks();
    assert.strictEqual(a.length, 1);
    assert.strictEqual(b.length, 1);
  }));

  results.push(await run('unsubscribe: handler no longer called after removal', async () => {
    const bus = new EventBus({ redisMesh: null });
    const received = [];
    const fn = (e) => received.push(e);
    bus.subscribe('moderation.violation', fn);
    bus._dispatch({ topic: 'moderation.violation', payload: {} });
    await flushMicrotasks();
    assert.strictEqual(received.length, 1);

    bus.unsubscribe('moderation.violation', fn);
    bus._dispatch({ topic: 'moderation.violation', payload: {} });
    await flushMicrotasks();
    assert.strictEqual(received.length, 1, 'should still be 1 after unsubscribe');
  }));

  results.push(await run('unsubscribe: only removes matching pattern+fn pair', async () => {
    const bus = new EventBus({ redisMesh: null });
    const a = [], b = [];
    const fnA = (e) => a.push(e);
    const fnB = (e) => b.push(e);
    bus.subscribe('session.*', fnA);
    bus.subscribe('session.*', fnB);
    bus.unsubscribe('session.*', fnA);
    bus._dispatch({ topic: 'session.ended', payload: {} });
    await flushMicrotasks();
    assert.strictEqual(a.length, 0, 'fnA should be unsubscribed');
    assert.strictEqual(b.length, 1, 'fnB should still receive');
  }));

  results.push(await run('publish: no-op when not connected', async () => {
    const bus = new EventBus({ redisMesh: mockRedisMesh({ connected: false }) });
    const received = [];
    bus.subscribe('session.*', (e) => received.push(e));
    await bus.publish('session.started', { id: 's1' });
    await flushMicrotasks();
    assert.strictEqual(received.length, 0, 'should not dispatch when disconnected');
  }));

  results.push(await run('publish: dispatches to local handlers immediately when connected', async () => {
    const mesh = mockRedisMesh({ connected: true });
    const bus = new EventBus({ redisMesh: mesh });
    const received = [];
    bus.subscribe('session.started', (e) => received.push(e.payload));
    await bus.publish('session.started', { id: 's2' });
    await flushMicrotasks();
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].id, 's2');
  }));

  results.push(await run('getInstance: returns singleton', () => {
    // Clear singleton for isolation
    const mod = require('../src/events/eventBus');
    // getInstance always returns same instance for same redisMesh
    const mesh = mockRedisMesh();
    const i1 = getInstance(mesh);
    const i2 = getInstance(mesh);
    assert.strictEqual(i1, i2, 'should be the same instance');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
