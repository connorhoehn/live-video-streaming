'use strict';

/**
 * Unit tests for src/workers/post-recording-summarize.js
 *   - generateSummary: returns null when backend=none or no transcript
 *   - runSummarization: early-exit when disabled; no Redis writes
 *   - runSummarization: marks aiSummaryStatus='error' when backend is unavailable
 *   - robustness with null redis
 */

const assert = require('assert');
const origBackend = process.env.SUMMARY_BACKEND;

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

function loadWorker(backend) {
  const key = require.resolve('../src/workers/post-recording-summarize');
  delete require.cache[key];
  if (backend) {
    process.env.SUMMARY_BACKEND = backend;
  } else {
    delete process.env.SUMMARY_BACKEND;
  }
  return require('../src/workers/post-recording-summarize');
}

function makeRedis() {
  const data = {};
  return {
    hSet: async (key, fields) => { data[key] = { ...(data[key] || {}), ...fields }; },
    _data: data,
  };
}

async function main() {
  const results = [];

  // --- generateSummary ---

  results.push(await run('generateSummary: returns null when BACKEND=none with transcript', async () => {
    const { generateSummary } = loadWorker('none');
    const result = await generateSummary('A great session about streaming.');
    assert.strictEqual(result, null);
  }));

  results.push(await run('generateSummary: returns null for null transcript', async () => {
    const { generateSummary } = loadWorker('none');
    assert.strictEqual(await generateSummary(null), null);
    assert.strictEqual(await generateSummary(''), null);
  }));

  results.push(await run('generateSummary: returns null for unknown backend', async () => {
    const { generateSummary } = loadWorker('unknown-backend');
    const result = await generateSummary('some transcript text');
    assert.strictEqual(result, null);
  }));

  // --- runSummarization ---

  results.push(await run('runSummarization: no-op when BACKEND=none', async () => {
    const { runSummarization } = loadWorker('none');
    const redis = makeRedis();
    await runSummarization({ sessionId: 'sess-none', transcript: 'hello', redis });
    assert.ok(!redis._data['session:sess-none'], 'should write nothing to Redis when disabled');
  }));

  results.push(await run('runSummarization: no crash with null redis when BACKEND=none', async () => {
    const { runSummarization } = loadWorker('none');
    await runSummarization({ sessionId: 'sess-nullredis', transcript: 'hello', redis: null });
  }));

  results.push(await run('runSummarization: marks pending then error when backend unavailable', async () => {
    // BACKEND=claude but @anthropic-ai/sdk is not installed in this project —
    // verifies the worker catches the error and writes status='error' rather
    // than leaving the session in a stuck 'pending' state.
    const { runSummarization } = loadWorker('claude');
    const redis = makeRedis();
    await runSummarization({ sessionId: 'sess-err', transcript: 'some long transcript here', redis });
    const rec = redis._data['session:sess-err'];
    assert.ok(rec, 'should have written to Redis');
    assert.strictEqual(rec.aiSummaryStatus, 'error', `expected error, got ${rec.aiSummaryStatus}`);
  }));

  results.push(await run('runSummarization: no crash with null redis when backend errors', async () => {
    const { runSummarization } = loadWorker('claude');
    await runSummarization({ sessionId: 'sess-nullredis2', transcript: 'transcript', redis: null });
  }));

  // Restore env and module cache
  if (origBackend == null) {
    delete process.env.SUMMARY_BACKEND;
  } else {
    process.env.SUMMARY_BACKEND = origBackend;
  }
  delete require.cache[require.resolve('../src/workers/post-recording-summarize')];

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
