/**
 * DirectConsumerToFfmpeg — bridges a mediasoup `DirectTransport`
 * `Consumer`'s `'rtp'` event stream to an ffmpeg child process's
 * stdin, with sequence-number reorder + backpressure.
 *
 * Flow:
 *   consumer.on('rtp', pkt)
 *     → RtpReorderBuffer.push(pkt)
 *     → loop: while (p = buf.pop()) ffmpegStdin.write(<RTP framing> p)
 *     → if write returns false → consumer.pause(); resume on 'drain'
 *
 * ffmpeg input mode is `-f rtp -i pipe:0`. ffmpeg's RTP demuxer
 * expects framed packets on the byte stream, but its `pipe:` parser
 * (libavformat/rtpdec.c) is designed for one packet per read() call.
 * Since `pipe:` is a byte stream, we MUST frame each packet with a
 * 2-byte big-endian length prefix (the "length-prefixed RTP over TCP"
 * convention from RFC 4571). ffmpeg auto-detects this framing when
 * the input protocol is `rtp_mpegts` or with `?listen_timeout` flags
 * on tcp:// inputs; for pipe: input we explicitly use that framing.
 *
 * The simpler alternative is to use `udp://` with FD inheritance —
 * but that brings back the TOCTOU race ADR-001 is designed to avoid.
 *
 * Lifecycle:
 *   const bridge = new DirectConsumerToFfmpeg({ consumer, ffmpegStdin, reorderBuffer });
 *   bridge.start();      // attach listeners
 *   ...
 *   await bridge.stop(); // flush, close stdin
 */

'use strict';

const { RtpReorderBuffer } = require('./RtpReorderBuffer');

class DirectConsumerToFfmpeg {
  /**
   * @param {object} opts
   * @param {mediasoup.Consumer} opts.consumer  on a DirectTransport
   * @param {NodeJS.WritableStream} opts.ffmpegStdin  ffmpeg child's stdin
   * @param {RtpReorderBuffer} [opts.reorderBuffer]  defaults to new buffer with maxLate=32
   * @param {(event: 'rtp'|'gap'|'backpressure'|'drain'|'drop', detail?: any) => void} [opts.onEvent]
   *   Lifecycle event hook used by RecordingManager to populate
   *   prom-client metrics (sfu_recording_rtp_gap_ms,
   *   sfu_recording_reorder_drops_total, etc).
   * @param {object} [opts.log]  pino-style logger (info/warn/error). Optional.
   */
  constructor(opts) {
    if (!opts || !opts.consumer || !opts.ffmpegStdin) {
      throw new Error('DirectConsumerToFfmpeg requires { consumer, ffmpegStdin }');
    }
    this._consumer = opts.consumer;
    this._stdin = opts.ffmpegStdin;
    this._onEvent = opts.onEvent ?? (() => {});
    this._log = opts.log ?? null;
    this._reorder = opts.reorderBuffer ?? new RtpReorderBuffer({
      maxLate: 32,
      onDrop: (_pkt, reason) => this._onEvent('drop', { reason }),
      onGap: (gapMs) => this._onEvent('gap', { gapMs }),
    });
    this._started = false;
    this._stopping = false;
    this._paused = false;
    this._lastRtpAt = 0;
  }

  start() {
    if (this._started) return;
    this._started = true;
    // mediasoup forwards every RTP packet for this consumer as a Buffer.
    // The packet is the raw RTP (header + payload), already SRTP-decrypted.
    this._consumer.on('rtp', this._onRtp);
    // Drain → resume the consumer (backpressure release).
    this._stdin.on('drain', this._onDrain);
    // Defensive — if ffmpeg dies or stdin closes from the other side,
    // we should stop ingesting RTP rather than throwing on every write.
    this._stdin.on('error', this._onStdinError);
    this._stdin.on('close', this._onStdinClose);
  }

  // Bound to `this` so addListener/removeListener references match.
  _onRtp = (rtpPacket) => {
    if (this._stopping) return;
    this._lastRtpAt = Date.now();
    this._onEvent('rtp');
    this._reorder.push(rtpPacket);
    this._drainReorder();
  };

