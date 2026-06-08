/**
 * RtpReorderBuffer — small sequence-number reorder window for RTP packets
 * arriving via mediasoup `DirectTransport`'s `consumer.on('rtp', ...)`
 * callback.
 *
 * mediasoup's DirectTransport explicitly applies NO jitter buffer or
 * reordering before firing the 'rtp' event — the SFU is a packet
 * relay, not an RTP endpoint. Consumers that want a coherent byte
 * stream (e.g. ffmpeg fed via stdin) must reorder + drop late packets
 * themselves. Without this layer, ffmpeg gets out-of-order packets,
 * its built-in reorder window times out, and the recording shows
 * "Non-monotonic DTS" + dropped frames.
 *
 * Design notes:
 * - 16-bit seq wraparound: `nextSeq` is tracked modulo 65536 with the
 *   classic +/-32768 sliding window for "is this newer or older than
 *   what we expect."
 * - Re-uses ONE array sorted on insert. For an N=32 window the
 *   constant factor beats a min-heap; allocations per packet matter
 *   more than asymptotic cost at this scale.
 * - Bounded — if the buffer fills before the head gap closes, the
 *   oldest queued packet is force-emitted (with a discontinuity flag)
 *   so the buffer can drain. This keeps end-to-end latency bounded;
 *   we'd rather emit a packet ~30ms late than stall the whole stream
 *   waiting for one that may never arrive.
 *
 * Not handled here (intentional):
 * - Decryption: mediasoup decrypts SRTP before the DirectTransport
 *   callback, so packets here are plain RTP.
 * - NACK / RTX: if a packet is lost on the publisher side, the SFU
 *   already issued NACKs; by the time we see RTP it's the survivor
 *   set.
 * - Payload-type / codec: this is byte-level reordering only.
 */

'use strict';

const WRAP = 65536;
const HALF = 32768;

/**
 * Returns negative when `a` is older than `b`, positive when newer,
 * 0 when equal — accounting for 16-bit wraparound. Standard RFC 3550
 * comparison.
 */
function seqCompare(a, b) {
  const d = (a - b + WRAP) % WRAP;
  if (d === 0) return 0;
  return d < HALF ? 1 : -1;
}

function readSeq(rtpPacket) {
  // RTP header: byte 0 = V/P/X/CC, byte 1 = M/PT, bytes 2-3 = seq.
  // Big-endian 16-bit at offset 2.
  return rtpPacket.readUInt16BE(2);
}

class RtpReorderBuffer {
  /**
   * @param {object} opts
   * @param {number} [opts.maxLate=32]  — max in-flight reorder window.
   *   When full, the head is force-emitted to drain. LiveKit + Pion
   *   default 32 has been adequate for WebRTC RTP from Chromium/Firefox.
   * @param {(rtpPacket: Buffer, reason: string) => void} [opts.onDrop]
   *   Called for packets dropped as "too late" (arrived after their
   *   slot was already emitted) or "force-emit overflow."
   * @param {(gapMs: number) => void} [opts.onGap]
   *   Optional callback when a contiguous-emit run is interrupted by
   *   the buffer's force-emit. Surfaces mid-stream RTP loss to
   *   the metrics layer.
   */
  constructor(opts = {}) {
    this.maxLate = opts.maxLate ?? 32;
    this.onDrop = opts.onDrop ?? (() => {});
    this.onGap = opts.onGap ?? (() => {});

    /** Sorted-by-seq array of queued packets. Newest seq at the END. */
    this._queue = [];
    /** Expected next sequence number. Null until first packet. */
    this._nextSeq = null;
    /** Wall-clock of last `pop()` return — used to surface gap durations. */
    this._lastEmitMs = 0;

    this._stats = {
      pushed: 0,
      popped: 0,
      droppedLate: 0,
      droppedOverflow: 0,
    };
  }

