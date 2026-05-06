'use strict';

/**
 * Unit tests for src/workers/pool-replenish.js
 *   - run() calls replenish for CHANNEL, STAGE, ROOM with correct targets
 *   - run() respects explicit constructor targets
 *   - run() returns {} on error (error path)
 *   - stop() clears the timer (no leaked interval)
 *   - Constructor falls back to env defaults when no explicit targets passed
 */

const assert = require('assert');
const PoolReplenishWorker = require('../src/workers/pool-replenish');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makePoolService(depths = {}) {
  const calls = [];
  return {
    calls,
    replenish: async (type, target, factory) => {
      let added = 0;
      const current = depths[type] || 0;
      for (let i = current; i < target; i++) {
        await factory();
        added++;
      }
      calls.push({ type, target, added });
      return added;
    },
    allDepths: async () => depths,
  };
}

function makeChannelStore() {
  return {
    create: async ({ name }) => ({ arn: `arn:test:${name}` }),
  };
}

async function main() {
  const results = [];

  results.push(await run('run() calls replenish for all three resource types', async () => {
    const poolService = makePoolService({ CHANNEL: 0, STAGE: 0, ROOM: 0 });
    const worker = new PoolReplenishWorker({
      poolService,
      channelStore: makeChannelStore(),
      targets: { CHANNEL: 2, STAGE: 2, ROOM: 3 },
    });
    const result = await worker.run();
    const types = poolService.calls.map(c => c.type);
    assert.ok(types.includes('CHANNEL'), 'should replenish CHANNEL');
    assert.ok(types.includes('STAGE'),   'should replenish STAGE');
    assert.ok(types.includes('ROOM'),    'should replenish ROOM');
    assert.ok(result.added, 'result should have added field');
    assert.ok(result.depths, 'result should have depths field');
  }));

  results.push(await run('run() respects explicit constructor targets', async () => {
    const poolService = makePoolService({ CHANNEL: 0, STAGE: 0, ROOM: 0 });
    const worker = new PoolReplenishWorker({
      poolService,
      channelStore: makeChannelStore(),
      targets: { CHANNEL: 1, STAGE: 1, ROOM: 1 },
    });
    await worker.run();
    for (const call of poolService.calls) {
      assert.strictEqual(call.target, 1, `target for ${call.type} should be 1`);
    }
  }));

  results.push(await run('run() skips replenishment when pool already at target', async () => {
    const poolService = makePoolService({ CHANNEL: 3, STAGE: 3, ROOM: 5 });
    const worker = new PoolReplenishWorker({
      poolService,
      channelStore: makeChannelStore(),
      targets: { CHANNEL: 3, STAGE: 3, ROOM: 5 },
    });
    await worker.run();
    for (const call of poolService.calls) {
      assert.strictEqual(call.added, 0, `no items should be added for ${call.type} when pool is full`);
    }
  }));

  results.push(await run('run() returns {} and does not throw on poolService error', async () => {
    const errPoolService = {
      replenish: async () => { throw new Error('Redis unavailable'); },
      allDepths: async () => ({}),
    };
    const worker = new PoolReplenishWorker({
      poolService: errPoolService,
      channelStore: makeChannelStore(),
      targets: { CHANNEL: 1, STAGE: 1, ROOM: 1 },
    });
    const result = await worker.run();
    assert.deepStrictEqual(result, {}, 'should return empty object on error');
  }));

  results.push(await run('stop() clears the timer (no leaked interval)', async () => {
    const poolService = makePoolService({});
    const worker = new PoolReplenishWorker({
      poolService,
      channelStore: makeChannelStore(),
      targets: { CHANNEL: 0, STAGE: 0, ROOM: 0 },
      intervalMs: 100000,
    });
    worker.start();
    assert.ok(worker._timer !== null, 'timer should be set after start()');
    worker.stop();
    assert.strictEqual(worker._timer, null, 'timer should be null after stop()');
  }));

  results.push(await run('constructor uses DEFAULTS when no explicit targets given', async () => {
    const originalEnv = {
      POOL_MIN_CHANNELS: process.env.POOL_MIN_CHANNELS,
      POOL_MIN_STAGES: process.env.POOL_MIN_STAGES,
      POOL_MIN_ROOMS: process.env.POOL_MIN_ROOMS,
    };
    delete process.env.POOL_MIN_CHANNELS;
    delete process.env.POOL_MIN_STAGES;
    delete process.env.POOL_MIN_ROOMS;

    const worker = new PoolReplenishWorker({
      poolService: makePoolService({}),
      channelStore: makeChannelStore(),
    });

    assert.strictEqual(worker.targets.CHANNEL, 3, 'default CHANNEL target should be 3');
    assert.strictEqual(worker.targets.STAGE,   3, 'default STAGE target should be 3');
    assert.strictEqual(worker.targets.ROOM,    5, 'default ROOM target should be 5');

    // Restore env
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }
  }));

  results.push(await run('constructor respects env var targets when no explicit targets given', async () => {
    const originalEnv = {
      POOL_MIN_CHANNELS: process.env.POOL_MIN_CHANNELS,
      POOL_MIN_STAGES: process.env.POOL_MIN_STAGES,
      POOL_MIN_ROOMS: process.env.POOL_MIN_ROOMS,
    };
    process.env.POOL_MIN_CHANNELS = '10';
    process.env.POOL_MIN_STAGES = '7';
    process.env.POOL_MIN_ROOMS = '15';

    const worker = new PoolReplenishWorker({
      poolService: makePoolService({}),
      channelStore: makeChannelStore(),
    });

    assert.strictEqual(worker.targets.CHANNEL, 10, 'env POOL_MIN_CHANNELS=10 should be respected');
    assert.strictEqual(worker.targets.STAGE,    7, 'env POOL_MIN_STAGES=7 should be respected');
    assert.strictEqual(worker.targets.ROOM,    15, 'env POOL_MIN_ROOMS=15 should be respected');

    // Restore env
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    }
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
