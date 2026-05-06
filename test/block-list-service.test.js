'use strict';

/**
 * Unit tests for src/services/blockListService.js
 *   - blockUser() writes userId to owner's Redis set
 *   - unblockUser() removes userId from owner's Redis set
 *   - isBlocked() returns true when userId is in the set
 *   - isBlocked() returns false when userId is absent
 *   - isBlocked() returns false when redis/ownerId/userId is null/undefined
 *   - listBlocked() returns all members of owner's set
 *   - listBlocked() returns [] when redis is null or ownerId is falsy
 */

const assert = require('assert');
const { blockUser, unblockUser, isBlocked, listBlocked } = require('../src/services/blockListService');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makeRedis() {
  const sets = {};
  return {
    sAdd:      async (key, val) => { (sets[key] = sets[key] || new Set()).add(val); },
    sRem:      async (key, val) => { if (sets[key]) sets[key].delete(val); },
    sIsMember: async (key, val) => !!(sets[key] && sets[key].has(val)),
    sMembers:  async (key) => sets[key] ? [...sets[key]] : [],
    _sets: sets,
  };
}

async function main() {
  const results = [];

  results.push(await run('blockUser() adds userId to owner Redis set', async () => {
    const redis = makeRedis();
    await blockUser(redis, 'owner-1', 'user-A');
    assert.ok(redis._sets['blocks:owner-1'].has('user-A'));
  }));

  results.push(await run('blockUser() can block multiple users', async () => {
    const redis = makeRedis();
    await blockUser(redis, 'owner-2', 'user-B');
    await blockUser(redis, 'owner-2', 'user-C');
    assert.ok(redis._sets['blocks:owner-2'].has('user-B'));
    assert.ok(redis._sets['blocks:owner-2'].has('user-C'));
  }));

  results.push(await run('unblockUser() removes userId from Redis set', async () => {
    const redis = makeRedis();
    await blockUser(redis, 'owner-3', 'user-D');
    await unblockUser(redis, 'owner-3', 'user-D');
    assert.ok(!redis._sets['blocks:owner-3'].has('user-D'), 'user-D should be removed');
  }));

  results.push(await run('isBlocked() returns true when userId is in the set', async () => {
    const redis = makeRedis();
    await blockUser(redis, 'owner-4', 'user-E');
    const result = await isBlocked(redis, 'owner-4', 'user-E');
    assert.strictEqual(result, true);
  }));

  results.push(await run('isBlocked() returns false when userId is not in the set', async () => {
    const redis = makeRedis();
    const result = await isBlocked(redis, 'owner-5', 'user-F');
    assert.strictEqual(result, false);
  }));

  results.push(await run('isBlocked() returns false when redis is null', async () => {
    const result = await isBlocked(null, 'owner-6', 'user-G');
    assert.strictEqual(result, false);
  }));

  results.push(await run('isBlocked() returns false when ownerId is falsy', async () => {
    const redis = makeRedis();
    const result = await isBlocked(redis, '', 'user-H');
    assert.strictEqual(result, false);
  }));

  results.push(await run('isBlocked() returns false when userId is falsy', async () => {
    const redis = makeRedis();
    const result = await isBlocked(redis, 'owner-7', '');
    assert.strictEqual(result, false);
  }));

  results.push(await run('listBlocked() returns all blocked userIds for owner', async () => {
    const redis = makeRedis();
    await blockUser(redis, 'owner-8', 'user-I');
    await blockUser(redis, 'owner-8', 'user-J');
    const list = await listBlocked(redis, 'owner-8');
    assert.ok(list.includes('user-I'), 'should include user-I');
    assert.ok(list.includes('user-J'), 'should include user-J');
    assert.strictEqual(list.length, 2);
  }));

  results.push(await run('listBlocked() returns [] when redis is null', async () => {
    const list = await listBlocked(null, 'owner-9');
    assert.deepStrictEqual(list, []);
  }));

  results.push(await run('listBlocked() returns [] when ownerId is falsy', async () => {
    const redis = makeRedis();
    const list = await listBlocked(redis, '');
    assert.deepStrictEqual(list, []);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