  /**
   * Enqueue an RTP packet. Constant-time amortized.
   * @param {Buffer} rtpPacket  raw RTP (header + payload), at least 12 bytes
   */
  push(rtpPacket) {
    if (!Buffer.isBuffer(rtpPacket) || rtpPacket.length < 12) {
      // Malformed packet — drop silently rather than throw inside the
      // hot per-packet path. mediasoup wouldn't have given us this
      // shape, but defensive against test fixtures + future shape drift.
      this._stats.droppedLate++;
      this.onDrop(rtpPacket, 'malformed');
      return;
    }
    const seq = readSeq(rtpPacket);
    this._stats.pushed++;

    if (this._nextSeq === null) {
      // First packet — seed the expected counter.
      this._nextSeq = seq;
      this._queue.push({ seq, packet: rtpPacket });
      return;
    }

    // "Late" check is gated on whether we've actually emitted anything
    // yet. Until the first pop(), nextSeq is just a seed; we let it
    // slide backward so out-of-order packets at the very start of the
    // stream (common — RTP can arrive with a 1-2 packet swap right
    // after a join) end up in the right slot rather than getting
    // dropped. Once popped > 0, nextSeq is the strict floor.
    if (seqCompare(seq, this._nextSeq) < 0) {
      if (this._stats.popped === 0) {
        // Warmup: re-anchor nextSeq to the new lower bound.
        this._nextSeq = seq;
      } else {
        this._stats.droppedLate++;
        this.onDrop(rtpPacket, 'late');
        return;
      }
    }

    // Insert sorted by seq, accounting for wrap. Binary search would
    // be faster but at maxLate=32 a linear scan from the tail is
    // typically O(1) because RTP usually arrives in-order with rare
    // out-of-order swaps.
    let i = this._queue.length - 1;
    while (i >= 0 && seqCompare(this._queue[i].seq, seq) > 0) i--;
    // Duplicate seq → drop. Rare but possible under retransmits.
    if (i >= 0 && this._queue[i].seq === seq) {
      this._stats.droppedLate++;
      this.onDrop(rtpPacket, 'duplicate');
      return;
    }
    this._queue.splice(i + 1, 0, { seq, packet: rtpPacket });

    // Overflow guard. When the buffer is full, force-emit the head
    // (lowest seq) regardless of contiguity. This bounds end-to-end
    // latency at maxLate * packet-interval (~600ms for 32 packets at
    // 50pps audio). Discontinuity is signaled via onGap.
    if (this._queue.length > this.maxLate) {
      const dropped = this._queue.shift();
      this._stats.droppedOverflow++;
      // Re-anchor nextSeq to one past the force-emitted packet so the
      // contiguous-pop loop can resume.
      this._nextSeq = (dropped.seq + 1) % WRAP;
      this.onGap(this._gapMs());
      // The force-emitted packet is now "consumed" from the buffer's
      // perspective; surface it to the caller via the next pop().
      // We re-insert it at position 0 with a sentinel — but actually
      // it's cleaner to return it directly via a second-return-channel.
      // Implementation choice: push it back to a one-slot "ready" lane.
      this._readyOverride = dropped.packet;
    }
  }

  /**
   * Drain one contiguous packet, or return null if the head is gapped
   * and the buffer isn't full yet. Caller loops:
   *   while ((p = buf.pop())) ffmpegStdin.write(p);
   */
  pop() {
    if (this._readyOverride) {
      const p = this._readyOverride;
      this._readyOverride = null;
      this._stats.popped++;
      this._lastEmitMs = Date.now();
      return p;
    }
    if (this._queue.length === 0) return null;
    const head = this._queue[0];
    if (this._nextSeq === null || seqCompare(head.seq, this._nextSeq) !== 0) {
      // Head is not the next expected packet — gap. Caller must wait
      // for either the gap-filling packet or buffer overflow.
      return null;
    }
    this._queue.shift();
    this._nextSeq = (head.seq + 1) % WRAP;
    this._stats.popped++;
    this._lastEmitMs = Date.now();
    return head.packet;
  }

  /**
   * Drain everything remaining on shutdown — used during stopRecording
   * to flush the tail of a stream before closing ffmpeg.stdin.
   * Returns packets in seq order (gaps already collapsed). Drains the
   * override slot first.
   */
  flush() {
    const out = [];
    if (this._readyOverride) {
      out.push(this._readyOverride);
      this._readyOverride = null;
    }
    for (const e of this._queue) out.push(e.packet);
    this._queue.length = 0;
    this._stats.popped += out.length;
    return out;
  }

  /** Snapshot of pushed/popped/dropped counters. Cheap. */
  stats() {
    return {
      ...this._stats,
      inFlight: this._queue.length + (this._readyOverride ? 1 : 0),
      nextSeq: this._nextSeq,
    };
  }

  _gapMs() {
    if (this._lastEmitMs === 0) return 0;
    return Date.now() - this._lastEmitMs;
  }
}

module.exports = { RtpReorderBuffer, seqCompare, readSeq };
