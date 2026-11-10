/**
 * Unit tests for the zombie-channel sweep in ChannelReaper.
 *
 * Covers AUDIT-STATE-MACHINES-2026-06-13 finding #3:
 * after ChannelRouter.claim() succeeds, if the WHIP client drops before
 * SDP negotiation completes the channel-owner lease heartbeats forever
 * with no producer. runZombieSweep() must detect and release these.
 *
 * Run with: node test/zombie-channel-sweep.test.js
 */

'use strict';

const assert = require('assert');
const ChannelReaper = require('../src/workers/channel-reaper');

// ── helpers ──────────────────────────────────────────────────────────────────

function runTest(name, fn) {
  return (async () => {
    try {
      await fn();
      console.log(`PASS  ${name}`);
      return true;
    } catch (err) {
      console.error(`FAIL  ${name}: ${err && err.message}`);
      if (err && err.stack) console.error(err.stack);
      return false;
    }
  })();
}

/**
 * Build a minimal ChannelRouter stub.
 *
 * @param {Map<string, {claimedAt: number}>} claims  - pre-populated _claims Map
 * @param {string[]} [released]                       - array that receives released ARNs
 */
function makeChannelRouter(claims, released = []) {
  return {
    _claims: claims,
    release: async (arn) => {
      released.push(arn);
      claims.delete(arn); // mirrors real ChannelRouter.release()
    },
  };
}

/**
 * Build a minimal RoomManager stub.
 *
 * @param {Object.<string, {participants: Map}>} rooms
 */
function makeRoomManager(rooms = {}) {
  return {
    getRoom: (arn) => rooms[arn] || null,
  };
}

/** Helper: build a participant with N producers. */
function makeParticipant(producerCount = 0) {
  const producers = new Map();
  for (let i = 0; i < producerCount; i++) {
    producers.set(`prod-${i}`, { kind: 'video' });
  }
  return { producers };
}

/** Minimal channelStore for ChannelReaper._isReady(). */
const STUB_STORE = {
  list: async () => [],
  delete: async () => {},
  redis: { client: { get: async () => null } },
};

// ── Tests ─────────────────────────────────────────────────────────────────────

/**
 * T1: A claim with no producer, aged > zombieTimeoutMs → MUST be released
 * and the counter must increment.
 */
async function testReleasesZombieOldClaim() {
  const now = Date.now();
  const TIMEOUT = 60000;
  // Claim made 2× the timeout ago → should be swept.
  const claims = new Map([['arn:zombie', { claimedAt: now - TIMEOUT * 2 }]]);
  const released = [];
  const channelRouter = makeChannelRouter(claims, released);
  // Room exists but has a participant with ZERO producers.
  const rooms = {
    'arn:zombie': {
      participants: new Map([['pid-1', makeParticipant(0)]]),
    },
  };
  const roomManager = makeRoomManager(rooms);

  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    roomManager,
    zombieTimeoutMs: TIMEOUT,
    now: () => now,
  });
  const delta = await reaper.runZombieSweep();

  assert.strictEqual(delta.released, 1, 'zombie claim should be released');
  assert.strictEqual(delta.skipped, 0);
  assert.deepStrictEqual(released, ['arn:zombie'], 'release() must be called with the zombie ARN');
  assert.strictEqual(reaper.stats.zombiesReleased, 1);
}

/**
 * T2: A claim with no producer, aged < zombieTimeoutMs → must NOT be released.
 */
async function testDoesNotReleaseYoungClaim() {
  const now = Date.now();
  const TIMEOUT = 60000;
  // Claim made only 10s ago — well within grace period.
  const claims = new Map([['arn:new', { claimedAt: now - 10000 }]]);
  const released = [];
  const channelRouter = makeChannelRouter(claims, released);
  const roomManager = makeRoomManager({
    'arn:new': { participants: new Map([['pid-1', makeParticipant(0)]]) },
  });

  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    roomManager,
    zombieTimeoutMs: TIMEOUT,
    now: () => now,
  });
  const delta = await reaper.runZombieSweep();

  assert.strictEqual(delta.released, 0, 'young claim must not be released');
  assert.strictEqual(delta.skipped, 1);
  assert.deepStrictEqual(released, [], 'release() must NOT be called');
}

/**
 * T3: A claim WITH an active producer (participant.producers.size > 0),
 * aged > timeout → must NOT be released.
 */
