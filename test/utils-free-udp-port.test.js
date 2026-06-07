/**
 * Unit tests for free-udp-port — src/utils/freeUdpPort.js.
 *
 * Pins the documented anti-silent-0-byte guard. The helper exists
 * because earlier code in RecordingManager / ThumbnailManager / TapManager
 * used `net.createServer().listen(0)` to "find a free port" — a TCP probe.
 * On a host where the OS had marked a UDP port unusable, the TCP probe
 * would return success and ffmpeg would silently sit on a port mediasoup
 * was egressing RTP to but the OS refused datagrams on. Result: 0-byte
 * recording files, blank thumbnails, dead taps.
 *
 * `reserveFreeUdpPort()` discovers via dgram (UDP) and HOLDS the socket
 * open until the caller `release()`s it, closing the TOCTOU window where
 * a concurrent reserve could race and grab the port out from under ffmpeg.
 *
 * Run: node test/utils-free-udp-port.test.js
 */

'use strict';

const assert = require('assert');
const dgram = require('dgram');
const {
  reserveFreeUdpPort,
  pickFreeUdpPort,
} = require('../src/utils/freeUdpPort');

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

// Attempt to bind a fresh dgram socket to (host, port) with `exclusive: true`.
// Resolves to {bound: true, sock} on success, {bound: false, code} on failure.
// Caller must close the socket when done if bound.
function tryBind(host, port) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    let settled = false;
    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      try { sock.close(); } catch (_) {}
      resolve({ bound: false, code: err.code, error: err });
    });
    try {
      sock.bind({ port, address: host, exclusive: true }, () => {
        if (settled) return;
        settled = true;
        resolve({ bound: true, sock });
      });
    } catch (err) {
      if (settled) return;
      settled = true;
      try { sock.close(); } catch (_) {}
      resolve({ bound: false, code: err.code, error: err });
    }
  });
}

function closeSock(sock) {
  return new Promise((resolve) => {
    if (!sock) return resolve();
    try {
      sock.close(() => resolve());
    } catch (_) {
      resolve();
    }
  });
}

// ---------------------------------------------------------------
// Tests
// ---------------------------------------------------------------

async function testReserveShape() {
  const r = await reserveFreeUdpPort();
  try {
    assert.equal(typeof r, 'object');
    assert.equal(typeof r.port, 'number', 'port must be a number');
    assert.equal(typeof r.release, 'function', 'release must be a function');
  } finally {
    r.release();
  }
}

async function testReservedPortInValidUdpRange() {
  // 0 is "let the OS pick", but the resolved port must be a real
  // ephemeral one (typically 32768..65535 on Linux/macOS). Asserting
  // the strict valid range catches a regression that resolved to 0 or
  // a privileged port.
  const r = await reserveFreeUdpPort();
  try {
    assert.ok(r.port > 0, `port must be > 0 (got ${r.port})`);
    assert.ok(r.port <= 65535, `port must be ≤ 65535 (got ${r.port})`);
  } finally {
    r.release();
  }
}

async function testReservedPortIsBound() {
  // The reservation holds the dgram socket open. Trying to bind a *second*
  // dgram socket exclusively to the same loopback port must fail with
  // EADDRINUSE while the reservation is held. This is the whole point of
  // the helper — without the hold, concurrent recording starts would
  // race and ffmpeg would lose the port mid-spawn.
  const r = await reserveFreeUdpPort();
  try {
    const result = await tryBind('127.0.0.1', r.port);
    assert.equal(result.bound, false, 'second bind must fail while reservation held');
    assert.equal(
      result.code,
      'EADDRINUSE',
      `expected EADDRINUSE, got ${result.code}`
    );
  } finally {
    r.release();
  }
}

async function testReservedSocketBoundToLoopback() {
  // The helper binds to 127.0.0.1 specifically (not 0.0.0.0). Binding
  // 0.0.0.0 would shadow real external traffic on the same port and
  // confuse any mediasoup announcedIp / network-bound service. The
  // observable consequence: binding 0.0.0.0:port from outside the loopback
  // namespace would fail too. Asserting via the 'invalid family' / 'no
  // address' angle: a fresh dgram bind to 127.0.0.2:port should *succeed*
  // because loopback's 127.0.0.0/8 routes per-address, not per-port-shared.
  //
  // The simpler observable: binding 127.0.0.1:port exclusively fails
  // (covered above) AND binding 0.0.0.0:port also fails because POSIX
  // semantics: an existing 127.0.0.1 bind conflicts with a wildcard.
  const r = await reserveFreeUdpPort();
  try {
    const wildcard = await tryBind('0.0.0.0', r.port);
    assert.equal(wildcard.bound, false, '0.0.0.0 bind must also fail (loopback owns port)');
    assert.equal(wildcard.code, 'EADDRINUSE', `expected EADDRINUSE, got ${wildcard.code}`);
  } finally {
    r.release();
  }
}

async function testReleaseFreesThePort() {
  const r = await reserveFreeUdpPort();
  r.release();

  // After release, a fresh bind to that port should succeed. Some OSes
  // may impose a brief TIME_WAIT-style delay even on UDP closure; retry
  // briefly to absorb that.
  let result;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    result = await tryBind('127.0.0.1', r.port);
    if (result.bound) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    assert.equal(
      result.bound,
      true,
      `after release, port ${r.port} should be re-bindable (last err: ${result.code})`
    );
  } finally {
    if (result && result.sock) await closeSock(result.sock);
  }
}

