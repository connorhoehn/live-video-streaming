/**
 * Unit tests for src/diagnostics/transportReaper.js.
 *
 * The reaper is the safety net for DTLS-wedged transports — a producer
 * transport stuck in 'new' or 'connecting' for >90s is the exact failure
 * mode that surfaces as a black tile on the remote peer. Also prunes
 * already-closed transport entries and empty rooms older than 60s.
 *
 * Run with: node test/transport-reaper.test.js
 */

'use strict';

const assert = require('assert');
const Module = require('module');

// Silence pino log output during tests by intercepting the log require.
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
const LOG_PATH = require.resolve('../src/log');
Module._load = function (request, parent, ...rest) {
  if (parent && parent.filename && parent.filename.endsWith('src/diagnostics/transportReaper.js') && request === '../log') {
    return { child: () => ({ info() {}, warn() {}, error() {} }) };
  }
  return originalLoad.call(this, request, parent, ...rest);
};
// Force a fresh require so the silenced log binds in.
delete require.cache[require.resolve('../src/diagnostics/transportReaper')];
const reaperMod = require('../src/diagnostics/transportReaper');
Module._load = originalLoad;
Module._resolveFilename = originalResolve;

const { startTransportReaper, stopTransportReaper, reap } = reaperMod;

const REAP_INTERVAL_MS = 30000;
const STUCK_THRESHOLD_MS = 90000;
const ROOM_GRACE_MS = 60000;

let passes = 0;
let failures = 0;

