'use strict';

/**
 * PoolService unit tests (hub#1171, vnl-parity).
 * Tests: claim from pool, on-demand creation, release, depth, replenish.
 */

const assert = require('assert');
const PoolService = require('../src/services/poolService');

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
  const sets = new Map();
  const store = new Map();
  return {
    connected: true,
    client: {
      async sPop(key) {
        if (!sets.has(key)) return null;
        const s = sets.get(key);
        const val = s.values().next().value;
        if (val === undefined) return null;
        s.delete(val);
        return val;
      },
      async sAdd(key, val) {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key).add(val);
      },
      async sCard(key) { return sets.has(key) ? sets.get(key).size : 0; },
      async set(key, value) { store.set(key, value); },
      async del(key) { store.delete(key); },
      _sets: sets,
    },
  };
}

async function main() {
  const results = [];

  results.push(await run('claim: pops from pool when available', async () => {
    const redisMesh = mockRedis();
    redisMesh.client._sets.set('pool:available:CHANNEL', new Set(['arn:ch:1', 'arn:ch:2']));
    const pool = new PoolService({ redisMesh });
    const id = await pool.claim('CHANNEL');
    assert.ok(['arn:ch:1', 'arn:ch:2'].includes(id));
    assert.strictEqual(await pool.depth('CHANNEL'), 1);
  }));

  results.push(await run('claim: falls back to creator when pool is empty', async () => {
    const redisMesh = mockRedis();
    let created = false;
    const pool = new PoolService({
      redisMesh,
      creators: { CHANNEL: async () => { created = true; return 'arn:ch:new'; } },
    });
    const id = await pool.claim('CHANNEL');
    assert.strictEqual(id, 'arn:ch:new');
    assert.ok(created);
  }));

  results.push(await run('claim: throws when pool empty and no creator', async () => {
    const redisMesh = mockRedis();
    const pool = new PoolService({ redisMesh });
    await assert.rejects(() => pool.claim('CHANNEL'), /pool empty/);
  }));

  results.push(await run('claim: throws on unknown resource type', async () => {
    const redisMesh = mockRedis();
    const pool = new PoolService({ redisMesh });
    await assert.rejects(() => pool.claim('WIDGET'), /unknown resource type/);
  }));

  results.push(await run('release: adds resource back to pool', async () => {
    const redisMesh = mockRedis();
    const pool = new PoolService({ redisMesh });
    await pool.release('CHANNEL', 'arn:ch:returned');
    assert.strictEqual(await pool.depth('CHANNEL'), 1);
  }));

  results.push(await run('depth: returns 0 for empty pool', async () => {
    const redisMesh = mockRedis();
    const pool = new PoolService({ redisMesh });
    assert.strictEqual(await pool.depth('STAGE'), 0);
  }));

  results.push(await run('replenish: adds up to target resources', async () => {
    const redisMesh = mockRedis();
    const pool = new PoolService({ redisMesh });
    let n = 0;
    const added = await pool.replenish('STAGE', 3, async () => `stage_${++n}`);
    assert.strictEqual(added, 3);
    assert.strictEqual(await pool.depth('STAGE'), 3);
  }));

  results.push(await run('replenish: does not exceed target when pool already has resources', async () => {
    const redisMesh = mockRedis();
    redisMesh.client._sets.set('pool:available:ROOM', new Set(['r1', 'r2']));
    const pool = new PoolService({ redisMesh });
    let n = 0;
    const added = await pool.replenish('ROOM', 3, async () => `room_${++n}`);
    assert.strictEqual(added, 1); // only 1 more needed to reach target of 3
    assert.strictEqual(await pool.depth('ROOM'), 3);
  }));

  results.push(await run('replenish: returns 0 when pool already at or above target', async () => {
    const redisMesh = mockRedis();
    redisMesh.client._sets.set('pool:available:CHANNEL', new Set(['c1', 'c2', 'c3', 'c4']));
    const pool = new PoolService({ redisMesh });
    const added = await pool.replenish('CHANNEL', 3, async () => 'never');
    assert.strictEqual(added, 0);
  }));

  results.push(await run('allDepths: returns depths for all types', async () => {
    const redisMesh = mockRedis();
    redisMesh.client._sets.set('pool:available:CHANNEL', new Set(['c1']));
    redisMesh.client._sets.set('pool:available:STAGE', new Set(['s1', 's2']));
    const pool = new PoolService({ redisMesh });
    const depths = await pool.allDepths();
    assert.strictEqual(depths.CHANNEL, 1);
    assert.strictEqual(depths.STAGE, 2);
    assert.strictEqual(depths.ROOM, 0);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