  _onDrain = () => {
    if (this._stopping) return;
    if (this._paused) {
      this._paused = false;
      // mediasoup consumer.resume() is async; fire-and-forget. While
      // it's resolving, no harm — packets resume from the worker.
      this._consumer.resume().catch((err) => {
        if (this._log) this._log.warn({ err: err && err.message }, 'consumer.resume() failed');
      });
      this._onEvent('drain');
    }
    // Drain any backlog now that the pipe accepts writes again.
    this._drainReorder();
  };

  _onStdinError = (err) => {
    if (this._log) this._log.warn({ err: err && err.message }, 'ffmpeg stdin error');
    // Stop accepting RTP so we don't pile up packets pointing at a
    // broken pipe. The owner (RecordingManager) will react to the
    // ffmpeg process's `exit` event separately.
    this._stopping = true;
  };

  _onStdinClose = () => {
    this._stopping = true;
  };

  /**
   * Drain the reorder buffer into ffmpeg's stdin. Each contiguous
   * packet is framed RFC 4571-style (2-byte BE length prefix + RTP)
   * so ffmpeg's `-f rtp -i pipe:0` demuxer can parse boundaries.
   *
   * Returns when either (a) the reorder buffer head is gapped, or (b)
   * stdin.write returns false signaling backpressure.
   */
  _drainReorder() {
    if (this._paused || this._stopping) return;
    let pkt;
    while ((pkt = this._reorder.pop())) {
      if (!this._writeFramed(pkt)) {
        // Backpressure — pause the mediasoup consumer to stop more
        // RTP from arriving while we wait for 'drain'. The reorder
        // buffer is bounded so even if pause is slow we won't grow
        // unbounded.
        this._paused = true;
        this._consumer.pause().catch((err) => {
          if (this._log) this._log.warn({ err: err && err.message }, 'consumer.pause() failed');
        });
        this._onEvent('backpressure');
        return;
      }
    }
  }

  /**
   * Write one RTP packet to stdin with RFC 4571 length framing. Returns
   * the underlying stdin.write() return value (false = needs drain).
   */
  _writeFramed(rtpPacket) {
    if (rtpPacket.length > 0xffff) {
      // Shouldn't happen for RTP-over-UDP packets (MTU-bounded), but
      // safer to drop than to corrupt the frame stream.
      this._onEvent('drop', { reason: 'oversize' });
      return true;
    }
    const header = Buffer.allocUnsafe(2);
    header.writeUInt16BE(rtpPacket.length, 0);
    // Two writes preserve the contract — the stream guarantees order,
    // and combining into one Buffer copy is more expensive at 50 pps
    // than the two-write penalty.
    this._stdin.write(header);
    return this._stdin.write(rtpPacket);
  }

  /**
   * Flush the reorder buffer's tail + close stdin gracefully so ffmpeg
   * can finalize its moov atom. Caller awaits this before reaping
   * the ffmpeg process.
   */
  async stop() {
    if (!this._started || this._stopping) {
      this._stopping = true;
      return;
    }
    this._stopping = true;
    this._consumer.removeListener('rtp', this._onRtp);
    // Final tail flush — even if there's a gap, push everything we
    // have so ffmpeg gets the trailing frames.
    const tail = this._reorder.flush();
    for (const pkt of tail) this._writeFramed(pkt);
    // Best-effort end. If stdin already errored/closed, this is a no-op.
    try { this._stdin.end(); } catch (_) { /* ignore */ }
    // Detach the drain/error listeners — we're done with the pipe.
    this._stdin.removeListener('drain', this._onDrain);
    this._stdin.removeListener('error', this._onStdinError);
    this._stdin.removeListener('close', this._onStdinClose);
  }

  /** Snapshot for metrics + diagnostics. */
  stats() {
    return {
      ...this._reorder.stats(),
      lastRtpAt: this._lastRtpAt,
      paused: this._paused,
      stopping: this._stopping,
    };
  }
}

module.exports = { DirectConsumerToFfmpeg };
