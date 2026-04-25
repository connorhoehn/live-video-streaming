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