function runTest(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    passes++;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    failures++;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function makeTransport({ closed = false, dtlsState = 'connected', onClose } = {}) {
  return {
    closed,
    dtlsState,
    close: onClose || (() => {}),
  };
}

function makeTransportManager(entries = []) {
  const transports = new Map();
  for (const [id, info] of entries) transports.set(id, info);
  return { transports };
}

function makeRoomManager(entries = []) {
  const rooms = new Map();
  for (const [id, room] of entries) rooms.set(id, room);
  return { rooms };
}

// ── Lifecycle: start / stop ──────────────────────────────────────────────

runTest('startTransportReaper arms a 30s unref-ed interval timer', () => {
  const calls = { setInterval: 0, clearInterval: 0, unrefCount: 0, lastDelay: null };
  const origSet = global.setInterval;
  const origClear = global.clearInterval;
  global.setInterval = (fn, ms) => {
    calls.setInterval++;
    calls.lastDelay = ms;
    const handle = { unref: () => { calls.unrefCount++; } };
    return handle;
  };
  global.clearInterval = () => { calls.clearInterval++; };

  try {
    const transportManager = makeTransportManager();
    startTransportReaper({ transportManager });
    assert.strictEqual(calls.setInterval, 1, 'setInterval called once');
    assert.strictEqual(calls.lastDelay, REAP_INTERVAL_MS, 'interval = 30s');
    assert.strictEqual(calls.unrefCount, 1, 'timer is unref-ed so it does not block process exit');
  } finally {
    stopTransportReaper();
    global.setInterval = origSet;
    global.clearInterval = origClear;
  }
});

runTest('startTransportReaper is idempotent — second call does not arm a second timer', () => {
  let setCount = 0;
  const origSet = global.setInterval;
  global.setInterval = (fn, ms) => {
    setCount++;
    return { unref: () => {} };
  };

  try {
    const transportManager = makeTransportManager();
    startTransportReaper({ transportManager });
    startTransportReaper({ transportManager });
    startTransportReaper({ transportManager });
    assert.strictEqual(setCount, 1, 'only one timer armed across three start calls');
  } finally {
    stopTransportReaper();
    global.setInterval = origSet;
  }
});

runTest('stopTransportReaper clears the interval and resets state', () => {
  let clearCount = 0;
  const origSet = global.setInterval;
  const origClear = global.clearInterval;
  global.setInterval = () => ({ unref: () => {} });
  global.clearInterval = () => { clearCount++; };

  try {
    const transportManager = makeTransportManager();
    startTransportReaper({ transportManager });
    stopTransportReaper();
    assert.strictEqual(clearCount, 1, 'clearInterval called by stop');
    // After stop, start should arm a fresh timer (not no-op forever).
    let armed = 0;
    global.setInterval = () => { armed++; return { unref: () => {} }; };
    startTransportReaper({ transportManager });
    assert.strictEqual(armed, 1, 'start after stop re-arms the timer');
    stopTransportReaper();
  } finally {
    global.setInterval = origSet;
    global.clearInterval = origClear;
  }
});

runTest('stopTransportReaper is safe to call when not started', () => {
  let clearCount = 0;
  const origClear = global.clearInterval;
  global.clearInterval = () => { clearCount++; };
  try {
    stopTransportReaper();
    stopTransportReaper();
    assert.strictEqual(clearCount, 0, 'stop with no active timer is a no-op');
  } finally {
    global.clearInterval = origClear;
  }
});

runTest('timer fires reap — driving a manual tick removes a closed transport', () => {
  let capturedFn = null;
  const origSet = global.setInterval;
  global.setInterval = (fn) => {
    capturedFn = fn;
    return { unref: () => {} };
  };

  try {
    const transportManager = makeTransportManager([
      ['t-closed', { transport: makeTransport({ closed: true }), createdAt: Date.now() }],
    ]);
    startTransportReaper({ transportManager });
    assert.strictEqual(typeof capturedFn, 'function', 'timer callback captured');
    capturedFn(); // simulate one tick
    assert.strictEqual(transportManager.transports.has('t-closed'), false, 'closed transport pruned on tick');
  } finally {
    stopTransportReaper();
    global.setInterval = origSet;
  }
});

// ── reap(): closed + nullish transport pruning ───────────────────────────

runTest('reap prunes transports where transport.closed === true', () => {
  const transportManager = makeTransportManager([
    ['a', { transport: makeTransport({ closed: true }), createdAt: Date.now() }],
    ['b', { transport: makeTransport({ closed: false, dtlsState: 'connected' }), createdAt: Date.now() }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(transportManager.transports.has('a'), false);
  assert.strictEqual(transportManager.transports.has('b'), true);
});

runTest('reap prunes entries where .transport is null/undefined', () => {
  const transportManager = makeTransportManager([
    ['null-t', { transport: null, createdAt: Date.now() }],
    ['no-t', { createdAt: Date.now() }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(transportManager.transports.size, 0, 'both nullish entries pruned');
});

// ── reap(): DTLS-stuck reaping ────────────────────────────────────────────

runTest("reap closes & removes transport stuck in DTLS 'new' >90s", () => {
  let closeCalled = 0;
  const stale = Date.now() - (STUCK_THRESHOLD_MS + 1000); // 91s old
  const transportManager = makeTransportManager([
    ['stuck', {
      transport: makeTransport({ dtlsState: 'new', onClose: () => { closeCalled++; } }),
      createdAt: stale,
    }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(closeCalled, 1, 'transport.close() was called');
  assert.strictEqual(transportManager.transports.has('stuck'), false, 'entry removed from map');
});

runTest("reap closes & removes transport stuck in DTLS 'connecting' >90s", () => {
  let closeCalled = 0;
  const stale = Date.now() - (STUCK_THRESHOLD_MS + 5000);
  const transportManager = makeTransportManager([
    ['stuck', {
      transport: makeTransport({ dtlsState: 'connecting', onClose: () => { closeCalled++; } }),
      createdAt: stale,
    }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(closeCalled, 1);
  assert.strictEqual(transportManager.transports.has('stuck'), false);
});

runTest("reap KEEPS transport stuck in DTLS 'new' under the 90s threshold", () => {
  let closeCalled = 0;
  const recent = Date.now() - (STUCK_THRESHOLD_MS - 5000); // 85s old
  const transportManager = makeTransportManager([
    ['young', {
      transport: makeTransport({ dtlsState: 'new', onClose: () => { closeCalled++; } }),
      createdAt: recent,
    }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(closeCalled, 0, 'close not called for sub-threshold transport');
  assert.strictEqual(transportManager.transports.has('young'), true, 'entry retained');
});

runTest("reap KEEPS transport in DTLS 'connected' state regardless of age", () => {
  let closeCalled = 0;
  const ancient = Date.now() - (STUCK_THRESHOLD_MS * 10);
  const transportManager = makeTransportManager([
    ['healthy', {
      transport: makeTransport({ dtlsState: 'connected', onClose: () => { closeCalled++; } }),
      createdAt: ancient,
    }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(closeCalled, 0);
  assert.strictEqual(transportManager.transports.has('healthy'), true);
});

runTest('reap KEEPS DTLS "closed" / "failed" states — not in {new, connecting} match', () => {
  // The reaper only reaps DTLS 'new' or 'connecting'. Other states fall to
  // the natural close path; we should not double-handle them here.
  const ancient = Date.now() - (STUCK_THRESHOLD_MS * 5);
  const transportManager = makeTransportManager([
    ['failed', { transport: makeTransport({ dtlsState: 'failed' }), createdAt: ancient }],
    ['dtls-closed', { transport: makeTransport({ dtlsState: 'closed' }), createdAt: ancient }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(transportManager.transports.has('failed'), true);
  assert.strictEqual(transportManager.transports.has('dtls-closed'), true);
});

runTest('reap survives transport.close() throwing — try/catch swallows error and still removes entry', () => {
  const stale = Date.now() - (STUCK_THRESHOLD_MS + 1000);
  const transportManager = makeTransportManager([
    ['boom', {
      transport: makeTransport({
        dtlsState: 'connecting',
        onClose: () => { throw new Error('mediasoup internal'); },
      }),
      createdAt: stale,
    }],
  ]);
  // Must not throw.
  reap(transportManager, null);
  assert.strictEqual(transportManager.transports.has('boom'), false,
    'entry still removed even though close() threw');
});

// ── reap(): createdAt format tolerance ────────────────────────────────────

runTest('reap handles createdAt as a Date instance', () => {
  const transportManager = makeTransportManager([
    ['old-date', {
      transport: makeTransport({ dtlsState: 'new' }),
      createdAt: new Date(Date.now() - (STUCK_THRESHOLD_MS + 1000)),
    }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(transportManager.transports.has('old-date'), false);
});

runTest('reap handles createdAt as a number (epoch ms)', () => {
  const transportManager = makeTransportManager([
    ['old-num', {
      transport: makeTransport({ dtlsState: 'connecting' }),
      createdAt: Date.now() - (STUCK_THRESHOLD_MS + 1000),
    }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(transportManager.transports.has('old-num'), false);
});

runTest('reap treats missing createdAt as "now" — not reaped this cycle', () => {
  const transportManager = makeTransportManager([
    ['no-createdAt', {
      transport: makeTransport({ dtlsState: 'new' }),
      // createdAt intentionally absent
    }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(transportManager.transports.has('no-createdAt'), true,
    'absent createdAt → treated as 0-age → kept');
});

// ── reap(): empty-room pruning ────────────────────────────────────────────

runTest('reap removes empty room older than 60s', () => {
  const transportManager = makeTransportManager();
  const roomManager = makeRoomManager([
    ['empty-stale', { participants: new Map(), createdAt: Date.now() - (ROOM_GRACE_MS + 5000) }],
  ]);
  reap(transportManager, roomManager);
  assert.strictEqual(roomManager.rooms.has('empty-stale'), false);
});

runTest('reap KEEPS empty room younger than 60s (grace period)', () => {
  const transportManager = makeTransportManager();
  const roomManager = makeRoomManager([
    ['empty-young', { participants: new Map(), createdAt: Date.now() - (ROOM_GRACE_MS - 5000) }],
  ]);
  reap(transportManager, roomManager);
  assert.strictEqual(roomManager.rooms.has('empty-young'), true);
});

runTest('reap KEEPS room with participants regardless of age', () => {
  const transportManager = makeTransportManager();
  const participants = new Map([['p1', { id: 'p1' }]]);
  const roomManager = makeRoomManager([
    ['busy', { participants, createdAt: Date.now() - (ROOM_GRACE_MS * 100) }],
  ]);
  reap(transportManager, roomManager);
  assert.strictEqual(roomManager.rooms.has('busy'), true);
});

runTest('reap handles room with missing participants field — treats as empty', () => {
  const transportManager = makeTransportManager();
  const roomManager = makeRoomManager([
    ['no-parts', { createdAt: Date.now() - (ROOM_GRACE_MS + 1000) }],
  ]);
  reap(transportManager, roomManager);
  assert.strictEqual(roomManager.rooms.has('no-parts'), false,
    'absent participants → treated as empty → reaped past grace');
});

runTest('reap handles missing room.createdAt — treats as "now", room kept', () => {
  const transportManager = makeTransportManager();
  const roomManager = makeRoomManager([
    ['no-ts', { participants: new Map() }],
  ]);
  reap(transportManager, roomManager);
  assert.strictEqual(roomManager.rooms.has('no-ts'), true,
    'absent createdAt → 0 age → kept inside grace window');
});

// ── reap(): tolerance for omitted roomManager ─────────────────────────────

runTest('reap handles roomManager === null — transports still swept, no crash', () => {
  const transportManager = makeTransportManager([
    ['c', { transport: makeTransport({ closed: true }), createdAt: Date.now() }],
  ]);
  reap(transportManager, null);
  assert.strictEqual(transportManager.transports.size, 0);
});

runTest('reap handles roomManager === undefined — transports still swept, no crash', () => {
  const transportManager = makeTransportManager([
    ['c', { transport: makeTransport({ closed: true }), createdAt: Date.now() }],
  ]);
  reap(transportManager); // omit second arg entirely
  assert.strictEqual(transportManager.transports.size, 0);
});

runTest('reap handles roomManager with no .rooms field — no crash', () => {
  const transportManager = makeTransportManager();
  // Real RoomManager always has .rooms, but the reaper guards against
  // its absence — confirm that contract.
  reap(transportManager, {});
  // Just reaching here without throwing = pass.
});

// ── Mixed scenario — one sweep handles all categories ─────────────────────

runTest('one reap call handles closed + stuck + healthy + empty-room together', () => {
  const stale = Date.now() - (STUCK_THRESHOLD_MS + 1000);
  let closedCount = 0;
  const transportManager = makeTransportManager([
    ['closed', { transport: makeTransport({ closed: true }), createdAt: Date.now() }],
    ['stuck', {
      transport: makeTransport({ dtlsState: 'new', onClose: () => { closedCount++; } }),
      createdAt: stale,
    }],
    ['healthy', { transport: makeTransport({ dtlsState: 'connected' }), createdAt: stale }],
  ]);
  const roomManager = makeRoomManager([
    ['empty-stale', { participants: new Map(), createdAt: Date.now() - (ROOM_GRACE_MS + 1000) }],
    ['busy', {
      participants: new Map([['x', {}]]),
      createdAt: Date.now() - (ROOM_GRACE_MS * 10),
    }],
  ]);

  reap(transportManager, roomManager);

  assert.strictEqual(transportManager.transports.has('closed'), false, 'closed pruned');
  assert.strictEqual(transportManager.transports.has('stuck'), false, 'stuck reaped');
  assert.strictEqual(transportManager.transports.has('healthy'), true, 'healthy kept');
  assert.strictEqual(closedCount, 1, 'close() called exactly once for the stuck one');
  assert.strictEqual(roomManager.rooms.has('empty-stale'), false, 'empty stale room reaped');
  assert.strictEqual(roomManager.rooms.has('busy'), true, 'busy room kept');
});

// ── Summary ───────────────────────────────────────────────────────────────

console.log(`\n${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
