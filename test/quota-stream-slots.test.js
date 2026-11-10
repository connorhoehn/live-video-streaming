/**
 * Concurrent-stream quota as publisher slots (QuotaEnforcer `slot` option).
 *
 * One slot per (channel, publisher identity): re-publishing a slot the
 * account holds adds no unit, so a reconnecting encoder at the limit gets
 * in; a different publisher at the limit does not. Release is owner-checked
 * (the superseded session's late release leaves the new holder alone) and
 * idempotent. A slot expires unless the holding process keeps refreshing it,
 * so a pod that dies frees its slots by itself. Callers that pass no slot
 * keep the legacy counter; the limit counts both.
 *
 * Runs against an in-memory Redis double (test/helpers/fake-quota-redis.js).
 * Set QUOTA_SLOTS_REDIS_URL (e.g. redis://127.0.0.1:6391/13 — a throwaway
 * server; the test deletes the keys it uses) to run the same cases against
 * real Redis, which exercises the Lua itself.
 *
 * Run: node --test test/quota-stream-slots.test.js
 */

'use strict';

const { describe, it, beforeEach, afterEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const QuotaEnforcer = require('../src/services/quotaEnforcer');
const { streamSlot } = QuotaEnforcer;
const { fakeQuotaRedis } = require('./helpers/fake-quota-redis');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/slots';
let account;
let realClient = null;

before(async () => {
  if (!process.env.QUOTA_SLOTS_REDIS_URL) return;
  const { createClient } = require('redis');
  realClient = createClient({ url: process.env.QUOTA_SLOTS_REDIS_URL });
  await realClient.connect();
});
after(async () => { if (realClient) await realClient.quit(); });

let enforcer;
let n = 0;
beforeEach(() => {
  n += 1;
  account = `slots-test-${process.pid}-${n}`;
  const redis = realClient ? { connected: true, client: realClient } : fakeQuotaRedis();
  enforcer = new QuotaEnforcer({ redisMesh: redis });
  enforcer.setAccountQuota(account, { MAX_CONCURRENT_STREAMS: 2 });
});
afterEach(async () => {
  enforcer.stop();
  if (realClient) {
    for (const k of [`quota:streams:${account}`, `quota:stream-slots:${account}`, `quota:stream-slot-owners:${account}`]) {
      await realClient.del(k);
    }
  }
});

const host = streamSlot(ARN, 'whip-publisher');
const guest = streamSlot(ARN, 'guest');
const other = streamSlot('arn:aws:ivs:us-east-1:000000000000:channel/other', 'whip-publisher');

async function fill() {
  assert.equal(await enforcer.incrementStreams(account, { slot: host, owner: 't-host-1' }), 1);
  assert.equal(await enforcer.incrementStreams(account, { slot: other, owner: 't-other-1' }), 2);
}

describe('stream slots at the limit', () => {
  it('a re-publish of a held slot is allowed and adds no unit', async () => {
    await fill();
    const check = await enforcer.checkConcurrentStreams(account, { slot: host });
    assert.equal(check.allowed, true);
    assert.equal(check.current, 2);
    assert.equal(await enforcer.incrementStreams(account, { slot: host, owner: 't-host-2' }), 2,
      'charging the held slot again leaves the count at 2');
  });

  it('a different publisher at the limit is refused', async () => {
    await fill();
    const check = await enforcer.checkConcurrentStreams(account, { slot: guest });
    assert.deepEqual(check, { allowed: false, current: 2, limit: 2 });
    const noSlot = await enforcer.checkConcurrentStreams(account);
    assert.equal(noSlot.allowed, false);
  });

  it('the superseded session\'s late release leaves the new holder\'s slot alone', async () => {
    await fill();
    await enforcer.incrementStreams(account, { slot: host, owner: 't-host-2' }); // reconnect
    assert.equal(await enforcer.decrementStreams(account, { slot: host, owner: 't-host-1' }), 2,
      'old session released after the takeover: still held');
    assert.equal((await enforcer.checkConcurrentStreams(account, { slot: guest })).allowed, false);
    assert.equal(await enforcer.decrementStreams(account, { slot: host, owner: 't-host-2' }), 1);
  });
});

describe('releasing stream slots', () => {
  it('release frees the slot for another publisher', async () => {
    await fill();
    assert.equal(await enforcer.decrementStreams(account, { slot: other, owner: 't-other-1' }), 1);
    const check = await enforcer.checkConcurrentStreams(account, { slot: guest });
    assert.equal(check.allowed, true);
    assert.equal(check.current, 1);
  });

  it('a double release is harmless', async () => {
    await fill();
    assert.equal(await enforcer.decrementStreams(account, { slot: other, owner: 't-other-1' }), 1);
    assert.equal(await enforcer.decrementStreams(account, { slot: other, owner: 't-other-1' }), 1);
    assert.equal(await enforcer.decrementStreams(account, { slot: other }), 1);
    assert.equal((await enforcer.getUsage(account)).streams.current, 1);
  });
});

describe('stream slot expiry', () => {
  it('a slot nobody refreshes (its pod died) expires and frees the unit', async () => {
    enforcer.streamSlotTtlMs = 150;
    await fill();
    // The holding process is gone: nothing refreshes its slots any more.
    enforcer.stop();
    enforcer._heldSlots.clear();
    assert.equal((await enforcer.checkConcurrentStreams(account, { slot: guest })).allowed, false);
    await new Promise((r) => setTimeout(r, 250));
    const check = await enforcer.checkConcurrentStreams(account, { slot: guest });
    assert.equal(check.allowed, true);
    assert.equal(check.current, 0);
  });

  it('a slot the live process holds is refreshed past its TTL', async () => {
    enforcer.streamSlotTtlMs = 150;
    enforcer.streamSlotRefreshMs = 40;
    await fill();
    await new Promise((r) => setTimeout(r, 400));
    const check = await enforcer.checkConcurrentStreams(account, { slot: guest });
    assert.equal(check.allowed, false);
    assert.equal(check.current, 2);
  });

  it('a slot taken over by another session is no longer refreshed by the old holder', async () => {
    enforcer.streamSlotTtlMs = 150;
    enforcer.streamSlotRefreshMs = 40;
    await enforcer.incrementStreams(account, { slot: host, owner: 't-host-1' });
    // Another pod takes the slot over, then dies without releasing.
    const otherPod = new QuotaEnforcer({ redisMesh: enforcer.redis });
    otherPod.streamSlotTtlMs = 150;
    await otherPod.incrementStreams(account, { slot: host, owner: 't-host-2' });
    otherPod.stop();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(enforcer._heldSlots.size, 0, 'the old holder stopped refreshing a slot it no longer owns');
    assert.equal((await enforcer.checkConcurrentStreams(account)).current, 0);
  });
});

describe('legacy counter and slots together', () => {
  it('the limit counts both', async () => {
    await enforcer.incrementStreams(account); // legacy caller
    await enforcer.incrementStreams(account, { slot: host, owner: 't-host-1' });
    const check = await enforcer.checkConcurrentStreams(account, { slot: guest });
    assert.deepEqual(check, { allowed: false, current: 2, limit: 2 });
    assert.equal((await enforcer.getUsage(account)).streams.current, 2);
  });

  it('sessions a publish supersedes do not count against it (legacy counter)', async () => {
    await enforcer.incrementStreams(account);
    await enforcer.incrementStreams(account);
    assert.equal((await enforcer.checkConcurrentStreams(account, { supersedes: 1 })).allowed, true);
    assert.equal((await enforcer.checkConcurrentStreams(account, { supersedes: 0 })).allowed, false);
    assert.equal((await enforcer.checkConcurrentStreams(account)).allowed, false);
  });

  it('without a slot, increment and decrement keep the legacy counter', async () => {
    assert.equal(await enforcer.incrementStreams(account), 1);
    assert.equal(await enforcer.decrementStreams(account), 0);
    assert.equal(await enforcer.decrementStreams(account), 0, 'floored at 0');
  });
});
