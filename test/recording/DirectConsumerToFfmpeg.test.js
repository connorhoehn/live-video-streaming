'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { Writable } = require('stream');
const { DirectConsumerToFfmpeg } = require('../../src/recording/DirectConsumerToFfmpeg');
const { RtpReorderBuffer } = require('../../src/recording/RtpReorderBuffer');

// ── Fixtures ────────────────────────────────────────────────────────────────

function mkPkt(seq) {
  const buf = Buffer.alloc(12);
  buf[0] = 0x80;
  buf[1] = 96;
  buf.writeUInt16BE(seq & 0xffff, 2);
  return buf;
}

// FakeConsumer mimics mediasoup.Consumer's surface used by the bridge:
// .on('rtp', cb), .pause(), .resume(), .removeListener('rtp', cb).
class FakeConsumer extends EventEmitter {
  constructor() {
    super();
    this.paused = false;
    this.pauseCalls = 0;
    this.resumeCalls = 0;
  }
  async pause() { this.paused = true; this.pauseCalls++; }
  async resume() { this.paused = false; this.resumeCalls++; }
}

// FakeStdin: a Writable that records writes + can be put into backpressure
// mode (write returns false until drain() is emitted).
class FakeStdin extends Writable {
  constructor() {
    super({ highWaterMark: 1024 * 1024 });
    this.chunks = [];
    this._backpressure = false;
    this._closeCalled = false;
  }
  _write(chunk, _enc, cb) {
    this.chunks.push(Buffer.from(chunk));
    cb();
  }
  // Override write() so we can synthetically return false to simulate
  // backpressure regardless of the stream's actual buffer state.
  write(chunk, ...rest) {
    if (this._backpressure) {
      this.chunks.push(Buffer.from(chunk));
      return false;
    }
    return super.write(chunk, ...rest);
  }
  setBackpressure(on) {
    this._backpressure = on;
    if (!on) this.emit('drain');
  }
  end(...args) {
    this._closeCalled = true;
    return super.end(...args);
  }
}

function allFramedBytes(stdin) {
  return Buffer.concat(stdin.chunks);
}

// Decodes the framed stream back into a list of RTP packets so tests
// can assert on what ffmpeg would have parsed.
function parseFramed(stdin) {
  const all = allFramedBytes(stdin);
  const out = [];
  let i = 0;
  while (i + 2 <= all.length) {
    const len = all.readUInt16BE(i);
    i += 2;
    if (i + len > all.length) break;
    out.push(all.slice(i, i + len));
    i += len;
  }
  return out;
}

// ── Tests ──────────────────────────────────────────────────────────────────

async function testInOrderPassthrough() {
  const consumer = new FakeConsumer();
  const stdin = new FakeStdin();
  const bridge = new DirectConsumerToFfmpeg({ consumer, ffmpegStdin: stdin });
  bridge.start();
  for (let s = 100; s < 110; s++) consumer.emit('rtp', mkPkt(s));
  const parsed = parseFramed(stdin);
  assert.strictEqual(parsed.length, 10);
  for (let i = 0; i < 10; i++) {
    assert.strictEqual(parsed[i].readUInt16BE(2), 100 + i);
  }
  await bridge.stop();
}

async function testReorderWaitsForGap() {
  const consumer = new FakeConsumer();
  const stdin = new FakeStdin();
  const bridge = new DirectConsumerToFfmpeg({
    consumer, ffmpegStdin: stdin,
    reorderBuffer: new RtpReorderBuffer({ maxLate: 8 }),
  });
  bridge.start();
  consumer.emit('rtp', mkPkt(100));
  consumer.emit('rtp', mkPkt(102));  // gap — 101 missing
  let parsed = parseFramed(stdin);
  // Only 100 should have made it through.
  assert.strictEqual(parsed.length, 1);
  assert.strictEqual(parsed[0].readUInt16BE(2), 100);
  // 101 arrives — 101 + 102 drain.
  consumer.emit('rtp', mkPkt(101));
  parsed = parseFramed(stdin);
  assert.strictEqual(parsed.length, 3);
  assert.deepStrictEqual(parsed.map(p => p.readUInt16BE(2)), [100, 101, 102]);
  await bridge.stop();
}

