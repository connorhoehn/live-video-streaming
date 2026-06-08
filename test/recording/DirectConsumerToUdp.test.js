'use strict';

const assert = require('assert');
const dgram = require('dgram');
const { EventEmitter } = require('events');
const { DirectConsumerToUdp } = require('../../src/recording/DirectConsumerToUdp');
const { RtpReorderBuffer } = require('../../src/recording/RtpReorderBuffer');

// ── Fixtures ────────────────────────────────────────────────────────────────

function mkPkt(seq, payloadHint = seq) {
  const buf = Buffer.alloc(16);
  buf[0] = 0x80; buf[1] = 96;
  buf.writeUInt16BE(seq & 0xffff, 2);
  buf.writeUInt32BE(0, 4);
  buf.writeUInt32BE(0x12345678, 8);
  buf.writeUInt32BE(payloadHint, 12);
  return buf;
}

function payloadHint(p) { return p.readUInt32BE(12); }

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

/** Bind a UDP listener on 127.0.0.1, return { socket, port, received }
 *  where received[] accumulates inbound packets. */
async function openReceiver() {
  const sock = dgram.createSocket('udp4');
  const received = [];
  sock.on('message', (msg) => received.push(Buffer.from(msg)));
  await new Promise((res, rej) => {
    sock.once('error', rej);
    sock.bind(0, '127.0.0.1', res);
  });
  const port = sock.address().port;
  return { socket: sock, port, received };
}

function waitForReceivedCount(received, target, timeoutMs = 1000) {
  return new Promise((res, rej) => {
    const start = Date.now();
    const check = () => {
      if (received.length >= target) return res();
      if (Date.now() - start > timeoutMs) return rej(new Error(`only got ${received.length}/${target} after ${timeoutMs}ms`));
      setImmediate(check);
    };
    check();
  });
}

// ── Tests ──────────────────────────────────────────────────────────────────

async function testInOrderForwardsViaUdp() {
  const recv = await openReceiver();
  const consumer = new FakeConsumer();
  const bridge = new DirectConsumerToUdp({ consumer, destPort: recv.port });
  bridge.start();
  for (let s = 100; s < 110; s++) consumer.emit('rtp', mkPkt(s));
  await waitForReceivedCount(recv.received, 10);
  for (let i = 0; i < 10; i++) {
    assert.strictEqual(payloadHint(recv.received[i]), 100 + i);
  }
  await bridge.stop();
  recv.socket.close();
}

async function testReorderHoldsGap() {
  const recv = await openReceiver();
  const consumer = new FakeConsumer();
  const bridge = new DirectConsumerToUdp({
    consumer, destPort: recv.port,
    reorderBuffer: new RtpReorderBuffer({ maxLate: 8 }),
  });
  bridge.start();
  consumer.emit('rtp', mkPkt(100));
  consumer.emit('rtp', mkPkt(102));  // gap at 101
  await waitForReceivedCount(recv.received, 1);
  assert.strictEqual(payloadHint(recv.received[0]), 100);
  // 101 arrives → 101+102 drain
  consumer.emit('rtp', mkPkt(101));
  await waitForReceivedCount(recv.received, 3);
  assert.deepStrictEqual(
    recv.received.map(payloadHint).slice(0, 3),
    [100, 101, 102]
  );
  await bridge.stop();
  recv.socket.close();
}