async function testDoesNotReleaseClaimWithActiveProducer() {
  const now = Date.now();
  const TIMEOUT = 60000;
  const claims = new Map([['arn:live', { claimedAt: now - TIMEOUT * 2 }]]);
  const released = [];
  const channelRouter = makeChannelRouter(claims, released);
  // This room has ONE producer — the WHIP negotiation completed successfully.
  const roomManager = makeRoomManager({
    'arn:live': {
      participants: new Map([['pid-1', makeParticipant(1)]]),
    },
  });

  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    roomManager,
    zombieTimeoutMs: TIMEOUT,
    now: () => now,
  });
  const delta = await reaper.runZombieSweep();

  assert.strictEqual(delta.released, 0, 'live claim must not be released');
  assert.strictEqual(delta.skipped, 1);
  assert.deepStrictEqual(released, [], 'release() must NOT be called for a live channel');
}

/**
 * T4: Two consecutive sweeps are safe (idempotent). After the first sweep
 * releases the zombie, the second sweep finds no claims and does nothing.
 */
async function testIdempotentDoubleSweep() {
  const now = Date.now();
  const TIMEOUT = 60000;
  const claims = new Map([['arn:z', { claimedAt: now - TIMEOUT * 2 }]]);
  const released = [];
  const channelRouter = makeChannelRouter(claims, released);
  const roomManager = makeRoomManager({
    'arn:z': { participants: new Map([['pid-1', makeParticipant(0)]]) },
  });

  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    roomManager,
    zombieTimeoutMs: TIMEOUT,
    now: () => now,
  });

  // First sweep: should release.
  const d1 = await reaper.runZombieSweep();
  assert.strictEqual(d1.released, 1);

  // Second sweep: claim map is now empty (release deleted it), so no-op.
  const d2 = await reaper.runZombieSweep();
  assert.strictEqual(d2.released, 0);
  assert.strictEqual(d2.skipped, 0);
  // release() was only called once across both sweeps.
  assert.strictEqual(released.length, 1, 'release() must only be called once');
}

/**
 * T5: No channelRouter wired → runZombieSweep is a complete no-op.
 * (e.g. dev mode without cluster).
 */
async function testNoOpWithoutChannelRouter() {
  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    // channelRouter deliberately omitted
    roomManager: makeRoomManager({}),
    zombieTimeoutMs: 60000,
  });
  const delta = await reaper.runZombieSweep();
  assert.deepStrictEqual(delta, { released: 0, skipped: 0 });
}

/**
 * T6: channelRouter present but _claims is empty → no-op.
 */
async function testNoOpWithEmptyClaimsMap() {
  const claims = new Map();
  const released = [];
  const channelRouter = makeChannelRouter(claims, released);
  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    roomManager: makeRoomManager({}),
    zombieTimeoutMs: 60000,
  });
  const delta = await reaper.runZombieSweep();
  assert.deepStrictEqual(delta, { released: 0, skipped: 0 });
  assert.deepStrictEqual(released, []);
}

/**
 * T7: Room does not exist (getRoom returns null) AND claim is old → zombie.
 * A non-existent room means no producers by definition.
 */
async function testReleasesZombieWhenRoomAbsent() {
  const now = Date.now();
  const TIMEOUT = 60000;
  const claims = new Map([['arn:no-room', { claimedAt: now - TIMEOUT * 2 }]]);
  const released = [];
  const channelRouter = makeChannelRouter(claims, released);
  // roomManager knows nothing about this arn — getRoom returns null.
  const roomManager = makeRoomManager({});

  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    roomManager,
    zombieTimeoutMs: TIMEOUT,
    now: () => now,
  });
  const delta = await reaper.runZombieSweep();
  assert.strictEqual(delta.released, 1);
  assert.deepStrictEqual(released, ['arn:no-room']);
}

/**
 * T8: roomManager absent (not wired) → _hasActiveProducer fails safe (returns
 * true) so the sweep never releases the claim, avoiding false-positive reaps.
 */
async function testFailsSafeWithoutRoomManager() {
  const now = Date.now();
  const TIMEOUT = 60000;
  const claims = new Map([['arn:x', { claimedAt: now - TIMEOUT * 2 }]]);
  const released = [];
  const channelRouter = makeChannelRouter(claims, released);

  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    // roomManager deliberately omitted → _hasActiveProducer returns true
    zombieTimeoutMs: TIMEOUT,
    now: () => now,
  });
  const delta = await reaper.runZombieSweep();

  assert.strictEqual(delta.released, 0, 'must not release without roomManager (fail-safe)');
  assert.strictEqual(delta.skipped, 1);
  assert.deepStrictEqual(released, []);
}

/**
 * T9: Mix of zombie and live claims → only zombies released.
 */
