'use strict';

/**
 * Unit tests for src/managers/ProducerReaper.js — the heartbeat backstop
 * that force-closes WHIP transports stuck in ICE/DTLS dead states beyond
 * the _attachAutoCleanup grace timer.
 *
 * The reaper exists for the "ghost producer" bug: a force-quit browser
 * tab can leave a mediasoup transport in 'disconnected' state for tens
 * of seconds before observer.close fires, during which new WHEP joiners
 * get subscribed to the dead producer and render an empty tile.
 *
 * Each test drives reaper.tick(nowMs) directly with an injectable clock
 * so we don't depend on setInterval — keeps the suite fast and
 * deterministic.
 *
 * Run with: node test/producer-reaper.test.js
 */

const assert = require('assert');
const ProducerReaper = require('../src/managers/ProducerReaper');

function runTest(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// Minimal stand-in for a TransportManager transports Map entry. The reaper
// reads iceState / dtlsState off the inner transport and calls close().
function makeTransport(id, { iceState = 'connected', dtlsState = 'connected' } = {}) {
  return {
    id,
    iceState,
    dtlsState,
    closeCalls: 0,
    close() { this.closeCalls += 1; },
  };
}

function makeEntry(transport, { type = 'producer' } = {}) {
  return { transport, type, createdAt: new Date(), roomId: 'r1', participantId: 'p1' };
}

// ── Tests ────────────────────────────────────────────────────────────────

function testHealthyTransportNeverReaped() {
  const transports = new Map();
  const t = makeTransport('t-healthy', { iceState: 'connected', dtlsState: 'connected' });
  transports.set(t.id, makeEntry(t));

  const reaper = new ProducerReaper({ transports, tickIntervalMs: 5000, stuckForMs: 10000 });
  // Many ticks across a long timespan — healthy never reaped.
  for (let now = 0; now < 60000; now += 5000) reaper.tick(now);
  assert.strictEqual(t.closeCalls, 0, 'healthy transport must never be closed');
}

function testDisconnectedReapedAfterStuckWindow() {
  const transports = new Map();
  const t = makeTransport('t-dead', { iceState: 'disconnected', dtlsState: 'connected' });
  transports.set(t.id, makeEntry(t));

  const reaper = new ProducerReaper({ transports, tickIntervalMs: 5000, stuckForMs: 10000 });
  // Tick 1: marks suspect at t=0, no close yet.
  reaper.tick(0);
  assert.strictEqual(t.closeCalls, 0, 'should not close on first sighting');
  // Tick 2 at t=5000 — still under stuckForMs (10000) — no close.
  reaper.tick(5000);
  assert.strictEqual(t.closeCalls, 0, 'should not close before stuck window');
  // Tick 3 at t=10500 — stuck for 10500ms, ≥ threshold → reap.
  reaper.tick(10500);
  assert.strictEqual(t.closeCalls, 1, 'should reap once stuck window crossed');
}

function testDtlsFailedReapedAfterStuckWindow() {
  const transports = new Map();
  const t = makeTransport('t-dtls', { iceState: 'connected', dtlsState: 'failed' });
  transports.set(t.id, makeEntry(t));

  const reaper = new ProducerReaper({ transports, tickIntervalMs: 5000, stuckForMs: 10000 });
  reaper.tick(0);
  assert.strictEqual(t.closeCalls, 0);
  reaper.tick(11000);
  assert.strictEqual(t.closeCalls, 1, 'dtls=failed stuck past window should reap');
}

function testRecoveryClearsSuspect() {
  // Transport blips to disconnected then recovers — must NOT be reaped
  // even if subsequent ticks pass the threshold from the original mark.
  const transports = new Map();
  const t = makeTransport('t-blip', { iceState: 'disconnected', dtlsState: 'connected' });
  transports.set(t.id, makeEntry(t));

  const reaper = new ProducerReaper({ transports, tickIntervalMs: 5000, stuckForMs: 10000 });
  reaper.tick(0);                                  // mark suspect
  t.iceState = 'connected';                        // recovered
  reaper.tick(5000);                               // suspect cleared
  // Even if it goes bad again later, the clock restarts — should NOT
  // reap based on the ORIGINAL t=0 mark.
  t.iceState = 'disconnected';
  reaper.tick(11000);                              // re-mark suspect at t=11000
  assert.strictEqual(t.closeCalls, 0, 'recovery should clear the suspect clock');
  reaper.tick(22000);                              // stuck for 11000ms from re-mark
  assert.strictEqual(t.closeCalls, 1, 'reap on the second window, not the first');
}

function testHandshakeInProgressNotReaped() {
  // 'new' and 'checking' are mid-handshake — must not be reaped even if
  // they sit for a long time. iceConsentTimeout in mediasoup is what
  // transitions them to 'disconnected' if they never connect.
  const transports = new Map();
  const t = makeTransport('t-handshake', { iceState: 'checking', dtlsState: 'connecting' });
  transports.set(t.id, makeEntry(t));

  const reaper = new ProducerReaper({ transports, tickIntervalMs: 5000, stuckForMs: 10000 });
  for (let now = 0; now < 60000; now += 5000) reaper.tick(now);
  assert.strictEqual(t.closeCalls, 0, 'in-flight handshake must not be reaped');
}

function testMultipleTransportsIndependent() {
  // Healthy + dead in the same Map — only the dead one gets reaped.
  const transports = new Map();
  const healthy = makeTransport('t-ok',   { iceState: 'connected', dtlsState: 'connected' });
  const dead    = makeTransport('t-dead', { iceState: 'disconnected', dtlsState: 'connected' });
  transports.set(healthy.id, makeEntry(healthy));
  transports.set(dead.id, makeEntry(dead));

  const reaper = new ProducerReaper({ transports, tickIntervalMs: 5000, stuckForMs: 10000 });
  reaper.tick(0);
  reaper.tick(15000);
  assert.strictEqual(healthy.closeCalls, 0, 'healthy transport untouched');
  assert.strictEqual(dead.closeCalls, 1, 'dead transport reaped');
}

function testTickReturnsCounts() {
  const transports = new Map();
  const dead = makeTransport('t-d', { iceState: 'disconnected', dtlsState: 'connected' });
  const ok   = makeTransport('t-o', { iceState: 'connected',    dtlsState: 'connected' });
  transports.set(dead.id, makeEntry(dead));
  transports.set(ok.id, makeEntry(ok));

  const reaper = new ProducerReaper({ transports, tickIntervalMs: 5000, stuckForMs: 10000 });
  const r1 = reaper.tick(0);
  assert.strictEqual(r1.inspected, 2);
  assert.strictEqual(r1.suspects, 1);
  assert.strictEqual(r1.reaped, 0);
  const r2 = reaper.tick(11000);
  assert.strictEqual(r2.reaped, 1, 'second tick reaps the stuck one');
}

function testCloseThrowIsSwallowed() {
  // If transport.close() throws (already-closed race), the reaper must
  // continue and still drop the suspect entry — otherwise we'd loop
  // forever on the same id.
  const transports = new Map();
  const t = makeTransport('t-throw', { iceState: 'disconnected', dtlsState: 'connected' });
  t.close = function () { this.closeCalls += 1; throw new Error('already-closed'); };
  transports.set(t.id, makeEntry(t));

  const reaper = new ProducerReaper({ transports, tickIntervalMs: 5000, stuckForMs: 10000 });
  reaper.tick(0);
  reaper.tick(11000);
  // Even though close() threw, we should have called it exactly once and
  // not crashed the tick.
  assert.strictEqual(t.closeCalls, 1, 'close() called even though it throws');
}

function testStartStopIdempotent() {
  const transports = new Map();
  const reaper = new ProducerReaper({ transports, tickIntervalMs: 1000, stuckForMs: 5000 });
  reaper.start();
  reaper.start(); // no-op
  assert.strictEqual(reaper.running, true);
  reaper.stop();
  reaper.stop(); // no-op
  assert.strictEqual(reaper.running, false);
}

function testRejectsBadConstructorArgs() {
  assert.throws(() => new ProducerReaper({}), /transports Map/);
  assert.throws(() => new ProducerReaper({ transports: null }), /transports Map/);
}

function main() {
  console.log('\n=== producer reaper (ghost-producer backstop) ===');
  const results = [];
  results.push(runTest('healthy transport never reaped',              testHealthyTransportNeverReaped));
  results.push(runTest('disconnected reaped after stuck window',      testDisconnectedReapedAfterStuckWindow));
  results.push(runTest('dtls=failed reaped after stuck window',       testDtlsFailedReapedAfterStuckWindow));
  results.push(runTest('recovery clears the suspect clock',           testRecoveryClearsSuspect));
  results.push(runTest('in-flight handshake (new/checking) not reaped', testHandshakeInProgressNotReaped));
  results.push(runTest('healthy + dead are independent',              testMultipleTransportsIndependent));
  results.push(runTest('tick() returns inspected/suspects/reaped',    testTickReturnsCounts));
  results.push(runTest('close() throwing is swallowed',               testCloseThrowIsSwallowed));
  results.push(runTest('start()/stop() are idempotent',               testStartStopIdempotent));
  results.push(runTest('constructor rejects bad args',                testRejectsBadConstructorArgs));

  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main();