async function testBackpressurePausesConsumer() {
  const recv = await openReceiver();
  const consumer = new FakeConsumer();
  const events = [];
  const bridge = new DirectConsumerToUdp({
    consumer, destPort: recv.port,
    pauseAtFillLevel: 4, resumeAtFillLevel: 1,
    reorderBuffer: new RtpReorderBuffer({ maxLate: 16 }),
    onEvent: (ev, d) => events.push({ ev, d }),
  });
  bridge.start();
  // Build a gap by withholding seq 100 → reorder buffer keeps filling.
  for (let s = 101; s <= 105; s++) consumer.emit('rtp', mkPkt(s));
  // Reorder buffer holds 5 packets (head 101 is gap from nextSeq null);
  // wait, the FIRST push seeds nextSeq=101. So 101 head is contiguous.
  // Let me seed properly: send 100 first, then GAP, then build up.
  // Actually the warmup logic lets the first push set nextSeq, so 101
  // becomes head, pops immediately. Need to engineer the gap properly:
  await bridge.stop();
  recv.socket.close();
  // Re-do: trigger the first emit + pop, then create a real gap.
  const recv2 = await openReceiver();
  const consumer2 = new FakeConsumer();
  const events2 = [];
  const bridge2 = new DirectConsumerToUdp({
    consumer: consumer2, destPort: recv2.port,
    pauseAtFillLevel: 3, resumeAtFillLevel: 1,
    reorderBuffer: new RtpReorderBuffer({ maxLate: 16 }),
    onEvent: (ev, d) => events2.push({ ev, d }),
  });
  bridge2.start();
  consumer2.emit('rtp', mkPkt(50));  // seeds nextSeq=50, emits 50
  await waitForReceivedCount(recv2.received, 1);
  // Now create a gap by withholding 51, pile up 52..55 — that's 4 in
  // flight, exceeds pauseAtFillLevel=3.
  for (let s = 52; s <= 55; s++) consumer2.emit('rtp', mkPkt(s));
  // Pause should have fired.
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(consumer2.paused, true, 'consumer should be paused under backlog');
  assert.ok(events2.some(e => e.ev === 'pause'));
  // Fill the gap → drain → resume
  consumer2.emit('rtp', mkPkt(51));
  bridge2.maybeResume();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(consumer2.paused, false, 'consumer should resume after backlog drains');
  await bridge2.stop();
  recv2.socket.close();
}

async function testStopFlushesTail() {
  const recv = await openReceiver();
  const consumer = new FakeConsumer();
  const bridge = new DirectConsumerToUdp({
    consumer, destPort: recv.port,
    reorderBuffer: new RtpReorderBuffer({ maxLate: 8 }),
  });
  bridge.start();
  consumer.emit('rtp', mkPkt(100));
  consumer.emit('rtp', mkPkt(102));  // gap at 101
  await waitForReceivedCount(recv.received, 1);
  await bridge.stop();
  // Tail flush: 102 should arrive on the wire even with the gap.
  await waitForReceivedCount(recv.received, 2);
  assert.strictEqual(payloadHint(recv.received[1]), 102);
  recv.socket.close();
}

async function testStatsExposeCounters() {
  const recv = await openReceiver();
  const consumer = new FakeConsumer();
  const bridge = new DirectConsumerToUdp({ consumer, destPort: recv.port });
  bridge.start();
  for (let s = 1; s <= 5; s++) consumer.emit('rtp', mkPkt(s));
  await waitForReceivedCount(recv.received, 5);
  const stats = bridge.stats();
  assert.strictEqual(stats.pushed, 5);
  assert.strictEqual(stats.popped, 5);
  assert.ok(stats.lastRtpAt > 0);
  assert.strictEqual(stats.destPort, recv.port);
  await bridge.stop();
  recv.socket.close();
}

async function testStartIdempotent() {
  const recv = await openReceiver();
  const consumer = new FakeConsumer();
  const bridge = new DirectConsumerToUdp({ consumer, destPort: recv.port });
  bridge.start();
  bridge.start();
  assert.strictEqual(consumer.listenerCount('rtp'), 1);
  await bridge.stop();
  recv.socket.close();
}

async function testThrowsOnMissingArgs() {
  assert.throws(() => new DirectConsumerToUdp({}), /requires/);
  assert.throws(() => new DirectConsumerToUdp({ consumer: new FakeConsumer() }), /requires/);
  assert.throws(() => new DirectConsumerToUdp({ destPort: 1234 }), /requires/);
}

// ── Runner ─────────────────────────────────────────────────────────────────

const TESTS = [
  ['in-order packets forward via UDP', testInOrderForwardsViaUdp],
  ['reorder holds for gap, drains on fill', testReorderHoldsGap],
  ['backpressure pauses + resumes consumer', testBackpressurePausesConsumer],
  ['stop flushes reorder tail through socket', testStopFlushesTail],
  ['stats expose counters', testStatsExposeCounters],
  ['start is idempotent', testStartIdempotent],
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
      if (e.stack) console.error(e.stack.split('\n').slice(0, 6).join('\n'));
    }
  }
  console.log(`\n${passed}/${TESTS.length} passed`);
  process.exit(passed === TESTS.length ? 0 : 1);
}

main();
