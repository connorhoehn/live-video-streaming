'use strict';

const assert = require('assert');
const { RtpReorderBuffer, seqCompare, readSeq } = require('../../src/recording/RtpReorderBuffer');

// ── Helpers ────────────────────────────────────────────────────────────────
// Build a minimal RTP packet with the given sequence number. Payload is
// 4 bytes — enough that header length checks pass + we can distinguish
// packets in assertions.
function mkPkt(seq, payloadHint = seq) {
  const buf = Buffer.alloc(16);
  // byte 0: V=2, P=0, X=0, CC=0 → 0x80
  buf[0] = 0x80;
  // byte 1: M=0, PT=96 (typical VP8 dynamic PT)
  buf[1] = 96;
  // bytes 2-3: seq (big-endian)
  buf.writeUInt16BE(seq & 0xffff, 2);
  // bytes 4-7: timestamp (unused here)
  buf.writeUInt32BE(0, 4);
  // bytes 8-11: SSRC (unused)
  buf.writeUInt32BE(0x12345678, 8);
  // bytes 12-15: payload (hint for distinguishing packets in tests)
  buf.writeUInt32BE(payloadHint, 12);
  return buf;
}

function payloadHint(pkt) {
  return pkt.readUInt32BE(12);
}

// ── seqCompare ─────────────────────────────────────────────────────────────

function testSeqCompareBasic() {
  assert.strictEqual(seqCompare(5, 4), 1);
  assert.strictEqual(seqCompare(4, 5), -1);
  assert.strictEqual(seqCompare(7, 7), 0);
}

function testSeqCompareWrap() {
  // 65535 → 0 is a forward step (newer)
  assert.strictEqual(seqCompare(0, 65535), 1);
  assert.strictEqual(seqCompare(65535, 0), -1);
  // 1 vs 65534 — across the wrap point. With +/-32768 window:
  // diff (1 - 65534 + 65536) % 65536 = 3 → 1 is 3 steps newer.
  assert.strictEqual(seqCompare(1, 65534), 1);
  assert.strictEqual(seqCompare(65534, 1), -1);
}

function testReadSeqRfcCompliant() {
  const p = mkPkt(0x1234);
  assert.strictEqual(readSeq(p), 0x1234);
  const p2 = mkPkt(0xffff);
  assert.strictEqual(readSeq(p2), 0xffff);
}

// ── Push/pop happy path ────────────────────────────────────────────────────

function testInOrderPassthrough() {
  const buf = new RtpReorderBuffer();
  for (let s = 100; s < 110; s++) buf.push(mkPkt(s));
  for (let s = 100; s < 110; s++) {
    const p = buf.pop();
    assert.ok(p, `expected packet at seq ${s}`);
    assert.strictEqual(payloadHint(p), s);
  }
  assert.strictEqual(buf.pop(), null);
  const stats = buf.stats();
  assert.strictEqual(stats.pushed, 10);
  assert.strictEqual(stats.popped, 10);
  assert.strictEqual(stats.droppedLate, 0);
  assert.strictEqual(stats.droppedOverflow, 0);
}

function testOutOfOrderReordered() {
  const buf = new RtpReorderBuffer({ maxLate: 8 });
  // Arrive in scrambled order: 100, 102, 101, 104, 103
  buf.push(mkPkt(100));
  buf.push(mkPkt(102));
  // First pop: 100 contiguous, then null (101 missing).
  assert.strictEqual(payloadHint(buf.pop()), 100);
  assert.strictEqual(buf.pop(), null);
  // 101 arrives — now 101, 102 can drain.
  buf.push(mkPkt(101));
  assert.strictEqual(payloadHint(buf.pop()), 101);
  assert.strictEqual(payloadHint(buf.pop()), 102);
  // 104 then 103.
  buf.push(mkPkt(104));
  buf.push(mkPkt(103));
  assert.strictEqual(payloadHint(buf.pop()), 103);
  assert.strictEqual(payloadHint(buf.pop()), 104);
  assert.strictEqual(buf.pop(), null);
}

// ── Drops ──────────────────────────────────────────────────────────────────

function testDropsLatePackets() {
  const dropped = [];
  const buf = new RtpReorderBuffer({ onDrop: (p, reason) => dropped.push({ seq: readSeq(p), reason }) });
  buf.push(mkPkt(100));
  buf.push(mkPkt(101));
  buf.pop(); buf.pop(); // emit 100, 101
  // Now 99 arrives — too late.
  buf.push(mkPkt(99));
  assert.strictEqual(dropped.length, 1);
  assert.strictEqual(dropped[0].seq, 99);
  assert.strictEqual(dropped[0].reason, 'late');
  assert.strictEqual(buf.stats().droppedLate, 1);
}

function testDropsDuplicates() {
  const dropped = [];
  const buf = new RtpReorderBuffer({ onDrop: (p, reason) => dropped.push({ seq: readSeq(p), reason }) });
  buf.push(mkPkt(100));
  buf.push(mkPkt(100));  // dup before any pop
  assert.strictEqual(dropped.length, 1);
  assert.strictEqual(dropped[0].reason, 'duplicate');
  assert.strictEqual(buf.stats().droppedLate, 1);
}

function testDropsMalformed() {
  const dropped = [];
  const buf = new RtpReorderBuffer({ onDrop: (p, reason) => dropped.push({ reason }) });
  buf.push(Buffer.alloc(5));  // way too short
  buf.push(null);             // not even a Buffer
  assert.strictEqual(dropped.length, 2);
  assert.deepStrictEqual(dropped.map(d => d.reason), ['malformed', 'malformed']);
}

// ── Overflow / force-emit ─────────────────────────────────────────────────

