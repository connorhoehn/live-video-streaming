'use strict';

/**
 * Unit tests for src/workers/clip-extractor.js
 *
 * Tests the ClipExtractorWorker lifecycle and _tick() Redis polling paths.
 * The actual ffmpeg clip extraction (extractClip) requires real filesystem
 * segments and is covered by integration tests.
 *
 *   - QUEUE_KEY constant is correct
 *   - stop() before start() is a no-op
 *   - start() sets the tick reschedule timer
 *   - stop() clears the timer
 *   - start() is idempotent (second call ignored while timer is active)
 *   - _tick() with disconnected redisMesh reschedules without error
 *   - _tick() with connected redisMesh and empty queue reschedules without extractClip
 *   - _tick() with connected redisMesh and invalid JSON logs error and reschedules
 *   - _tick() with connected redisMesh queues a job (no segments → error stored in Redis)
 */

const assert = require('assert');
const { ClipExtractorWorker, QUEUE_KEY } = require('../src/workers/clip-extractor');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makeRedis(queueData = null) {
  const hashes = {};
  return {
    lPop: async () => queueData,
    hSet: async (key, fields) => { hashes[key] = { ...(hashes[key] || {}), ...fields }; },
    sAdd: async () => {},
    _hashes: hashes,
  };
}

function makeRedisMesh(connected, queueData = null) {
  if (!connected) return { connected: false, client: null };
  return { connected: true, client: makeRedis(queueData) };
}

// Wait for a _tick() to complete by letting microtasks + one setImmediate settle
function waitTick() {
  return new Promise(r => setImmediate(r));
}

async function main() {
  const results = [];

  results.push(await run('QUEUE_KEY is the expected Redis key', async () => {
    assert.strictEqual(QUEUE_KEY, 'clip:extract:queue');
  }));

  results.push(await run('stop() before start() is a no-op', async () => {
    const w = new ClipExtractorWorker({ redisMesh: makeRedisMesh(false) });
    assert.strictEqual(w._timer, null);
    w.stop(); // should not throw
    assert.strictEqual(w._timer, null);
  }));

  results.push(await run('start() triggers a tick and sets the reschedule timer', async () => {
    const w = new ClipExtractorWorker({ redisMesh: makeRedisMesh(false) });
    w.start();
    await waitTick();
    assert.ok(w._timer !== null, 'timer should be set after start()');
    w.stop();
  }));

  results.push(await run('stop() clears the timer', async () => {
    const w = new ClipExtractorWorker({ redisMesh: makeRedisMesh(false) });
    w.start();
    await waitTick();
    assert.ok(w._timer !== null);
    w.stop();
    assert.strictEqual(w._timer, null, 'timer should be null after stop()');
  }));

  results.push(await run('start() is idempotent — second call ignored while timer active', async () => {
    const w = new ClipExtractorWorker({ redisMesh: makeRedisMesh(false) });
    w.start();
    await waitTick();
    const firstTimer = w._timer;
    w.start(); // second call: _timer is already set → returns early
    assert.strictEqual(w._timer, firstTimer, 'timer reference should not change on duplicate start()');
    w.stop();
  }));

  results.push(await run('_tick() with disconnected redisMesh reschedules without error', async () => {
    const w = new ClipExtractorWorker({ redisMesh: makeRedisMesh(false) });
    await w._tick();
    assert.ok(w._timer !== null, 'should reschedule even when disconnected');
    w.stop();
  }));

  results.push(await run('_tick() with connected redisMesh and empty queue reschedules', async () => {
    const w = new ClipExtractorWorker({ redisMesh: makeRedisMesh(true, null) });
    await w._tick();
    assert.ok(w._timer !== null, 'should reschedule after empty queue poll');
    w.stop();
  }));

  results.push(await run('_tick() with connected redisMesh and invalid JSON reschedules', async () => {
    const w = new ClipExtractorWorker({ redisMesh: makeRedisMesh(true, 'not-json{{{') });
    await w._tick(); // should log error but not throw
    assert.ok(w._timer !== null, 'should reschedule after JSON parse error');
    w.stop();
  }));

  results.push(await run('_tick() with valid job sets clip status=failed when no segments found', async () => {
    const redisMesh = makeRedisMesh(true, JSON.stringify({
      clipId: 'clip-99',
      sessionId: 'sess-99',
      channelArn: 'arn:aws:ivs:us-east-1:000:channel/test',
    }));
    const w = new ClipExtractorWorker({
      redisMesh,
      recordingDir: '/tmp/nonexistent-recording-dir-test',
    });
    await w._tick();
    // extractClip should fail gracefully (no segments) and write status=failed to Redis
    const clipHash = redisMesh.client._hashes['liveclip:clip-99'];
    assert.ok(clipHash, 'liveclip hash should be written');
    assert.strictEqual(clipHash.status, 'failed', 'clip status should be failed when no segments found');
    w.stop();
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