async function testBackpressurePausesConsumer() {
  const consumer = new FakeConsumer();
  const stdin = new FakeStdin();
  const events = [];
  const bridge = new DirectConsumerToFfmpeg({
    consumer, ffmpegStdin: stdin,
    onEvent: (ev) => events.push(ev),
  });
  bridge.start();
  // Send one packet to seed the buffer + emit the first packet.
  consumer.emit('rtp', mkPkt(100));
  assert.strictEqual(consumer.paused, false);
  // Engage backpressure; next packet's write will return false.
  stdin.setBackpressure(true);
  consumer.emit('rtp', mkPkt(101));
  assert.strictEqual(consumer.paused, true);
  assert.strictEqual(consumer.pauseCalls, 1);
  assert.ok(events.includes('backpressure'));
  // Drain → consumer resumes, more packets flow.
  stdin.setBackpressure(false);
  // The drain event fires synchronously; the resume() call is async
  // but the paused flag flips synchronously inside _onDrain.
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(consumer.paused, false);
  assert.strictEqual(consumer.resumeCalls, 1);
  await bridge.stop();
}

async function testStdinErrorStopsIngestion() {
  const consumer = new FakeConsumer();
  const stdin = new FakeStdin();
  const bridge = new DirectConsumerToFfmpeg({ consumer, ffmpegStdin: stdin });
  bridge.start();
  consumer.emit('rtp', mkPkt(100));
  // Simulate ffmpeg crash — stdin closes/errors.
  stdin.emit('error', new Error('EPIPE'));
  // Further RTP should be ignored (no panic, no growth in chunks).
  const before = stdin.chunks.length;
  consumer.emit('rtp', mkPkt(101));
  assert.strictEqual(stdin.chunks.length, before);
  await bridge.stop();
}

async function testStopFlushesTailEvenWithGap() {
  const consumer = new FakeConsumer();
  const stdin = new FakeStdin();
  const bridge = new DirectConsumerToFfmpeg({
    consumer, ffmpegStdin: stdin,
    reorderBuffer: new RtpReorderBuffer({ maxLate: 8 }),
  });
  bridge.start();
  consumer.emit('rtp', mkPkt(100));
  consumer.emit('rtp', mkPkt(102));  // gap at 101
  // Before stop: 100 emitted, 102 still queued waiting for 101.
  let parsed = parseFramed(stdin);
  assert.strictEqual(parsed.length, 1);
  await bridge.stop();
  // After stop: 102 is force-flushed even though 101 never arrived.
  parsed = parseFramed(stdin);
  assert.strictEqual(parsed.length, 2);
  assert.strictEqual(parsed[1].readUInt16BE(2), 102);
  assert.ok(stdin._closeCalled);
}

async function testStatsExposeCounters() {
  const consumer = new FakeConsumer();
  const stdin = new FakeStdin();
  const bridge = new DirectConsumerToFfmpeg({ consumer, ffmpegStdin: stdin });
  bridge.start();
  for (let s = 1; s <= 5; s++) consumer.emit('rtp', mkPkt(s));
  const stats = bridge.stats();
  assert.strictEqual(stats.pushed, 5);
  assert.strictEqual(stats.popped, 5);
  assert.ok(stats.lastRtpAt > 0);
  await bridge.stop();
}

async function testDropEventFiresForMalformed() {
  const consumer = new FakeConsumer();
  const stdin = new FakeStdin();
  const events = [];
  const bridge = new DirectConsumerToFfmpeg({
    consumer, ffmpegStdin: stdin,
    onEvent: (ev, detail) => events.push({ ev, detail }),
  });
  bridge.start();
  consumer.emit('rtp', Buffer.alloc(5));  // malformed
  const drops = events.filter(e => e.ev === 'drop');
  assert.strictEqual(drops.length, 1);
  assert.strictEqual(drops[0].detail.reason, 'malformed');
  await bridge.stop();
}

async function testStartIsIdempotent() {
  const consumer = new FakeConsumer();
  const stdin = new FakeStdin();
  const bridge = new DirectConsumerToFfmpeg({ consumer, ffmpegStdin: stdin });
  bridge.start();
  bridge.start();
  // Should still only have one listener for 'rtp'.
  assert.strictEqual(consumer.listenerCount('rtp'), 1);
  await bridge.stop();
}

// ── Runner ─────────────────────────────────────────────────────────────────

const TESTS = [
  ['in-order packets framed + written', testInOrderPassthrough],
  ['reorder waits for gap', testReorderWaitsForGap],
  ['backpressure pauses consumer', testBackpressurePausesConsumer],
  ['stdin error stops ingestion', testStdinErrorStopsIngestion],
  ['stop flushes tail even with gap', testStopFlushesTailEvenWithGap],
  ['stats expose pushed/popped', testStatsExposeCounters],
  ['drop event fires for malformed', testDropEventFiresForMalformed],
  ['start is idempotent', testStartIsIdempotent],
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
