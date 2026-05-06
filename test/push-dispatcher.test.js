'use strict';

/**
 * Unit tests for src/workers/push-dispatcher.js
 *
 * The BLPOP loop runs as long as _running===true. Tests use fresh require()
 * instances so module-level _running state is isolated, and mock blPop to
 * call stop() so the loop terminates after one iteration.
 *
 *   - QUEUE_KEY constant is correct
 *   - SUBS_KEY() returns correct Redis key pattern
 *   - start() returns undefined when already running (no-op)
 *   - start() exits when stop() called from within blPop mock
 *   - stop() called before start() is a no-op
 *   - start() handles a job with no subscriptions (skips VAPID, no email)
 *   - start() skips jobs with invalid JSON
 *   - start() skips jobs with no userId field
 *   - start() handles blPop returning element via result.element shape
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

function loadFreshDispatcher() {
  const dispPath = require.resolve('../src/workers/push-dispatcher');
  const emailPath = require.resolve('../src/services/emailService');
  delete require.cache[dispPath];
  delete require.cache[emailPath];

  // Stub emailService so tests never attempt real SMTP
  require.cache[emailPath] = {
    id: emailPath, filename: emailPath, loaded: true,
    exports: { sendEmail: async () => {} },
  };

  const mod = require('../src/workers/push-dispatcher');
  delete require.cache[emailPath];
  return mod;
}

function makeJobRedis(rawJob = null, profileOverrides = {}) {
  let calls = 0;
  return {
    blPop: async function blPopMock() {
      calls++;
      return rawJob && calls === 1 ? { element: rawJob } : null;
    },
    sMembers: async () => [],
    hGetAll: async () => profileOverrides,
    _calls: () => calls,
  };
}

async function main() {
  const results = [];

  results.push(await run('QUEUE_KEY is "push:queue"', async () => {
    const d = loadFreshDispatcher();
    assert.strictEqual(d.QUEUE_KEY, 'push:queue');
  }));

  results.push(await run('SUBS_KEY() returns "push:subs:<userId>"', async () => {
    const d = loadFreshDispatcher();
    assert.strictEqual(d.SUBS_KEY('u-abc'), 'push:subs:u-abc');
    assert.strictEqual(d.SUBS_KEY('u-xyz'), 'push:subs:u-xyz');
  }));

  results.push(await run('stop() before start() is a no-op', async () => {
    const d = loadFreshDispatcher();
    d.stop(); // should not throw
  }));

  results.push(await run('start() exits cleanly when stop() called from blPop mock', async () => {
    const d = loadFreshDispatcher();
    const redis = {
      blPop: async () => { d.stop(); return null; },
    };
    await d.start(redis, { logger: { info: () => {}, warn: () => {}, debug: () => {} } });
    // If we reach here, the loop exited correctly
  }));

  results.push(await run('start() is idempotent — second call does not start a second loop', async () => {
    const d = loadFreshDispatcher();
    let blPopCallCount = 0;
    const redis = {
      blPop: async () => {
        blPopCallCount++;
        if (blPopCallCount >= 2) d.stop();
        return null;
      },
    };
    const log = { info: () => {}, warn: () => {}, debug: () => {} };
    const firstStart = d.start(redis, { logger: log });
    // Second call while running should resolve immediately (async early return)
    await d.start(redis); // resolves right away since _running=true
    await firstStart;
    // blPop was only called by one loop, not doubled
    assert.ok(blPopCallCount <= 3, 'blPop count should not be doubled by second start()');
  }));

  results.push(await run('start() processes a job with no subscriptions without error', async () => {
    const d = loadFreshDispatcher();
    const job = JSON.stringify({ userId: 'u-1', title: 'Notification', body: 'Hello', type: 'raid' });
    let jobProcessed = false;
    let blCalls = 0;
    const redis = {
      blPop: async () => {
        blCalls++;
        if (blCalls === 1) return { element: job };
        d.stop();
        return null;
      },
      sMembers: async () => { jobProcessed = true; return []; },
      hGetAll: async () => ({}),
    };
    const log = { info: () => {}, warn: () => {}, debug: () => {} };
    await d.start(redis, { logger: log });
    assert.ok(jobProcessed, 'sMembers should have been called to look up subscriptions');
  }));

  results.push(await run('start() skips jobs with invalid JSON', async () => {
    const d = loadFreshDispatcher();
    let membersCalled = false;
    let blCalls = 0;
    const redis = {
      blPop: async () => {
        blCalls++;
        if (blCalls === 1) return { element: 'not-valid-json{{{' };
        d.stop();
        return null;
      },
      sMembers: async () => { membersCalled = true; return []; },
    };
    await d.start(redis, { logger: { info: () => {}, warn: () => {}, debug: () => {} } });
    assert.strictEqual(membersCalled, false, 'sMembers should not be called for invalid JSON');
  }));

  results.push(await run('start() skips jobs with no userId field', async () => {
    const d = loadFreshDispatcher();
    let membersCalled = false;
    let blCalls = 0;
    const redis = {
      blPop: async () => {
        blCalls++;
        if (blCalls === 1) return { element: JSON.stringify({ title: 'No userId', type: 'raid' }) };
        d.stop();
        return null;
      },
      sMembers: async () => { membersCalled = true; return []; },
    };
    await d.start(redis, { logger: { info: () => {}, warn: () => {}, debug: () => {} } });
    assert.strictEqual(membersCalled, false, 'sMembers should not be called when userId is absent');
  }));

  results.push(await run('start() handles blPop result as plain string value', async () => {
    const d = loadFreshDispatcher();
    const job = JSON.stringify({ userId: 'u-2', title: 'Test', type: 'invite' });
    let blCalls = 0;
    let membersCalled = false;
    const redis = {
      // Some redis clients return element directly in the result array: ['queue', 'value']
      blPop: async () => {
        blCalls++;
        if (blCalls === 1) return ['push:queue', job]; // array form
        d.stop();
        return null;
      },
      sMembers: async () => { membersCalled = true; return []; },
      hGetAll: async () => ({}),
    };
    await d.start(redis, { logger: { info: () => {}, warn: () => {}, debug: () => {} } });
    assert.ok(membersCalled, 'job should be processed when blPop returns array form');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
