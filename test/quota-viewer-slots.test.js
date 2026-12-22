'use strict';
/**
 * Per-channel viewers as expiring entries (QuotaEnforcer `viewer` option):
 * a pod that dies stops counting by itself, live viewers are renewed, and
 * the plain counter an older server wrote still counts.
 *
 * In-memory Redis double by default; set QUOTA_SLOTS_REDIS_URL (a throwaway
 * server) to run the same cases, and so the Lua itself, on real Redis.
 *
 * Run: node --test test/quota-viewer-slots.test.js
 */

const { describe, it, beforeEach, afterEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const QuotaEnforcer = require('../src/services/quotaEnforcer');
const { fakeQuotaRedis } = require('./helpers/fake-quota-redis');

let real = null;
before(async () => {
  if (!process.env.QUOTA_SLOTS_REDIS_URL) return;
  real = require('redis').createClient({ url: process.env.QUOTA_SLOTS_REDIS_URL });
  await real.connect();
});
after(async () => { if (real) await real.quit(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let redis; let arn; let podA; let podB; let n = 0;
beforeEach(() => {
  arn = `arn:test:viewers-${process.pid}-${++n}`;
  redis = real ? { connected: true, client: real } : fakeQuotaRedis();
  podA = new QuotaEnforcer({ redisMesh: redis });
  podB = new QuotaEnforcer({ redisMesh: redis });
});
afterEach(async () => {
  podA.stop(); podB.stop();
  if (real) for (const k of [`quota:viewers:${arn}`, `quota:viewer-slots:${arn}`]) await real.del(k);
});

const add = (pod, viewer, limit = 3) => pod.tryIncrementViewers(arn, limit, { viewer });
const count = (pod) => pod._countViewers(arn);

describe('viewer entries', () => {
  it('admits up to the limit under concurrency, across pods', async () => {
    const got = await Promise.all(Array.from({ length: 10 }, (_, i) => add(i % 2 ? podA : podB, `v${i}`)));
    assert.equal(got.filter((r) => r.admitted).length, 3);
    assert.deepEqual(got.find((r) => !r.admitted), { admitted: false, current: 3, limit: 3 });
    assert.equal(await count(podA), 3);
  });

  it('a release removes that viewer only, once', async () => {
    await add(podA, 'v1'); await add(podA, 'v2');
    assert.equal(await podA.decrementViewers(arn, { viewer: 'v1' }), 1);
    assert.equal(await podA.decrementViewers(arn, { viewer: 'v1' }), 1);
    assert.equal(await podA.decrementViewers(arn, { viewer: 'never-added' }), 1);
    assert.equal(podA._heldViewers.get(arn).size, 1);
  });

  it('viewers of a pod that died stop counting; renewed ones stay', async () => {
    podA.streamSlotTtlMs = podB.streamSlotTtlMs = 400;
    podB.streamSlotRefreshMs = 50;
    await add(podA, 'a1'); await add(podA, 'a2'); await add(podB, 'b1');
    podA.stop(); // killed: no renewals, no releases
    assert.equal((await add(podB, 'b2')).admitted, false);
    await sleep(700);
    assert.equal(await count(podB), 1);
    assert.equal((await add(podB, 'b2')).admitted, true);
  });

  it('a viewer admitted while Redis was away counts at the next renewal', async () => {
    redis.connected = false;
    assert.equal((await add(podA, 'v1')).error, 'redis-unavailable');
    redis.connected = true;
    await podA._refreshHeldViewers();
    assert.equal(await count(podA), 1);
    await podA.decrementViewers(arn, { viewer: 'v1' });
    await podA._refreshHeldViewers();
    assert.equal(await count(podA), 0);
  });

  it('counts the plain counter an older server left, without touching it', async () => {
    await redis.client.set(`quota:viewers:${arn}`, '2');
    assert.equal((await add(podA, 'v1')).current, 3);
    assert.equal((await add(podA, 'v2')).admitted, false);
    assert.equal((await podA.getUsage()).viewers.perChannel[arn], 3);
    assert.equal(await redis.client.get(`quota:viewers:${arn}`), '2');
  });

  it('no limit: still counted', async () => {
    assert.equal(await podA.incrementViewers(arn, { viewer: 'v1' }), 1);
    assert.equal((await podA.checkViewerLimit(arn)).current, 1);
  });

  it('stopping the last stream slot does not stop viewer renewal', async () => {
    await podA.incrementStreams('acct', { slot: 's', owner: 'o' });
    await add(podA, 'v1');
    await podA.decrementStreams('acct', { slot: 's', owner: 'o' });
    assert.ok(podA._slotRefreshTimer);
    await podA.decrementViewers(arn, { viewer: 'v1' });
    assert.equal(podA._slotRefreshTimer, null);
  });
});
