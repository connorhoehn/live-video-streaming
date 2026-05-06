/**
 * Unit tests for the cluster coordination façade.
 *
 * The façade is the single seam between the app and whatever cluster-state
 * backend (Redis today, distributed-core later) is in use. These tests pin
 * the contract:
 *   - membership reads delegate to redisMesh
 *   - channel-ownership / recording-owner / cleanup methods throw a
 *     well-typed error when their backend isn't wired yet
 *   - when the backend IS wired, calls pass through unchanged
 *
 * These run without a live cluster or Redis (mocks only).
 */

const assert = require('assert');
const buildCoordination = require('../src/cluster/coordination');

function mockRedisMesh(nodes) {
  return {
    connected: true,
    async getActiveNodes() { return nodes.slice(); }
  };
}

async function run() {
  // ── Membership ────────────────────────────────────────────────────────────
  console.log('  Membership – empty deps yields empty list, never throws');
  const c0 = buildCoordination({});
  assert.deepStrictEqual(await c0.getMembers(), []);
  assert.strictEqual(await c0.getMember('any'), null);
  assert.strictEqual(c0.isConnected(), false);

  console.log('  Membership – getMembers delegates to redisMesh.getActiveNodes');
  const nodes = [
    { id: 'n1', host: 'h1', port: 1, status: 'active', lastSeen: '', rooms: 0, participants: 0 },
    { id: 'n2', host: 'h2', port: 2, status: 'active', lastSeen: '', rooms: 0, participants: 0 }
  ];
  const c1 = buildCoordination({ redisMesh: mockRedisMesh(nodes) });
  assert.strictEqual(c1.isConnected(), true);
  assert.strictEqual((await c1.getMembers()).length, 2);
  assert.strictEqual((await c1.getMember('n2')).host, 'h2');
  assert.strictEqual(await c1.getMember('bogus'), null);
  assert.strictEqual(await c1.getMember(null), null);

  console.log('  Membership – disconnected redisMesh returns []');
  const c2 = buildCoordination({ redisMesh: { connected: false, getActiveNodes: async () => { throw new Error('should not be called'); } } });
  assert.deepStrictEqual(await c2.getMembers(), []);

  // ── Channel ownership – not wired yet ────────────────────────────────────
  console.log('  Channel ownership – throws NotWiredError when service missing');
  for (const m of ['claimChannel', 'releaseChannel', 'routeChannel', 'refreshChannel']) {
    let err;
    try { await c1[m]('arn:x'); } catch (e) { err = e; }
    assert.ok(err, `${m} should have thrown`);
    assert.strictEqual(err.code, 'COORDINATION_NOT_WIRED');
  }

  console.log('  Channel ownership – delegates when channelOwnership service present');
  const calls = [];
  const ownership = {
    claim: (a) => { calls.push(['claim', a]); return Promise.resolve({ ok: true }); },
    release: (a) => { calls.push(['release', a]); return Promise.resolve({ ok: true }); },
    resolve: (a) => { calls.push(['resolve', a]); return Promise.resolve({ nodeId: 'n1' }); },
    refresh: (a) => { calls.push(['refresh', a]); return Promise.resolve({ ok: true }); }
  };
  const c3 = buildCoordination({ redisMesh: mockRedisMesh([]), channelOwnership: ownership });
  await c3.claimChannel('arn:a');
  await c3.releaseChannel('arn:b');
  await c3.routeChannel('arn:c');
  await c3.refreshChannel('arn:d');
  assert.deepStrictEqual(calls, [
    ['claim', 'arn:a'],
    ['release', 'arn:b'],
    ['resolve', 'arn:c'],
    ['refresh', 'arn:d']
  ]);

  // ── Recording owner ──────────────────────────────────────────────────────
  console.log('  Recording owner – throws when not wired, delegates when wired');
  let err;
  try { await c1.findRecordingOwner('arnSafe', '/p'); } catch (e) { err = e; }
  assert.strictEqual(err.code, 'COORDINATION_NOT_WIRED');

  const c4 = buildCoordination({
    findRecordingOwner: (a, p) => Promise.resolve({ a, p })
  });
  assert.deepStrictEqual(await c4.findRecordingOwner('a1', '/r'), { a: 'a1', p: '/r' });

  // ── Cleanup ──────────────────────────────────────────────────────────────
  console.log('  Cleanup – throws on each method when not wired');
  for (const m of ['dryRun', 'pruneNodes', 'pruneRecordings']) {
    let e;
    try { await c1.cleanup[m](); } catch (caught) { e = caught; }
    assert.ok(e, `cleanup.${m} should throw`);
    assert.strictEqual(e.code, 'COORDINATION_NOT_WIRED');
  }

  console.log('  Cleanup – delegates when present');
  const c5 = buildCoordination({
    cleanup: {
      dryRun: () => Promise.resolve('dry'),
      pruneNodes: (o) => Promise.resolve(['nodes', o]),
      pruneRecordings: (o) => Promise.resolve(['recs', o])
    }
  });
  assert.strictEqual(await c5.cleanup.dryRun(), 'dry');
  assert.deepStrictEqual(await c5.cleanup.pruneNodes({ x: 1 }), ['nodes', { x: 1 }]);
  assert.deepStrictEqual(await c5.cleanup.pruneRecordings({ y: 2 }), ['recs', { y: 2 }]);

  // ── ClusterAdapter preference ────────────────────────────────────────────
  console.log('  Membership – prefers _clusterAdapter over redisMesh when started');
  const adapterNodes = [{ id: 'adapter-1', host: 'a1', port: 3001 }];
  const redisNodes = [{ id: 'redis-1', host: 'r1', port: 3002 }];
  const c6 = buildCoordination({
    redisMesh: mockRedisMesh(redisNodes),
    _clusterAdapter: {
      _started: true,
      getAliveNodes: async () => adapterNodes
    }
  });
  const members = await c6.getMembers();
  assert.strictEqual(members.length, 1);
  assert.strictEqual(members[0].id, 'adapter-1');

  console.log('  Membership – falls back to redisMesh when adapter not started');
  const c7 = buildCoordination({
    redisMesh: mockRedisMesh(redisNodes),
    _clusterAdapter: {
      _started: false,
      getAliveNodes: async () => { throw new Error('should not be called'); }
    }
  });
  const fallbackMembers = await c7.getMembers();
  assert.strictEqual(fallbackMembers.length, 1);
  assert.strictEqual(fallbackMembers[0].id, 'redis-1');

  // ── Epoch fencing ────────────────────────────────────────────────────────
  console.log('  Epoch – currentEpoch throws when not wired');
  let epochErr;
  try { await c1.currentEpoch('arn:x'); } catch (e) { epochErr = e; }
  assert.strictEqual(epochErr.code, 'COORDINATION_NOT_WIRED');

  console.log('  Epoch – validateEpoch throws when not wired');
  let validateErr;
  try { await c1.validateEpoch('arn:x', 1); } catch (e) { validateErr = e; }
  assert.strictEqual(validateErr.code, 'COORDINATION_NOT_WIRED');

  console.log('  Epoch – delegates when channelOwnership has epoch methods');
  const epochCalls = [];
  const ownershipWithEpoch = {
    ...ownership,
    currentEpoch: (a) => { epochCalls.push(['current', a]); return Promise.resolve(42); },
    validateEpoch: (a, e) => { epochCalls.push(['validate', a, e]); return Promise.resolve(true); }
  };
  const c8 = buildCoordination({ channelOwnership: ownershipWithEpoch });
  const epoch = await c8.currentEpoch('arn:e');
  assert.strictEqual(epoch, 42);
  const valid = await c8.validateEpoch('arn:e', 42);
  assert.strictEqual(valid, true);
  assert.deepStrictEqual(epochCalls, [
    ['current', 'arn:e'],
    ['validate', 'arn:e', 42]
  ]);

  // ── Distributed locks ────────────────────────────────────────────────────
  console.log('  Lock – isAvailable returns false when adapter not present');
  assert.strictEqual(c1.lock.isAvailable(), false);

  console.log('  Lock – isAvailable returns false when adapter not started');
  const c9 = buildCoordination({
    _clusterAdapter: { _started: false }
  });
  assert.strictEqual(c9.lock.isAvailable(), false);

  console.log('  Lock – isAvailable returns true when adapter started and has lock');
  const mockLock = {
    acquire: () => Promise.resolve({ id: 'lock1' }),
    tryAcquire: () => Promise.resolve({ id: 'lock2' }),
    release: () => Promise.resolve(),
    extend: () => Promise.resolve()
  };
  const c10 = buildCoordination({
    _clusterAdapter: {
      _started: true,
      _cluster: { lock: mockLock }
    }
  });
  assert.strictEqual(c10.lock.isAvailable(), true);

  console.log('  Lock – acquire throws NotWiredError when adapter not started');
  let lockErr;
  try { await c9.lock.acquire('res:1'); } catch (e) { lockErr = e; }
  assert.strictEqual(lockErr.code, 'COORDINATION_NOT_WIRED');

  console.log('  Lock – tryAcquire throws NotWiredError when adapter not started');
  let tryErr;
  try { await c9.lock.tryAcquire('res:2'); } catch (e) { tryErr = e; }
  assert.strictEqual(tryErr.code, 'COORDINATION_NOT_WIRED');

  console.log('  Lock – release throws NotWiredError when adapter not started');
  let releaseErr;
  try { await c9.lock.release({ id: 'x' }); } catch (e) { releaseErr = e; }
  assert.strictEqual(releaseErr.code, 'COORDINATION_NOT_WIRED');

  console.log('  Lock – extend throws NotWiredError when adapter not started');
  let extendErr;
  try { await c9.lock.extend({ id: 'x' }, 5000); } catch (e) { extendErr = e; }
  assert.strictEqual(extendErr.code, 'COORDINATION_NOT_WIRED');

  console.log('  Lock – delegates to cluster.lock when available');
  const lockCalls = [];
  const trackedLock = {
    acquire: (id, opts) => { lockCalls.push(['acquire', id, opts]); return Promise.resolve({ id: 'h1' }); },
    tryAcquire: (id, opts) => { lockCalls.push(['tryAcquire', id, opts]); return Promise.resolve({ id: 'h2' }); },
    release: (h) => { lockCalls.push(['release', h]); return Promise.resolve(); },
    extend: (h, ms) => { lockCalls.push(['extend', h, ms]); return Promise.resolve(); }
  };
  const c11 = buildCoordination({
    _clusterAdapter: {
      _started: true,
      _cluster: { lock: trackedLock }
    }
  });
  const h1 = await c11.lock.acquire('res:a', { ttlMs: 1000 });
  assert.deepStrictEqual(h1, { id: 'h1' });
  const h2 = await c11.lock.tryAcquire('res:b', { ttlMs: 2000 });
  assert.deepStrictEqual(h2, { id: 'h2' });
  await c11.lock.release({ id: 'h1' });
  await c11.lock.extend({ id: 'h2' }, 3000);
  assert.deepStrictEqual(lockCalls, [
    ['acquire', 'res:a', { ttlMs: 1000 }],
    ['tryAcquire', 'res:b', { ttlMs: 2000 }],
    ['release', { id: 'h1' }],
    ['extend', { id: 'h2' }, 3000]
  ]);

  // ── Phase 2: _channelOwnershipRouter delegation ──────────────────────────
  console.log('  Phase 2 – _channelOwnershipRouter delegates claim/release/resolve/refresh');
  const routerCalls = [];
  const channelOwnershipRouter = {
    claim:   (a)    => { routerCalls.push(['claim', a]);         return Promise.resolve({ ok: true }); },
    release: (a)    => { routerCalls.push(['release', a]);       return Promise.resolve({ ok: true }); },
    resolve: (a)    => { routerCalls.push(['resolve', a]);       return Promise.resolve({ nodeId: 'r1' }); },
    refresh: (a)    => { routerCalls.push(['refresh', a]);       return Promise.resolve({ ok: true }); },
    currentEpoch:  (a)    => { routerCalls.push(['current', a]);         return Promise.resolve(7); },
    validateEpoch: (a, e) => { routerCalls.push(['validate', a, e]);     return Promise.resolve(true); },
  };
  const cRouter = buildCoordination({ _channelOwnershipRouter: channelOwnershipRouter });
  await cRouter.claimChannel('arn:r1');
  await cRouter.releaseChannel('arn:r2');
  await cRouter.routeChannel('arn:r3');
  await cRouter.refreshChannel('arn:r4');
  assert.deepStrictEqual(routerCalls, [
    ['claim',   'arn:r1'],
    ['release', 'arn:r2'],
    ['resolve', 'arn:r3'],
    ['refresh', 'arn:r4'],
  ]);

  console.log('  Phase 2 – _channelOwnershipRouter delegates currentEpoch/validateEpoch');
  const epoch2 = await cRouter.currentEpoch('arn:r5');
  assert.strictEqual(epoch2, 7);
  const valid2 = await cRouter.validateEpoch('arn:r5', 7);
  assert.strictEqual(valid2, true);
  assert.deepStrictEqual(routerCalls.slice(4), [
    ['current',  'arn:r5'],
    ['validate', 'arn:r5', 7],
  ]);

  console.log('  Phase 2 – _channelOwnershipRouter takes precedence over channelOwnership');
  const legacyCalls = [];
  const legacyOwnership = {
    claim:   (a) => { legacyCalls.push(a); return Promise.resolve({ ok: true }); },
    release: (a) => { legacyCalls.push(a); return Promise.resolve({ ok: true }); },
    resolve: (a) => { legacyCalls.push(a); return Promise.resolve({ nodeId: 'legacy' }); },
    refresh: (a) => { legacyCalls.push(a); return Promise.resolve({ ok: true }); },
  };
  const cBoth = buildCoordination({
    _channelOwnershipRouter: channelOwnershipRouter,
    channelOwnership: legacyOwnership,
  });
  const beforeLen = routerCalls.length;
  await cBoth.claimChannel('arn:both');
  assert.strictEqual(routerCalls.length, beforeLen + 1, 'router should receive the call');
  assert.strictEqual(legacyCalls.length, 0, 'legacy channelOwnership must not be called');

  // ── Error class export ───────────────────────────────────────────────────
  console.log('  NotWiredError – exported on factory');
  assert.strictEqual(typeof buildCoordination.NotWiredError, 'function');
  const ne = new buildCoordination.NotWiredError('foo', 'bar');
  assert.strictEqual(ne.code, 'COORDINATION_NOT_WIRED');
  assert.strictEqual(ne.requiredService, 'bar');

  console.log('  [PASS] coordination façade tests');
}

run().then(
  () => { console.log('\n========================================\nResults: 1/1 passed\n========================================'); },
  (err) => { console.error('FAIL:', err); process.exit(1); }
);
