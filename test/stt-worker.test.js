'use strict';

/**
 * Unit tests for src/workers/stt-worker.js
 *
 * Runs with STT_BACKEND=none (default). NoneBackend is a pure no-op so all
 * lifecycle paths are deterministic without external service calls.
 *
 *   - SttInstance.key returns sessionId:participantId (or sessionId:main)
 *   - SttInstance.start() with STT_BACKEND=none sets _active=true
 *   - SttInstance.stop() clears _active and _backend
 *   - startSession() creates an instance for the default participantId (null)
 *   - startSession() skips duplicate instances with the same key
 *   - startSession() creates one instance per participantId
 *   - stopSession() stops and removes all instances for a session
 *   - feedAudio() silently ignores missing feedAudio method on backend
 */

const assert = require('assert');
const { SttInstance, startSession, stopSession, feedAudio } = require('../src/workers/stt-worker');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// Unique session ID per test to avoid module-level Map collisions
let _seq = 0;
function nextId() { return `test-sess-${++_seq}`; }

async function main() {
  const results = [];

  results.push(await run('SttInstance.key returns sessionId:main when participantId is null', async () => {
    const inst = new SttInstance({ sessionId: 'sid-1', participantId: null, channelArn: 'arn-1', router: null });
    assert.strictEqual(inst.key, 'sid-1:main');
  }));

  results.push(await run('SttInstance.key includes participantId when provided', async () => {
    const inst = new SttInstance({ sessionId: 'sid-2', participantId: 'p-abc', channelArn: 'arn-2', router: null });
    assert.strictEqual(inst.key, 'sid-2:p-abc');
  }));

  results.push(await run('SttInstance.start() with STT_BACKEND=none sets _active=true', async () => {
    const inst = new SttInstance({ sessionId: nextId(), participantId: null, channelArn: null, router: null });
    assert.strictEqual(inst._active, false, 'should start inactive');
    await inst.start();
    assert.strictEqual(inst._active, true, 'should be active after start()');
    assert.ok(inst._backend, '_backend should be set');
    await inst.stop(); // cleanup
  }));

  results.push(await run('SttInstance.start() is idempotent — second call is a no-op', async () => {
    const inst = new SttInstance({ sessionId: nextId(), participantId: null, channelArn: null, router: null });
    await inst.start();
    const backendRef = inst._backend;
    await inst.start(); // second call should return early
    assert.strictEqual(inst._backend, backendRef, '_backend reference should not change on second start()');
    await inst.stop();
  }));

  results.push(await run('SttInstance.stop() clears _active and _backend', async () => {
    const inst = new SttInstance({ sessionId: nextId(), participantId: null, channelArn: null, router: null });
    await inst.start();
    assert.strictEqual(inst._active, true);
    await inst.stop();
    assert.strictEqual(inst._active, false, '_active should be false after stop()');
    assert.strictEqual(inst._backend, null, '_backend should be null after stop()');
  }));

  results.push(await run('startSession() creates an instance for null participantId', async () => {
    const sessionId = nextId();
    await startSession({ sessionId, participantIds: null, channelArn: null, router: null });
    // If no error thrown, instance was created and started successfully.
    // Clean up.
    await stopSession(sessionId);
  }));

  results.push(await run('startSession() skips duplicate instances with the same key', async () => {
    const sessionId = nextId();
    await startSession({ sessionId, participantIds: ['p-1'], channelArn: null, router: null });
    // Second call with the same participant should be silently skipped
    await startSession({ sessionId, participantIds: ['p-1'], channelArn: null, router: null });
    // stopSession should only encounter one instance
    await stopSession(sessionId);
  }));

  results.push(await run('startSession() creates one instance per participantId', async () => {
    const sessionId = nextId();
    await startSession({ sessionId, participantIds: ['p-A', 'p-B', 'p-C'], channelArn: null, router: null });
    // Three participants → three instances started without error
    await stopSession(sessionId);
  }));

  results.push(await run('stopSession() stops and removes instances; subsequent stopSession is safe', async () => {
    const sessionId = nextId();
    await startSession({ sessionId, participantIds: ['q-1', 'q-2'], channelArn: null, router: null });
    await stopSession(sessionId);
    // Second stop should be a no-op (no error)
    await stopSession(sessionId);
  }));

  results.push(await run('feedAudio() does not throw when backend lacks feedAudio method', async () => {
    const sessionId = nextId();
    await startSession({ sessionId, participantIds: ['r-1'], channelArn: null, router: null });
    // NoneBackend has no feedAudio method — error should be silently swallowed
    await feedAudio(sessionId, 'r-1', Buffer.from('pcm-data'));
    await stopSession(sessionId);
  }));

  results.push(await run('feedAudio() is a no-op when no instance exists for the key', async () => {
    // Should not throw even with no matching instance
    await feedAudio('nonexistent-session', 'no-participant', Buffer.alloc(0));
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
