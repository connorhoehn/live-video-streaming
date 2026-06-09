// test/cluster/strategy-room-affine.test.js
//
// Unit tests for the room-affine placement strategy.

'use strict';

const assert = require('assert');
const path = require('path');

const modPath = path.resolve(__dirname, '..', '..', 'src', 'cluster', 'strategies', 'room-affine.js');
delete require.cache[require.resolve(modPath)];
const buildRoomAffine = require(modPath);
const { ownerString, parseOwner } = buildRoomAffine;

function fakeStore(map) {
  return {
    async read(key) { return map.get(key) || null; },
  };
}

function aliveMembership(ids) {
  const m = new Map();
  for (const id of ids) m.set(id, { status: 'ALIVE' });
  return m;
}

async function run() {
  const tests = [];
  const t = (name, fn) => tests.push({ name, fn });

  t('ownerString / parseOwner round-trip', () => {
    const s = ownerString('sfu-0', 'arn:local:ivs:channel/abc');
    const p = parseOwner({ owner: s, expiresAt: Date.now() + 30000 });
    assert.strictEqual(p.nodeId, 'sfu-0');
    assert.strictEqual(p.roomId, 'arn:local:ivs:channel/abc');
  });

  t('parseOwner handles colons in roomId (uses | separator)', () => {
    const s = ownerString('sfu-0', 'arn:room:with:colons');
    const p = parseOwner({ owner: s, expiresAt: Date.now() + 30000 });
    assert.strictEqual(p.roomId, 'arn:room:with:colons');
  });

  t('parseOwner returns null on malformed value', () => {
    assert.strictEqual(parseOwner(null), null);
    assert.strictEqual(parseOwner({}), null);
    assert.strictEqual(parseOwner({ owner: 'no-separator' }), null);
  });

  t('pick: no owner → null with reason no-owner', async () => {
    const strat = buildRoomAffine({ roomLeaseStore: fakeStore(new Map()) });
    const r = await strat.pick({ arn: 'arn:1', selfNodeId: 'sfu-0', membership: aliveMembership(['sfu-0']) });
    assert.strictEqual(r.redirect, null);
    assert.strictEqual(r.reason, 'no-owner');
  });

  t('pick: self-owns → null with reason self-is-owner', async () => {
    const map = new Map([['arn:1', { owner: ownerString('sfu-0', 'arn:1'), expiresAt: Date.now() + 30000 }]]);
    const strat = buildRoomAffine({ roomLeaseStore: fakeStore(map) });
    const r = await strat.pick({ arn: 'arn:1', selfNodeId: 'sfu-0', membership: aliveMembership(['sfu-0']) });
    assert.strictEqual(r.redirect, null);
    assert.strictEqual(r.reason, 'self-is-owner');
  });

  t('pick: peer-owns, peer ALIVE → redirect to peer', async () => {
    const map = new Map([['arn:1', { owner: ownerString('sfu-2', 'arn:1'), expiresAt: Date.now() + 30000 }]]);
    const strat = buildRoomAffine({ roomLeaseStore: fakeStore(map) });
    const r = await strat.pick({ arn: 'arn:1', selfNodeId: 'sfu-0', membership: aliveMembership(['sfu-0', 'sfu-2']) });
    assert.strictEqual(r.redirect, 'sfu-2');
    assert.strictEqual(r.reason, 'room_affine');
  });

  t('pick: peer-owns but DEAD → null with reason owner-not-alive', async () => {
    const map = new Map([['arn:1', { owner: ownerString('sfu-2', 'arn:1'), expiresAt: Date.now() + 30000 }]]);
    const strat = buildRoomAffine({ roomLeaseStore: fakeStore(map) });
    const membership = new Map([['sfu-0', { status: 'ALIVE' }], ['sfu-2', { status: 'DEAD' }]]);
    const r = await strat.pick({ arn: 'arn:1', selfNodeId: 'sfu-0', membership });
    assert.strictEqual(r.redirect, null);
    assert.strictEqual(r.reason, 'owner-not-alive');
  });

  t('pick: peer-owns but absent from membership → null', async () => {
    const map = new Map([['arn:1', { owner: ownerString('ghost', 'arn:1'), expiresAt: Date.now() + 30000 }]]);
    const strat = buildRoomAffine({ roomLeaseStore: fakeStore(map) });
    const r = await strat.pick({ arn: 'arn:1', selfNodeId: 'sfu-0', membership: aliveMembership(['sfu-0']) });
    assert.strictEqual(r.redirect, null);
    assert.strictEqual(r.reason, 'owner-not-in-membership');
  });

  t('pick: lease expired in the past → null with reason lease-expired', async () => {
    const map = new Map([['arn:1', { owner: ownerString('sfu-2', 'arn:1'), expiresAt: Date.now() - 5000 }]]);
    const strat = buildRoomAffine({ roomLeaseStore: fakeStore(map) });
    const r = await strat.pick({ arn: 'arn:1', selfNodeId: 'sfu-0', membership: aliveMembership(['sfu-0', 'sfu-2']) });
    assert.strictEqual(r.redirect, null);
    assert.strictEqual(r.reason, 'lease-expired');
  });

  t('pick: store.read throws → null with reason lease-read-failed (no propagation)', async () => {
    const badStore = { async read() { throw new Error('redis-down'); } };
    const strat = buildRoomAffine({ roomLeaseStore: badStore });
    const r = await strat.pick({ arn: 'arn:1', selfNodeId: 'sfu-0', membership: aliveMembership(['sfu-0']) });
    assert.strictEqual(r.redirect, null);
    assert.strictEqual(r.reason, 'lease-read-failed');
  });

  t('throws if roomLeaseStore not provided at build', () => {
    assert.throws(() => buildRoomAffine({}), /roomLeaseStore/);
    assert.throws(() => buildRoomAffine({ roomLeaseStore: {} }), /roomLeaseStore/);
  });

  let pass = 0, fail = 0;
  for (const test of tests) {
    try {
      const res = test.fn();
      if (res && typeof res.then === 'function') await res;
      pass++;
      console.log(`  ✓ ${test.name}`);
    } catch (e) {
      fail++;
      console.error(`  ✗ ${test.name}`);
      console.error(`    ${e.message}`);
    }
  }
  console.log(`\n${pass}/${tests.length} passed`);
  if (fail > 0) process.exit(1);
}

run().catch((e) => { console.error(e); process.exit(1); });