async function testMixedClaimsOnlyZombieReleased() {
  const now = Date.now();
  const TIMEOUT = 60000;
  const claims = new Map([
    ['arn:zombie', { claimedAt: now - TIMEOUT * 2 }], // old, no producer
    ['arn:live',   { claimedAt: now - TIMEOUT * 2 }], // old, but has producer
    ['arn:young',  { claimedAt: now - 5000 }],         // young, no producer
  ]);
  const released = [];
  const channelRouter = makeChannelRouter(claims, released);
  const roomManager = makeRoomManager({
    'arn:zombie': { participants: new Map([['p1', makeParticipant(0)]]) },
    'arn:live':   { participants: new Map([['p1', makeParticipant(2)]]) },
    'arn:young':  { participants: new Map([['p1', makeParticipant(0)]]) },
  });

  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    roomManager,
    zombieTimeoutMs: TIMEOUT,
    now: () => now,
  });
  const delta = await reaper.runZombieSweep();

  assert.strictEqual(delta.released, 1, 'only the zombie should be released');
  assert.strictEqual(delta.skipped, 2, 'live and young should be skipped');
  assert.deepStrictEqual(released, ['arn:zombie']);
}

/**
 * T10: The zombie timer runs on every pod: armed at construction when a
 * channelRouter is wired, independent of singleton leadership (start/stop),
 * and cleared only by shutdown(). Never armed without a channelRouter.
 */
async function testZombieTimerArmedOnlyWithRouter() {
  const claims = new Map();
  const channelRouter = makeChannelRouter(claims);
  const reaper1 = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter,
    roomManager: makeRoomManager({}),
    zombieSweepIntervalMs: 60000,
    zombieTimeoutMs: 60000,
  });
  assert.ok(reaper1._zombieTimer, 'zombie timer armed without leadership');
  assert.strictEqual(reaper1.timer, null, 'ghost tick waits for leadership');
  reaper1.start();
  assert.ok(reaper1.timer, 'main timer should be armed');
  await reaper1.stop();
  assert.strictEqual(reaper1.timer, null);
  assert.ok(reaper1._zombieTimer, 'losing leadership must not stop this pod sweeping its own claims');
  await reaper1.shutdown();
  assert.strictEqual(reaper1._zombieTimer, null);

  // Without channelRouter: only the main timer.
  const reaper2 = new ChannelReaper({
    channelStore: STUB_STORE,
    zombieSweepIntervalMs: 60000,
  });
  reaper2.start();
  assert.ok(reaper2.timer, 'main timer should be armed');
  assert.strictEqual(reaper2._zombieTimer, null, 'zombie timer must NOT be armed without channelRouter');
  await reaper2.shutdown();
}

/**
 * T11: A pod that never wins the reaper election still releases its own
 * zombie claims.
 */
async function testNonLeaderPodSweepsItsOwnClaims() {
  const claims = new Map([['arn:zombie-on-follower', { claimedAt: Date.now() - 120000 }]]);
  const released = [];
  const reaper = new ChannelReaper({
    channelStore: STUB_STORE,
    channelRouter: makeChannelRouter(claims, released),
    roomManager: makeRoomManager({}),
    zombieSweepIntervalMs: 10,
    zombieTimeoutMs: 60000,
  });
  // start() is never called: this pod is not the singleton leader.
  try {
    const deadline = Date.now() + 1000;
    while (released.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepStrictEqual(released, ['arn:zombie-on-follower']);
  } finally {
    await reaper.shutdown();
  }
}

// ── Runner ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== zombie-channel-sweep ===');
  const results = await Promise.all([
    runTest('releases zombie claim (old + no producer)', testReleasesZombieOldClaim),
    runTest('does not release young claim', testDoesNotReleaseYoungClaim),
    runTest('does not release claim with active producer', testDoesNotReleaseClaimWithActiveProducer),
    runTest('idempotent: double sweep is safe', testIdempotentDoubleSweep),
    runTest('no-op without channelRouter', testNoOpWithoutChannelRouter),
    runTest('no-op with empty claims map', testNoOpWithEmptyClaimsMap),
    runTest('releases zombie when room absent (no room = no producers)', testReleasesZombieWhenRoomAbsent),
    runTest('fails safe without roomManager (no false-positive reaps)', testFailsSafeWithoutRoomManager),
    runTest('mixed claims: only zombie released', testMixedClaimsOnlyZombieReleased),
    runTest('zombie timer runs on every pod, only when channelRouter is wired', testZombieTimerArmedOnlyWithRouter),
    runTest('a non-leader pod sweeps its own zombie claims', testNonLeaderPodSweepsItsOwnClaims),
  ]);
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => { console.error('crashed:', err); process.exit(2); });