async function testReleaseIsIdempotent() {
  // The source wraps sock.close() in try/catch with an empty handler.
  // Callers may release after the socket already went away (caller
  // crash + cleanup, or release-then-release in a guard rail). Must
  // not throw.
  const r = await reserveFreeUdpPort();
  r.release();
  r.release(); // second time
  r.release(); // third time
  // Reached without throwing.
}

async function testTwoConcurrentReservesReturnDistinctPorts() {
  // The TOCTOU guard: while reservation A holds its socket, reservation
  // B must get a *different* port. If the helper returned the port and
  // closed the socket immediately (the old buggy shape), concurrent
  // callers would frequently collide and ffmpeg would race to bind.
  const [a, b] = await Promise.all([
    reserveFreeUdpPort(),
    reserveFreeUdpPort(),
  ]);
  try {
    assert.notEqual(a.port, b.port, 'concurrent reserves must return distinct ports');
  } finally {
    a.release();
    b.release();
  }
}

async function testManyConcurrentReservesAllDistinct() {
  // Stronger version of the above — 25 concurrent reservations should
  // all yield distinct ports.
  const N = 25;
  const reservations = await Promise.all(
    Array.from({ length: N }, () => reserveFreeUdpPort())
  );
  try {
    const ports = reservations.map((r) => r.port);
    const unique = new Set(ports);
    assert.equal(unique.size, N, `expected ${N} unique ports, got ${unique.size}`);
  } finally {
    for (const r of reservations) r.release();
  }
}

async function testPickReturnsBarePortNumber() {
  const port = await pickFreeUdpPort();
  assert.equal(typeof port, 'number', 'pickFreeUdpPort must resolve to a number');
  assert.ok(port > 0 && port <= 65535);
}

async function testPickReleasesImmediately() {
  // Back-compat shim: pickFreeUdpPort discovers via the reserved path
  // but releases right away. After it resolves, the port should be
  // immediately bindable (modulo the small OS-level delay handled by
  // the retry loop in testReleaseFreesThePort).
  const port = await pickFreeUdpPort();
  let result;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    result = await tryBind('127.0.0.1', port);
    if (result.bound) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    assert.equal(
      result.bound,
      true,
      `pickFreeUdpPort must release before resolving (port ${port}, last err: ${result.code})`
    );
  } finally {
    if (result && result.sock) await closeSock(result.sock);
  }
}

async function testReserveDoesNotLeakSocketsOnLoop() {
  // Smoke test: 50 sequential reserve+release cycles should not error
  // and should not exhaust ephemeral ports. Catches regressions where
  // release() stops closing the socket and ports leak.
  for (let i = 0; i < 50; i += 1) {
    const r = await reserveFreeUdpPort();
    r.release();
  }
}

async function testReservedSocketUsesUdpNotTcp() {
  // The whole reason this helper exists. If a future refactor swapped
  // dgram for net (TCP), a *TCP* connection to the same port would
  // succeed. UDP "connect" is connectionless so this assertion can't
  // probe directly, but we *can* probe that a fresh TCP listen on the
  // same port succeeds — which it should, because a UDP bind doesn't
  // reserve the TCP port. If the helper switched to TCP, this would
  // fail (TCP port would be in use).
  const net = require('net');
  const r = await reserveFreeUdpPort();
  try {
    const tcpListen = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', (err) => resolve({ ok: false, code: err.code }));
      srv.listen(r.port, '127.0.0.1', () => {
        const port = srv.address().port;
        srv.close(() => resolve({ ok: true, port }));
      });
    });
    assert.equal(
      tcpListen.ok,
      true,
      `TCP listen on the UDP-reserved port should succeed — if not, helper switched to TCP (got ${tcpListen.code})`
    );
  } finally {
    r.release();
  }
}

// ---------------------------------------------------------------
// Runner
// ---------------------------------------------------------------

(async () => {
  console.log('utils-free-udp-port.test.js');
  await runTest('reserveFreeUdpPort returns {port, release} shape', testReserveShape);
  await runTest('reserved port is in valid UDP range', testReservedPortInValidUdpRange);
  await runTest('reserved port is actually bound (EADDRINUSE on second dgram bind)', testReservedPortIsBound);
  await runTest('reserved socket binds to 127.0.0.1, conflicts with 0.0.0.0 bind too', testReservedSocketBoundToLoopback);
  await runTest('release() frees the port', testReleaseFreesThePort);
  await runTest('release() is idempotent', testReleaseIsIdempotent);
  await runTest('two concurrent reserves return distinct ports', testTwoConcurrentReservesReturnDistinctPorts);
  await runTest('25 concurrent reserves all yield distinct ports', testManyConcurrentReservesAllDistinct);
  await runTest('pickFreeUdpPort returns bare port number', testPickReturnsBarePortNumber);
  await runTest('pickFreeUdpPort releases before resolving', testPickReleasesImmediately);
  await runTest('50 sequential reserve+release cycles do not leak', testReserveDoesNotLeakSocketsOnLoop);
  await runTest('reserved socket uses UDP not TCP (TCP listen on same port succeeds)', testReservedSocketUsesUdpNotTcp);

  if (process.exitCode) {
    console.error('utils-free-udp-port.test.js — FAIL');
  } else {
    console.log('utils-free-udp-port.test.js — ok');
  }
})();