function testOverflowForcesEmit() {
  const gapEvents = [];
  const buf = new RtpReorderBuffer({ maxLate: 4, onGap: (ms) => gapEvents.push(ms) });
  // Push 5 packets with a gap at the head (101 missing).
  // 100 is the start so first packet establishes nextSeq=100.
  buf.push(mkPkt(100));
  assert.strictEqual(payloadHint(buf.pop()), 100);  // drain 100
  // Now nextSeq=101. Push 102..106 — head 102 isn't contiguous (101 missing).
  // Buffer fills (maxLate=4: 102,103,104,105). 106 triggers overflow → emits 102.
  for (let s = 102; s <= 106; s++) buf.push(mkPkt(s));
  assert.strictEqual(buf.stats().droppedOverflow, 1);
  assert.strictEqual(gapEvents.length, 1);
  // Next pop should yield the force-emitted 102.
  const overflowed = buf.pop();
  assert.strictEqual(payloadHint(overflowed), 102);
  // Then 103..106 drain contiguously now that nextSeq=103.
  assert.strictEqual(payloadHint(buf.pop()), 103);
  assert.strictEqual(payloadHint(buf.pop()), 104);
  assert.strictEqual(payloadHint(buf.pop()), 105);
  assert.strictEqual(payloadHint(buf.pop()), 106);
}

// ── Wraparound ─────────────────────────────────────────────────────────────

function testInOrderAcrossWrap() {
  const buf = new RtpReorderBuffer({ maxLate: 16 });
  // Stream that wraps: 65533, 65534, 65535, 0, 1, 2
  const seqs = [65533, 65534, 65535, 0, 1, 2];
  for (const s of seqs) buf.push(mkPkt(s));
  for (const s of seqs) {
    const p = buf.pop();
    assert.ok(p, `expected packet at seq ${s}`);
    assert.strictEqual(payloadHint(p), s);
  }
}

function testOutOfOrderAcrossWrap() {
  const buf = new RtpReorderBuffer({ maxLate: 16 });
  // Same wrap stream but scrambled: 65535, 65533, 0, 65534, 2, 1
  buf.push(mkPkt(65535));
  buf.push(mkPkt(65533));
  // After two pushes, head is 65533 + (next=65533) → emit.
  assert.strictEqual(payloadHint(buf.pop()), 65533);
  assert.strictEqual(buf.pop(), null);  // 65534 missing
  buf.push(mkPkt(0));
  buf.push(mkPkt(65534));
  // Now drain: 65534, 65535, 0
  assert.strictEqual(payloadHint(buf.pop()), 65534);
  assert.strictEqual(payloadHint(buf.pop()), 65535);
  assert.strictEqual(payloadHint(buf.pop()), 0);
  assert.strictEqual(buf.pop(), null);  // 1 missing
  buf.push(mkPkt(2));
  buf.push(mkPkt(1));
  assert.strictEqual(payloadHint(buf.pop()), 1);
  assert.strictEqual(payloadHint(buf.pop()), 2);
}

// ── Flush ──────────────────────────────────────────────────────────────────

function testFlushReturnsRemainingInOrder() {
  const buf = new RtpReorderBuffer({ maxLate: 8 });
  buf.push(mkPkt(50));
  buf.push(mkPkt(51));
  buf.push(mkPkt(53));  // gap — 52 missing
  buf.pop(); buf.pop();  // drain 50, 51
  // Flush should yield 53 even though there's a gap at 52.
  const tail = buf.flush();
  assert.strictEqual(tail.length, 1);
  assert.strictEqual(payloadHint(tail[0]), 53);
  // Stats reflect popped count.
  const stats = buf.stats();
  assert.strictEqual(stats.popped, 3);
  assert.strictEqual(stats.inFlight, 0);
}

function testFlushDrainsOverrideSlot() {
  const buf = new RtpReorderBuffer({ maxLate: 2 });
  buf.push(mkPkt(10));
  buf.pop();
  // gap — 11 never arrives; push 12, 13, 14 → 13 triggers overflow on 12
  buf.push(mkPkt(12));
  buf.push(mkPkt(13));
  buf.push(mkPkt(14));
  // override slot now has 12. flush should include 12 + 13 + 14.
  const tail = buf.flush();
  assert.deepStrictEqual(tail.map(payloadHint), [12, 13, 14]);
}

// ── Empty / cold buffer ────────────────────────────────────────────────────

function testEmptyPopReturnsNull() {
  const buf = new RtpReorderBuffer();
  assert.strictEqual(buf.pop(), null);
  assert.strictEqual(buf.stats().pushed, 0);
}

// ── Runner ─────────────────────────────────────────────────────────────────

const TESTS = [
  ['seqCompare basic', testSeqCompareBasic],
  ['seqCompare wraparound', testSeqCompareWrap],
  ['readSeq RFC-compliant', testReadSeqRfcCompliant],
  ['in-order packets pass through', testInOrderPassthrough],
  ['out-of-order packets reorder', testOutOfOrderReordered],
  ['drops late packets', testDropsLatePackets],
  ['drops duplicate seq', testDropsDuplicates],
  ['drops malformed', testDropsMalformed],
  ['overflow force-emits head', testOverflowForcesEmit],
  ['in-order across 16-bit wrap', testInOrderAcrossWrap],
  ['out-of-order across 16-bit wrap', testOutOfOrderAcrossWrap],
  ['flush returns remaining', testFlushReturnsRemainingInOrder],
  ['flush drains override slot', testFlushDrainsOverrideSlot],
  ['empty buffer pop returns null', testEmptyPopReturnsNull],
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
    }
  }
  console.log(`\n${passed}/${TESTS.length} passed`);
  process.exit(passed === TESTS.length ? 0 : 1);
}

main();
