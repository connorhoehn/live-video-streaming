/**
 * Unit tests for src/diagnostics/transportHealthLog.js.
 *
 * The health logger emits a periodic structured `transport health snapshot`
 * log line summarizing DTLS state buckets, producer alive/closed split,
 * consumer alive/closed/paused/active split, inter-pod pipe count +
 * destination-node list, and per-room producer aggregation. It is the
 * operator's primary read-only window into mediasoup state when triaging
 * the CLAUDE.md remote-peer black-screen / stuck-hangout symptom class.
 *
 * Run with: node test/transport-health-log.test.js
 */

'use strict';

const assert = require('assert');
const Module = require('module');

// Silence pino logging during tests by intercepting the log require done by
// transportHealthLog.js. Capture info/warn calls so tests can assert on them.
const logCapture = { info: [], warn: [] };
const fakeChildLogger = {
  info(msg, payload) { logCapture.info.push({ msg, payload }); },
  warn(msg, payload) { logCapture.warn.push({ msg, payload }); },
  error() {},
};
const fakeLog = { child: () => fakeChildLogger };

const originalLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  if (
    parent &&
    parent.filename &&
    parent.filename.endsWith('src/diagnostics/transportHealthLog.js') &&
    request === '../log'
  ) {
    return fakeLog;
  }
  return originalLoad.call(this, request, parent, ...rest);
};
delete require.cache[require.resolve('../src/diagnostics/transportHealthLog')];
const healthMod = require('../src/diagnostics/transportHealthLog');
Module._load = originalLoad;

const { startTransportHealthLog, stopTransportHealthLog } = healthMod;

const DEFAULT_INTERVAL_MS = 30000;

let passes = 0;
let failures = 0;

