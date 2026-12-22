'use strict';
/**
 * A recording lease stays discoverable after it lapses, so a crash is
 * recorded whenever the sweeper ticks: another pod, or the same pod back
 * under the same NODE_ID. A recording still running is never adopted.
 *
 * Run: node --test test/recording-lease-lapse.test.js
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const Registry = require('../src/recording/RecordingSessionRegistry');
const Sweeper = require('../src/workers/recording-sweeper');

const ARN = 'arn:test:channel/lease';

/** Redis double whose keys really expire (on the mocked clock) and that honours XX. */
function fakeRedis() {
  const strings = new Map();
  const lists = new Map();
  const live = (k) => {
    const e = strings.get(k);
    if (e && e.expiresAt <= Date.now()) { strings.delete(k); return undefined; }
    return e;
  };
  return {
    connected: true,
    client: {
      async set(k, value, { PX = Infinity, XX = false } = {}) {
        if (XX && !live(k)) return null;
        strings.set(k, { value, expiresAt: Date.now() + PX });
        return 'OK';
      },
      async get(k) { const e = live(k); return e ? e.value : null; },
      async del(k) { return strings.delete(k) ? 1 : 0; },
      async scan() { return { cursor: '0', keys: [...strings.keys()].filter(live) }; },
      async rPush(k, v) { lists.set(k, [...(lists.get(k) || []), v]); return 1; },
      async lRange(k) { return lists.get(k) || []; },
      async lTrim() { return 'OK'; },
    },
  };
}

describe('recording leases after they lapse', () => {
  let redis;
  let saved;
  beforeEach(() => {
    saved = process.env.RECORDING_CRASH_RECOVERY_ENABLED;
    process.env.RECORDING_CRASH_RECOVERY_ENABLED = 'true';
    mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    redis = fakeRedis();
  });
  afterEach(() => {
    mock.timers.reset();
    if (saved === undefined) delete process.env.RECORDING_CRASH_RECOVERY_ENABLED;
    else process.env.RECORDING_CRASH_RECOVERY_ENABLED = saved;
  });

  const registry = (nodeId) => new Registry({ redis, nodeId });
  // Same shape as the coordination façade: getMembers, no getAliveNodeIds.
  const sweeperOn = (reg, alive) => new Sweeper({
    registry: reg, channelRedis: redis, nodeId: reg._nodeId,
    coordination: { getMembers: async () => alive.map((id) => ({ id })) },
  });
  const start = (reg, id = 'rec-1') => reg.register(id, { arn: ARN, recordingId: id, startedAt: new Date() });
  const records = async () => (await redis.client.lRange(`recordings:${ARN}`)).map((r) => JSON.parse(r));
  const pass = (ms) => mock.timers.tick(ms);

  it('a dead pod: adopted once, however late the sweep', async () => {
    await start(registry('pod-b'));
    const sweeper = sweeperOn(registry('pod-a'), ['pod-a']);
    pass(20_000);
    await sweeper._runSweep();
    assert.equal((await records()).length, 0, 'the lease has not lapsed yet');
    pass(3600_000);
    await sweeper._runSweep();
    await sweeper._runSweep();
    const [rec, ...rest] = await records();
    assert.equal(rest.length, 0);
    assert.equal(rec.state, 'failed:incomplete');
    assert.equal(rec.lastKnownPodId, 'pod-b');
    assert.equal(await redis.client.get('recording:active:rec-1'), null);
  });

  it('one node restarted under the same NODE_ID adopts its own', async () => {
    await start(registry('sfu1'));
    pass(31_000);
    await sweeperOn(registry('sfu1'), ['sfu1'])._runSweep();
    assert.equal((await records()).length, 1);
  });

  it('a pod restarted under the same NODE_ID, swept by another pod', async () => {
    await start(registry('pod-b'));
    pass(31_000);
    const sweeper = sweeperOn(registry('pod-a'), ['pod-a', 'pod-b']);
    await sweeper._runSweep();
    assert.equal((await records()).length, 0, 'pod-b is alive: it may only have been cut off');
    pass(30_000);
    await sweeper._runSweep();
    assert.equal((await records()).length, 1);
  });

  it('a live pod that renews, or renews again after an outage, is left alone', async () => {
    const live = registry('pod-b');
    await start(live);
    const sweeper = sweeperOn(registry('pod-a'), ['pod-a', 'pod-b']);
    for (let i = 0; i < 12; i++) {
      pass(10_000);
      await live.heartbeat('rec-1');
      await sweeper._runSweep();
    }
    pass(120_000); // no heartbeat got through
    await sweeper._runSweep();
    await live.heartbeat('rec-1');
    pass(30_000);
    await live.heartbeat('rec-1');
    await sweeper._runSweep();
    assert.equal((await records()).length, 0);
  });

  it('a record of an older server, whose leaseUntil is never renewed, needs its pod gone', async () => {
    await redis.client.set('recording:active:old', JSON.stringify({
      nodeId: 'pod-old', arn: ARN, recordingId: 'old', leaseUntil: Date.now() - 1,
    }));
    const reg = registry('pod-a');
    assert.equal((await reg.listOrphaned(new Set(['pod-a', 'pod-old']))).length, 0);
    assert.equal((await reg.listOrphaned(new Set(['pod-a']))).length, 1);
  });

  it('a recording finalized while Redis is away is not adopted later', async () => {
    const reg = registry('sfu1');
    await start(reg);
    redis.connected = false;
    await reg.unregister('rec-1');
    redis.connected = true;
    pass(60_000);
    await sweeperOn(reg, ['sfu1'])._runSweep();
    assert.equal((await records()).length, 0);
    await reg._retryReleases();
    assert.equal(await redis.client.get('recording:active:rec-1'), null);
  });

  it('a lapsed lease whose recording is already on record only gets deleted', async () => {
    await start(registry('sfu1'));
    await redis.client.rPush(`recordings:${ARN}`, JSON.stringify({ recordingId: 'rec-1', state: 'completed' }));
    pass(31_000);
    await sweeperOn(registry('sfu1'), ['sfu1'])._runSweep();
    assert.deepEqual((await records()).map((r) => r.state), ['completed']);
    assert.equal(await redis.client.get('recording:active:rec-1'), null);
  });

  it('a late heartbeat does not bring back an adopted record', async () => {
    const live = registry('pod-b');
    await start(live);
    await redis.client.del('recording:active:rec-1');
    await live.heartbeat('rec-1');
    assert.equal(await redis.client.get('recording:active:rec-1'), null);
  });
});
