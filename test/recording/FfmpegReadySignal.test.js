'use strict';

const assert = require('assert');
const { PassThrough } = require('stream');
const { FfmpegReadySignal } = require('../../src/recording/FfmpegReadySignal');

// ── Tests ──────────────────────────────────────────────────────────────────

async function testResolvesOnInputZeroLine() {
  const stderr = new PassThrough();
  const signal = new FfmpegReadySignal({ stderr, timeoutMs: 500 });
  const p = signal.ready();
  stderr.write("ffmpeg version 7.1\n");
  stderr.write("[sdp @ 0x7fb50b005000] Estimating duration\n");
  stderr.write("Input #0, sdp, from '/tmp/x.sdp':\n");
  const line = await p;
  assert.match(line, /Input #0, sdp,/);
  assert.ok(signal.isResolved());
}

async function testResolvesOnStreamMappingLineWhenInputZeroMissing() {
  const stderr = new PassThrough();
  const signal = new FfmpegReadySignal({ stderr, timeoutMs: 500 });
  const p = signal.ready();
  stderr.write("Stream mapping:\n");
  const line = await p;
  assert.match(line, /Stream mapping/);
}

async function testRejectsOnAddressAlreadyInUse() {
  const stderr = new PassThrough();
  const signal = new FfmpegReadySignal({ stderr, timeoutMs: 500 });
  const p = signal.ready();
  stderr.write("[udp @ 0xabc] Address already in use\n");
  await assert.rejects(p, /Address already in use/);
  assert.ok(signal.failure());
}

async function testRejectsOnUnableToOpen() {
  const stderr = new PassThrough();
  const signal = new FfmpegReadySignal({ stderr, timeoutMs: 500 });
  const p = signal.ready();
  stderr.write("/tmp/missing.sdp: No such file or directory\n");
  await assert.rejects(p, /No such file or directory/);
}

async function testTimeoutFiresWhenSilent() {
  const stderr = new PassThrough();
  const signal = new FfmpegReadySignal({ stderr, timeoutMs: 50 });
  const start = Date.now();
  await assert.rejects(signal.ready(), /timeout after 50ms/);
  // Must have at least waited the timeout duration.
  assert.ok(Date.now() - start >= 50);
}

async function testHandlesChunkedLinesAcrossDataEvents() {
  const stderr = new PassThrough();
  const signal = new FfmpegReadySignal({ stderr, timeoutMs: 500 });
  const p = signal.ready();
  // Write a line split across multiple chunks — the parser must
  // accumulate until newline.
  stderr.write("Input ");
  stderr.write("#0, sdp");
  stderr.write(", from '/x.sdp':\n");
  const line = await p;
  assert.match(line, /Input #0, sdp/);
}

async function testOnLineSurfacesEveryLine() {
  const stderr = new PassThrough();
  const seen = [];
  const signal = new FfmpegReadySignal({
    stderr, timeoutMs: 500,
    onLine: (line) => seen.push(line),
  });
  const p = signal.ready();
  stderr.write("ffmpeg version 7.1\n");
  stderr.write("[sdp @ 0x...] Estimating duration\n");
  stderr.write("Input #0, sdp, from '/x.sdp':\n");
  await p;
  // Every line BEFORE ready (and the ready line itself) should have
  // fed through onLine.
  assert.strictEqual(seen.length, 3);
  assert.match(seen[0], /ffmpeg version/);
  assert.match(seen[2], /Input #0, sdp/);
}

async function testReadyIsIdempotent() {
  const stderr = new PassThrough();
  const signal = new FfmpegReadySignal({ stderr, timeoutMs: 500 });
  const p1 = signal.ready();
  const p2 = signal.ready();
  // Same promise reference — caller can await multiple times.
  assert.strictEqual(p1, p2);
  stderr.write("Input #0, sdp, from '/x.sdp':\n");
  await p1;
}

async function testRejectsWhenStderrClosesBeforeReady() {
  const stderr = new PassThrough();
  const signal = new FfmpegReadySignal({ stderr, timeoutMs: 500 });
  const p = signal.ready();
  stderr.write("starting up...\n");
  stderr.end();
  await assert.rejects(p, /stderr closed before ready signal/);
}

async function testThrowsOnMissingArgs() {
  assert.throws(() => new FfmpegReadySignal({}), /requires/);
  assert.throws(() => new FfmpegReadySignal(), /requires/);
}

// ── Runner ─────────────────────────────────────────────────────────────────

const TESTS = [
  ['resolves on "Input #0, sdp,"', testResolvesOnInputZeroLine],
  ['resolves on "Stream mapping" fallback', testResolvesOnStreamMappingLineWhenInputZeroMissing],
  ['rejects on "Address already in use"', testRejectsOnAddressAlreadyInUse],
  ['rejects on file-not-found', testRejectsOnUnableToOpen],
  ['timeout fires when silent', testTimeoutFiresWhenSilent],
  ['handles chunked lines across data events', testHandlesChunkedLinesAcrossDataEvents],
  ['onLine surfaces every line', testOnLineSurfacesEveryLine],
  ['ready() is idempotent', testReadyIsIdempotent],
  ['rejects when stderr closes before ready', testRejectsWhenStderrClosesBeforeReady],
  ['throws on missing constructor args', testThrowsOnMissingArgs],
];

async function main() {
  let passed = 0;
  for (const [name, fn] of TESTS) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
      passed++;
    } catch (e) {
      console.error(`FAIL  ${name}`);
      console.error('  ', e.message);
      if (e.stack) console.error(e.stack.split('\n').slice(0, 5).join('\n'));
    }
  }
  console.log(`\n${passed}/${TESTS.length} passed`);
  process.exit(passed === TESTS.length ? 0 : 1);
}

main();