function runTest(name, fn) {
  logCapture.info.length = 0;
  logCapture.warn.length = 0;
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

function makeTransport({
  dtlsState = 'connected',
  producers = [],
  consumers = [],
  appDataPresent = true,
  appDataKeys = { producers: true, consumers: true },
} = {}) {
  const t = {};
  if (dtlsState !== undefined) t.dtlsState = dtlsState;
  if (appDataPresent) {
    const appData = {};
    if (appDataKeys.producers) {
      appData.producers = new Map(producers.map((p, i) => [`p-${i}`, p]));
    }
    if (appDataKeys.consumers) {
      appData.consumers = new Map(consumers.map((c, i) => [`c-${i}`, c]));
    }
    t.appData = appData;
  }
  return t;
}

function makeProducer({ closed = false } = {}) { return { closed }; }
function makeConsumer({ closed = false, paused = false } = {}) { return { closed, paused }; }

function makeTransportManager({ transports = [], pipeTransports = [] } = {}) {
  const tMap = new Map();
  for (const [id, entry] of transports) tMap.set(id, entry);
  const pMap = new Map();
  for (const [id, entry] of pipeTransports) pMap.set(id, entry);
  return { transports: tMap, pipeTransports: pMap };
}

function makeRoomManager() { return { rooms: new Map() }; }

// Drive one tick by capturing setInterval and invoking the callback manually.
function withCapturedTick(setupFn) {
  let captured = null;
  let unrefCalled = 0;
  let lastDelay = null;
  const origSet = global.setInterval;
  const origClear = global.clearInterval;
  global.setInterval = (fn, ms) => {
    captured = fn;
    lastDelay = ms;
    return { unref: () => { unrefCalled++; } };
  };
  global.clearInterval = () => {};
  try {
    setupFn({
      tick: () => captured && captured(),
      get unrefCount() { return unrefCalled; },
      get delay() { return lastDelay; },
    });
  } finally {
    stopTransportHealthLog();
    global.setInterval = origSet;
    global.clearInterval = origClear;
  }
}

// Run start + a single tick, return the captured info payload.
function snapshot(transportManager) {
  let payload = null;
  withCapturedTick(({ tick }) => {
    startTransportHealthLog({ transportManager, roomManager: makeRoomManager() });
    tick();
    payload = logCapture.info[0] && logCapture.info[0].payload;
  });
  return payload;
}

// ── Lifecycle: start ──────────────────────────────────────────────────────

runTest('startTransportHealthLog arms a setInterval timer at default 30s, unref-ed', () => {
  withCapturedTick((h) => {
    startTransportHealthLog({ transportManager: makeTransportManager(), roomManager: makeRoomManager() });
    assert.strictEqual(h.delay, DEFAULT_INTERVAL_MS, 'default interval is 30s');
    assert.strictEqual(h.unrefCount, 1, 'timer is unref-ed so it does not block process exit');
  });
});

runTest('startTransportHealthLog honors a custom interval option', () => {
  withCapturedTick((h) => {
    startTransportHealthLog({
      transportManager: makeTransportManager(),
      roomManager: makeRoomManager(),
      interval: 5000,
    });
    assert.strictEqual(h.delay, 5000);
  });
});

runTest('startTransportHealthLog twice clears the prior interval and re-arms (no duplicates)', () => {
  let setCount = 0;
  let clearCount = 0;
  const origSet = global.setInterval;
  const origClear = global.clearInterval;
  global.setInterval = () => { setCount++; return { unref: () => {} }; };
  global.clearInterval = () => { clearCount++; };
  try {
    startTransportHealthLog({ transportManager: makeTransportManager(), roomManager: makeRoomManager() });
    startTransportHealthLog({ transportManager: makeTransportManager(), roomManager: makeRoomManager() });
    assert.strictEqual(setCount, 2, 'second start arms a fresh timer');
    assert.strictEqual(clearCount, 1, 'previous timer cleared before re-arming');
  } finally {
    stopTransportHealthLog();
    global.setInterval = origSet;
    global.clearInterval = origClear;
  }
});

runTest('startTransportHealthLog handles a timer handle that lacks .unref() (does not throw)', () => {
  const origSet = global.setInterval;
  const origClear = global.clearInterval;
  global.setInterval = () => ({}); // no unref method
  global.clearInterval = () => {};
  try {
    assert.doesNotThrow(() => startTransportHealthLog({
      transportManager: makeTransportManager(),
      roomManager: makeRoomManager(),
    }));
  } finally {
    stopTransportHealthLog();
    global.setInterval = origSet;
    global.clearInterval = origClear;
  }
});

runTest('tick emits log.info("transport health snapshot", payload) with collected summary', () => {
  withCapturedTick(({ tick }) => {
    const transportManager = makeTransportManager({
      transports: [
        ['t1', { transport: makeTransport({ dtlsState: 'connected' }), roomId: 'r1' }],
      ],
    });
    startTransportHealthLog({ transportManager, roomManager: makeRoomManager() });
    tick();
    assert.strictEqual(logCapture.info.length, 1, 'log.info called once per tick');
    const entry = logCapture.info[0];
    assert.strictEqual(entry.msg, 'transport health snapshot');
    assert.strictEqual(entry.payload.webrtc.total, 1);
    assert.strictEqual(entry.payload.webrtc.dtls.connected, 1);
    assert.strictEqual(logCapture.warn.length, 0, 'no warn on healthy tick');
  });
});

runTest('tick swallows collectSummary errors via log.warn (does not crash interval)', () => {
  withCapturedTick(({ tick }) => {
    // transports.size throws → drives the catch arm.
    const brokenTM = {
      get transports() { throw new Error('manager not initialized'); },
      pipeTransports: new Map(),
    };
    startTransportHealthLog({ transportManager: brokenTM, roomManager: makeRoomManager() });
    assert.doesNotThrow(() => tick(), 'tick must not throw on internal failure');
    assert.strictEqual(logCapture.info.length, 0, 'no info emitted on failure');
    assert.strictEqual(logCapture.warn.length, 1, 'warn emitted with error');
    assert.strictEqual(logCapture.warn[0].msg, 'transport health snapshot failed');
    assert.strictEqual(
      logCapture.warn[0].payload.error,
      'manager not initialized',
      'warn payload contains the underlying error.message',
    );
  });
});

runTest('tick error path can recover on a subsequent successful tick', () => {
  // First tick on a broken manager emits warn; switching the captured fn
  // via re-start with a healthy manager emits info on the next tick. Locks
  // in the catch's "swallow + continue" promise.
  withCapturedTick(({ tick }) => {
    const brokenTM = {
      get transports() { throw new Error('boom'); },
      pipeTransports: new Map(),
    };
    startTransportHealthLog({ transportManager: brokenTM, roomManager: makeRoomManager() });
    tick();
    assert.strictEqual(logCapture.warn.length, 1);
  });
  withCapturedTick(({ tick }) => {
    startTransportHealthLog({
      transportManager: makeTransportManager(),
      roomManager: makeRoomManager(),
    });
    tick();
    assert.strictEqual(logCapture.info.length, 1, 'healthy tick after recovery emits info');
  });
});

// ── Lifecycle: stop ───────────────────────────────────────────────────────

runTest('stopTransportHealthLog clears the active interval', () => {
  let clearCount = 0;
  const origSet = global.setInterval;
  const origClear = global.clearInterval;
  global.setInterval = () => ({ unref: () => {} });
  global.clearInterval = () => { clearCount++; };
  try {
    startTransportHealthLog({ transportManager: makeTransportManager(), roomManager: makeRoomManager() });
    stopTransportHealthLog();
    assert.strictEqual(clearCount, 1, 'clearInterval called by stop');
    // After stop, start should arm a fresh timer (not no-op forever).
    let armed = 0;
    global.setInterval = () => { armed++; return { unref: () => {} }; };
    startTransportHealthLog({ transportManager: makeTransportManager(), roomManager: makeRoomManager() });
    assert.strictEqual(armed, 1, 'start after stop re-arms the timer');
    stopTransportHealthLog();
  } finally {
    global.setInterval = origSet;
    global.clearInterval = origClear;
  }
});

runTest('stopTransportHealthLog is a no-op when no timer is armed', () => {
  let clearCount = 0;
  const origClear = global.clearInterval;
  global.clearInterval = () => { clearCount++; };
  try {
    stopTransportHealthLog();
    stopTransportHealthLog();
    assert.strictEqual(clearCount, 0, 'no clearInterval call when _interval is null');
  } finally {
    global.clearInterval = origClear;
  }
});

// ── collectSummary: webrtc DTLS buckets ───────────────────────────────────

runTest('collectSummary: empty manager → all zeros and empty structures', () => {
  const snap = snapshot(makeTransportManager());
  assert.strictEqual(snap.webrtc.total, 0);
  assert.deepStrictEqual(snap.webrtc.dtls, { new: 0, connecting: 0, connected: 0, closed: 0, failed: 0 });
  assert.deepStrictEqual(snap.producers, { total: 0, alive: 0, closed: 0 });
  assert.deepStrictEqual(snap.consumers, { total: 0, alive: 0, closed: 0, paused: 0, active: 0 });
  assert.strictEqual(snap.pipes.total, 0);
  assert.deepStrictEqual(snap.pipes.connectedNodes, []);
  assert.deepStrictEqual(snap.roomsWithProducers, {});
});

runTest('collectSummary: each known DTLS state lands in its own bucket', () => {
  const tm = makeTransportManager({
    transports: [
      ['a', { transport: makeTransport({ dtlsState: 'new' }) }],
      ['b', { transport: makeTransport({ dtlsState: 'connecting' }) }],
      ['c', { transport: makeTransport({ dtlsState: 'connected' }) }],
      ['d', { transport: makeTransport({ dtlsState: 'closed' }) }],
      ['e', { transport: makeTransport({ dtlsState: 'failed' }) }],
      ['f', { transport: makeTransport({ dtlsState: 'connected' }) }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.webrtc.total, 6);
  assert.deepStrictEqual(snap.webrtc.dtls, { new: 1, connecting: 1, connected: 2, closed: 1, failed: 1 });
});

runTest('collectSummary: transport with missing dtlsState defaults to "new" bucket', () => {
  // Bare transport — no dtlsState property at all. The source does
  // `t.dtlsState || 'new'`, so the absent property must bucket as "new".
  const tm = makeTransportManager({
    transports: [
      ['nostate', { transport: {} }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.webrtc.dtls.new, 1, 'falsy dtlsState bucketed as "new"');
  assert.strictEqual(snap.webrtc.total, 1);
});

runTest('collectSummary: unknown DTLS state adds a new bucket key', () => {
  // The source assigns `dtlsStates[state] = 1` for unknown states (does
  // NOT increment), so multiple transports in the same unknown state
  // still report 1. Locking the actual behavior in.
  const tm = makeTransportManager({
    transports: [
      ['weird', { transport: makeTransport({ dtlsState: 'disconnected' }) }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.webrtc.dtls.disconnected, 1, 'unknown DTLS bucket created with value 1');
});

// ── collectSummary: producers ─────────────────────────────────────────────

runTest('collectSummary: producers split into alive vs closed', () => {
  const tm = makeTransportManager({
    transports: [
      ['t1', {
        transport: makeTransport({
          producers: [makeProducer(), makeProducer({ closed: true }), makeProducer()],
        }),
        roomId: 'r1',
      }],
    ],
  });
  const snap = snapshot(tm);
  assert.deepStrictEqual(snap.producers, { total: 3, alive: 2, closed: 1 });
});

runTest('collectSummary: producer roomId attribution counts only alive producers, aggregated per room', () => {
  const tm = makeTransportManager({
    transports: [
      ['t1', {
        transport: makeTransport({ producers: [makeProducer(), makeProducer({ closed: true })] }),
        roomId: 'room-a',
      }],
      ['t2', {
        transport: makeTransport({ producers: [makeProducer(), makeProducer()] }),
        roomId: 'room-a',
      }],
      ['t3', {
        transport: makeTransport({ producers: [makeProducer()] }),
        roomId: 'room-b',
      }],
    ],
  });
  const snap = snapshot(tm);
  assert.deepStrictEqual(
    snap.roomsWithProducers,
    { 'room-a': 3, 'room-b': 1 },
    'closed producers excluded; alive aggregated per roomId',
  );
});

runTest('collectSummary: producer without a roomId counted globally but not in roomsWithProducers', () => {
  const tm = makeTransportManager({
    transports: [
      ['orphan', {
        transport: makeTransport({ producers: [makeProducer(), makeProducer()] }),
        // roomId intentionally undefined
      }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.producers.alive, 2);
  assert.deepStrictEqual(snap.roomsWithProducers, {}, 'no orphan attribution');
});

runTest('collectSummary: transport without appData skipped without throwing', () => {
  const tm = makeTransportManager({
    transports: [
      ['no-appdata', {
        transport: makeTransport({ appDataPresent: false }),
        roomId: 'r1',
      }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.producers.total, 0);
  assert.strictEqual(snap.consumers.total, 0);
});

runTest('collectSummary: appData present but producers/consumers Maps absent → safe defaults', () => {
  const tm = makeTransportManager({
    transports: [
      ['half-appdata', {
        transport: makeTransport({ appDataKeys: { producers: false, consumers: false } }),
      }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.producers.total, 0);
  assert.strictEqual(snap.consumers.total, 0);
});

// ── collectSummary: consumers ─────────────────────────────────────────────

runTest('collectSummary: consumers split into alive vs closed', () => {
  const tm = makeTransportManager({
    transports: [
      ['t1', {
        transport: makeTransport({
          consumers: [makeConsumer(), makeConsumer({ closed: true }), makeConsumer()],
        }),
      }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.consumers.total, 3);
  assert.strictEqual(snap.consumers.alive, 2);
  assert.strictEqual(snap.consumers.closed, 1);
});

runTest('collectSummary: consumer paused vs active applied only to alive consumers', () => {
  const tm = makeTransportManager({
    transports: [
      ['t1', {
        transport: makeTransport({
          consumers: [
            makeConsumer({ paused: false }),
            makeConsumer({ paused: true }),
            makeConsumer({ paused: true }),
            makeConsumer({ closed: true, paused: true }), // closed: excluded from paused/active
          ],
        }),
      }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.consumers.alive, 3);
  assert.strictEqual(snap.consumers.closed, 1);
  assert.strictEqual(snap.consumers.paused, 2, 'paused counts only alive paused');
  assert.strictEqual(snap.consumers.active, 1, 'active = alive - paused');
});

// ── collectSummary: pipe transports ───────────────────────────────────────

runTest('collectSummary: pipes.total reflects pipeTransports.size', () => {
  const tm = makeTransportManager({
    pipeTransports: [
      ['p1', { destinationNode: 'sfu-1' }],
      ['p2', { destinationNode: 'sfu-2' }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.pipes.total, 2);
});

runTest('collectSummary: pipe destinationNode list is deduped by includes()', () => {
  const tm = makeTransportManager({
    pipeTransports: [
      ['p1', { destinationNode: 'sfu-1' }],
      ['p2', { destinationNode: 'sfu-1' }],
      ['p3', { destinationNode: 'sfu-2' }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.pipes.total, 3);
  assert.deepStrictEqual(snap.pipes.connectedNodes.sort(), ['sfu-1', 'sfu-2']);
});

runTest('collectSummary: pipe entries with missing/null destinationNode excluded from connectedNodes', () => {
  const tm = makeTransportManager({
    pipeTransports: [
      ['p1', { destinationNode: 'sfu-1' }],
      ['p2', { /* no destinationNode */ }],
      ['p3', { destinationNode: null }],
    ],
  });
  const snap = snapshot(tm);
  assert.strictEqual(snap.pipes.total, 3, 'all pipes counted in total');
  assert.deepStrictEqual(
    snap.pipes.connectedNodes,
    ['sfu-1'],
    'only truthy destinations included',
  );
});

// ── Integration: mixed scenario ───────────────────────────────────────────

runTest('integration: mixed WebRTC + producers + consumers + pipes payload shape', () => {
  const tm = makeTransportManager({
    transports: [
      ['t1', {
        transport: makeTransport({
          dtlsState: 'connected',
          producers: [makeProducer(), makeProducer()],
          consumers: [makeConsumer(), makeConsumer({ paused: true })],
        }),
        roomId: 'hangout-A',
      }],
      ['t2', {
        transport: makeTransport({
          dtlsState: 'connecting',
          producers: [makeProducer({ closed: true })],
          consumers: [makeConsumer({ closed: true })],
        }),
        roomId: 'hangout-A',
      }],
      ['t3', {
        transport: makeTransport({
          dtlsState: 'failed',
          producers: [],
          consumers: [makeConsumer()],
        }),
        roomId: 'hangout-B',
      }],
    ],
    pipeTransports: [
      ['p1', { destinationNode: 'sfu-east' }],
      ['p2', { destinationNode: 'sfu-east' }],
      ['p3', { destinationNode: 'sfu-west' }],
    ],
  });
  const snap = snapshot(tm);

  assert.strictEqual(snap.webrtc.total, 3);
  assert.strictEqual(snap.webrtc.dtls.connected, 1);
  assert.strictEqual(snap.webrtc.dtls.connecting, 1);
  assert.strictEqual(snap.webrtc.dtls.failed, 1);
  assert.strictEqual(snap.webrtc.dtls.new, 0);
  assert.strictEqual(snap.webrtc.dtls.closed, 0);

  assert.deepStrictEqual(snap.producers, { total: 3, alive: 2, closed: 1 });
  assert.deepStrictEqual(snap.consumers, { total: 4, alive: 3, closed: 1, paused: 1, active: 2 });

  assert.deepStrictEqual(
    snap.roomsWithProducers,
    { 'hangout-A': 2 },
    'only alive producers attributed; hangout-B has zero alive producers',
  );

  assert.strictEqual(snap.pipes.total, 3);
  assert.deepStrictEqual(snap.pipes.connectedNodes.sort(), ['sfu-east', 'sfu-west']);
});

// ── Done ──────────────────────────────────────────────────────────────────

console.log(`\n${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
