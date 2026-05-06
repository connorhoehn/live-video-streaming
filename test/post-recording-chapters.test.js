'use strict';

/**
 * Unit tests for src/workers/post-recording-chapters.js
 *   - runChapterGeneration when BACKEND=none returns [] (disabled path)
 *   - runChapterGeneration when chapters returned stores in Redis and returns them
 *   - runChapterGeneration when no chapters returned returns []
 *   - runChapterGeneration when redis is null returns chapters without Redis write
 *   - chaptersHandler when redisMesh.client absent returns []
 *   - chaptersHandler when Redis has no data returns []
 *   - chaptersHandler when Redis has valid JSON returns parsed chapters
 *   - chaptersHandler when Redis has invalid JSON returns []
 */

const assert = require('assert');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function mockRes() {
  const res = { _status: 200, _body: undefined };
  res.status = (c) => { res._status = c; return res; };
  res.json  = (b) => { res._body = b; return res; };
  return res;
}

function makeReq(id) {
  return { params: { id } };
}

// ---- helper: load module with a specific chapterGen mock ----
function loadWithMock(backend, generateFn) {
  // Clear both modules from cache to allow fresh re-require
  const chapterGenPath = require.resolve('../src/services/chapterGen');
  const workerPath     = require.resolve('../src/workers/post-recording-chapters');
  delete require.cache[chapterGenPath];
  delete require.cache[workerPath];

  require.cache[chapterGenPath] = {
    id: chapterGenPath,
    filename: chapterGenPath,
    loaded: true,
    exports: { BACKEND: backend, generateChapters: generateFn },
  };

  const mod = require('../src/workers/post-recording-chapters');

  // Clean up injected mock so subsequent requires behave normally
  delete require.cache[chapterGenPath];
  delete require.cache[workerPath];

  return mod;
}

async function main() {
  const results = [];

  // ---- runChapterGeneration ----

  results.push(await run('runChapterGeneration: BACKEND=none returns [] immediately', async () => {
    const { runChapterGeneration } = loadWithMock('none', async () => {
      throw new Error('generateChapters should not be called when BACKEND=none');
    });
    const chapters = await runChapterGeneration({ sessionId: 's-1', transcript: 'hello', durationSec: 60, redis: null });
    assert.deepStrictEqual(chapters, []);
  }));

  results.push(await run('runChapterGeneration: stores chapters in Redis and returns them', async () => {
    const expected = [{ startSec: 0, endSec: 60, title: 'Intro' }];
    const stored = {};
    const mockRedis = { set: async (key, val) => { stored[key] = val; } };

    const { runChapterGeneration } = loadWithMock('claude', async () => expected);
    const chapters = await runChapterGeneration({ sessionId: 's-2', transcript: 'test', durationSec: 120, redis: mockRedis });

    assert.deepStrictEqual(chapters, expected);
    assert.ok('session:s-2:chapters' in stored, 'should write to Redis');
    assert.deepStrictEqual(JSON.parse(stored['session:s-2:chapters']), expected);
  }));

  results.push(await run('runChapterGeneration: empty chapters returns [] without Redis write', async () => {
    let redisCalled = false;
    const mockRedis = { set: async () => { redisCalled = true; } };

    const { runChapterGeneration } = loadWithMock('claude', async () => []);
    const chapters = await runChapterGeneration({ sessionId: 's-3', transcript: 'short', durationSec: 10, redis: mockRedis });

    assert.deepStrictEqual(chapters, []);
    assert.strictEqual(redisCalled, false, 'Redis.set should not be called when chapters is empty');
  }));

  results.push(await run('runChapterGeneration: returns chapters even when redis is null', async () => {
    const expected = [{ startSec: 0, endSec: 30, title: 'Only segment' }];
    const { runChapterGeneration } = loadWithMock('claude', async () => expected);

    const chapters = await runChapterGeneration({ sessionId: 's-4', transcript: 'test', durationSec: 30, redis: null });
    assert.deepStrictEqual(chapters, expected);
  }));

  // ---- chaptersHandler ----

  // chaptersHandler doesn't depend on BACKEND — load once with any mock
  const { chaptersHandler } = loadWithMock('none', async () => []);

  results.push(await run('chaptersHandler: returns [] when redisMesh.client is absent', async () => {
    const handler = chaptersHandler({ redisMesh: null });
    const res = mockRes();
    await handler(makeReq('sess-1'), res);
    assert.deepStrictEqual(res._body, []);
    assert.strictEqual(res._status, 200);
  }));

  results.push(await run('chaptersHandler: returns [] when Redis has no data for key', async () => {
    const mockRedis = { get: async () => null };
    const handler = chaptersHandler({ redisMesh: { client: mockRedis } });
    const res = mockRes();
    await handler(makeReq('sess-2'), res);
    assert.deepStrictEqual(res._body, []);
  }));

  results.push(await run('chaptersHandler: returns parsed JSON when Redis has valid data', async () => {
    const chapters = [{ startSec: 0, endSec: 90, title: 'Welcome' }];
    const mockRedis = { get: async () => JSON.stringify(chapters) };
    const handler = chaptersHandler({ redisMesh: { client: mockRedis } });
    const res = mockRes();
    await handler(makeReq('sess-3'), res);
    assert.deepStrictEqual(res._body, chapters);
  }));

  results.push(await run('chaptersHandler: returns [] when Redis value is invalid JSON', async () => {
    const mockRedis = { get: async () => 'not-json{{{' };
    const handler = chaptersHandler({ redisMesh: { client: mockRedis } });
    const res = mockRes();
    await handler(makeReq('sess-4'), res);
    assert.deepStrictEqual(res._body, []);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
