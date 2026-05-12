/**
 * Unit tests for _attachAutoCleanup() in src/managers/TransportManager.js.
 *
 * Validates the resource-leak fix: when a peer disappears (browser refresh,
 * network drop) the SFU must auto-close the transport so the producer's
 * observer.once('close') chain in src/api/channels/whip.js fires —
 * releasing room participant, source-producer registry claim, recording
 * session, thumbnail process, and emitting producer.removed.
 *
 * Exercised state machine:
 *   - icestatechange 'closed'           → close immediately
 *   - icestatechange 'disconnected'     → arm grace timer
 *   - grace timer expires               → close
 *   - 'disconnected' → 'connected'     → cancel grace timer
 *   - dtlsstatechange 'failed'/'closed' → close immediately
 *   - external transport close          → cancel any pending grace timer
 *
 * Run with: node test/transport-auto-cleanup.test.js
 */

'use strict';

const assert = require('assert');

// Set short grace BEFORE requiring the module — the constant is captured
// at require-time from the env var.
process.env.ICE_DISCONNECT_GRACE_MS = '100';

const { _attachAutoCleanup } = require('../src/managers/TransportManager');

async function runTest(name, fn) {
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

// Mock that mirrors mediasoup's WebRtcTransport surface we depend on:
// .on(event, handler), .observer.once(event, handler), .close(), .id.
function makeMockTransport() {
  const listeners = new Map(); // event -> Set<handler>
  const observerListeners = new Map();
  let closed = false;
  const t = {
    id: `t-${Math.random().toString(36).slice(2, 9)}`,
    closeCalls: 0,
    close() {
      if (closed) return;
      closed = true;
      this.closeCalls += 1;
      // mediasoup fires observer.once('close') when transport.close() is called
      const set = observerListeners.get('close');
      if (set) for (const h of set) h();
    },
    on(event, handler) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(handler);
    },
    observer: {
      once(event, handler) {
        let set = observerListeners.get(event);
        if (!set) { set = new Set(); observerListeners.set(event, set); }
        set.add(handler);
      },
    },
    // Test helper: fire a state-change event
    _fire(event, state) {
      const set = listeners.get(event);
      if (set) for (const h of set) h(state);
    },
    get _closed() { return closed; },
  };
  return t;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Tests ────────────────────────────────────────────────────────────────

async function testIceClosedClosesImmediately() {
  const t = makeMockTransport();
  _attachAutoCleanup(t);
  t._fire('icestatechange', 'closed');
  assert.strictEqual(t.closeCalls, 1, 'should close immediately on icestate=closed');
}

async function testDtlsFailedClosesImmediately() {
  const t = makeMockTransport();
  _attachAutoCleanup(t);
  t._fire('dtlsstatechange', 'failed');
  assert.strictEqual(t.closeCalls, 1, 'should close immediately on dtls=failed');
}

async function testDtlsClosedClosesImmediately() {
  const t = makeMockTransport();
  _attachAutoCleanup(t);
  t._fire('dtlsstatechange', 'closed');
  assert.strictEqual(t.closeCalls, 1, 'should close immediately on dtls=closed');
}

async function testIceDisconnectGraceExpires() {
  const t = makeMockTransport();
  _attachAutoCleanup(t);
  t._fire('icestatechange', 'disconnected');
  assert.strictEqual(t.closeCalls, 0, 'should NOT close immediately on disconnected');

  // Grace is 100ms (set via env above); wait past it
  await wait(150);
  assert.strictEqual(t.closeCalls, 1, 'should close after grace expires');
}

async function testIceReconnectCancelsGrace() {
  const t = makeMockTransport();
  _attachAutoCleanup(t);

  t._fire('icestatechange', 'disconnected');
  assert.strictEqual(t.closeCalls, 0, 'no close yet');

  // Reconnect before grace expires
  await wait(40);
  t._fire('icestatechange', 'connected');

  // Wait well past grace — should NOT have closed
  await wait(120);
  assert.strictEqual(t.closeCalls, 0, 'reconnect should cancel grace timer');
}

async function testIceCompletedCancelsGrace() {
  // 'completed' is mediasoup's "ICE done, no more checks needed" — also recovery
  const t = makeMockTransport();
  _attachAutoCleanup(t);

  t._fire('icestatechange', 'disconnected');
  await wait(20);
  t._fire('icestatechange', 'completed');

  await wait(120);
  assert.strictEqual(t.closeCalls, 0, 'completed should cancel grace timer');
}

async function testRepeatedDisconnectedDoesNotStackTimers() {
  // Each 'disconnected' event should not re-arm the timer if one is already armed
  // (otherwise we'd get multiple close() calls).
  const t = makeMockTransport();
  _attachAutoCleanup(t);

  t._fire('icestatechange', 'disconnected');
  t._fire('icestatechange', 'disconnected');
  t._fire('icestatechange', 'disconnected');

  await wait(150);
  assert.strictEqual(t.closeCalls, 1, 'close should only be called once');
}

async function testExternalCloseCancelsGrace() {
  // If something else closes the transport while grace timer is armed,
  // we should NOT call close() again (avoids 'close on closed transport' noise).
  const t = makeMockTransport();
  _attachAutoCleanup(t);

  t._fire('icestatechange', 'disconnected');
  // External close (e.g. router shutdown, manual cleanup)
  t.close();

  await wait(150);
  // The external close was call #1; the grace timer should NOT fire a 2nd close.
  assert.strictEqual(t.closeCalls, 1, 'external close should cancel grace timer');
}

async function testNoCloseOnNormalIceLifecycle() {
  // Healthy lifecycle: new → checking → connected → completed → never close us.
  const t = makeMockTransport();
  _attachAutoCleanup(t);

  t._fire('icestatechange', 'new');
  t._fire('icestatechange', 'checking');
  t._fire('icestatechange', 'connected');
  t._fire('icestatechange', 'completed');
  t._fire('dtlsstatechange', 'connecting');
  t._fire('dtlsstatechange', 'connected');

  await wait(150);
  assert.strictEqual(t.closeCalls, 0, 'healthy transport should never auto-close');
}

async function main() {
  console.log('\n=== transport auto-cleanup (resource-leak fix) ===');
  const results = [];
  results.push(await runTest('icestate=closed → close immediately', testIceClosedClosesImmediately));
  results.push(await runTest('dtlsstate=failed → close immediately', testDtlsFailedClosesImmediately));
  results.push(await runTest('dtlsstate=closed → close immediately', testDtlsClosedClosesImmediately));
  results.push(await runTest('icestate=disconnected → close after grace', testIceDisconnectGraceExpires));
  results.push(await runTest('reconnect before grace cancels close', testIceReconnectCancelsGrace));
  results.push(await runTest('icestate=completed also cancels grace', testIceCompletedCancelsGrace));
  results.push(await runTest('repeated disconnected events do not stack', testRepeatedDisconnectedDoesNotStackTimers));
  results.push(await runTest('external close cancels grace timer', testExternalCloseCancelsGrace));
  results.push(await runTest('healthy ICE lifecycle never auto-closes', testNoCloseOnNormalIceLifecycle));

  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
