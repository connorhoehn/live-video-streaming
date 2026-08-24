/**
 * DirectConsumerToUdp — bridges a mediasoup `DirectTransport` consumer's
 * `'rtp'` event stream to an ffmpeg child process via UDP loopback,
 * with sequence-number reorder + backpressure-via-pause.
 *
 * Architecture (ADR-001 amendment 2026-06-08):
 *
 *   mediasoup-worker (C++)
 *     └→ DirectTransport.consume()
 *          └→ consumer.on('rtp', Buffer)       [Node hot path]
 *                  │
 *                  ▼ dgram.send()
 *           127.0.0.1:<ffmpeg-port>           [in-process UDP loopback]
 *                  │
 *                  ▼
 *           ffmpeg -f sdp -i input.sdp        [separate process]
 *
 * Why UDP loopback and not stdin-pipe (the original Wave 2.2 design):
 *   ffmpeg's libavformat/rtpdec.c `ff_rtp_parse_packet` accepts ONE
 *   pre-demarcated RTP packet per call. There is no byte-stream
 *   parser in upstream ffmpeg — RFC 4571 length-prefixed framing is
 *   only consumed by `rtsp.c` for `rtsp://` URLs. The `-f rtp -i
 *   pipe:0` path has no parser code, so it cannot be made to work.
 *   Verified by 5-agent research pass 2026-06-08 (see
 *   .agent/ADR-001-AMENDMENT-2026-06-08.md). UDP loopback is the
 *   path every working mediasoup recording demo uses.
 *
 * Why this isn't a regression to the original bug:
 *   The OLD failing path had mediasoup-worker (C++) sending UDP to
 *   ports ffmpeg might not have bound yet. The race was between
 *   port-release and ffmpeg-bind, AND the consumer was resumed on a
 *   blind timer regardless of ffmpeg readiness. In THIS design Node
 *   is the sender; Node waits for an ffmpeg-ready signal (see
 *   FfmpegReadySignal.js) BEFORE calling consumer.resume(). Packets
 *   only flow after ffmpeg's listener socket is confirmed bound.
 *
 * Backpressure model:
 *   UDP itself doesn't backpressure — `dgram.send()` returns
 *   immediately and packets that the receiver can't keep up with
 *   are silently dropped at the OS socket buffer. Backpressure is
 *   driven by the reorder buffer's fill level: when the buffer
 *   reaches `pauseAtFillLevel`, we call `consumer.pause()`. The
 *   buffer drains as packets get sent, and at `resumeAtFillLevel`
 *   we resume. This keeps ffmpeg's UDP queue from saturating under
 *   bursty input.
 */

'use strict';

const dgram = require('dgram');
const { RtpReorderBuffer } = require('./RtpReorderBuffer');

class DirectConsumerToUdp {
  /**
   * @param {object} opts
   * @param {mediasoup.Consumer} opts.consumer  on a DirectTransport
   * @param {number} opts.destPort              ffmpeg's bound UDP port
   * @param {string} [opts.destHost='127.0.0.1']
   * @param {dgram.Socket} [opts.sendSocket]    pre-created sender socket; if omitted, one is created
   * @param {RtpReorderBuffer} [opts.reorderBuffer]
   * @param {number} [opts.pauseAtFillLevel=128]  pause consumer when reorder backlog reaches this
   * @param {number} [opts.resumeAtFillLevel=32]  resume consumer when backlog drains below this
   * @param {(event: string, detail?: object) => void} [opts.onEvent]
   *   Metrics hook — 'rtp', 'send', 'gap', 'drop', 'pause', 'resume', 'send-error'.
   * @param {object} [opts.log]  pino-style logger (info/warn/error). Optional.
   */
  constructor(opts) {
    if (!opts || !opts.consumer || typeof opts.destPort !== 'number') {
      throw new Error('DirectConsumerToUdp requires { consumer, destPort }');
    }
    this._consumer = opts.consumer;
    this._destPort = opts.destPort;
    this._destHost = opts.destHost ?? '127.0.0.1';
    this._onEvent = opts.onEvent ?? (() => {});
    this._log = opts.log ?? null;
    this._pauseAtFill = opts.pauseAtFillLevel ?? 128;
    this._resumeAtFill = opts.resumeAtFillLevel ?? 32;

    // Sender socket — Node binds to an ephemeral port for outgoing
    // packets. We don't care which source port the kernel picks; ffmpeg
    // only reads the destination port from the SDP.
    this._sendSocket = opts.sendSocket ?? dgram.createSocket('udp4');
    this._ownsSocket = !opts.sendSocket;

    this._reorder = opts.reorderBuffer ?? new RtpReorderBuffer({
      maxLate: 32,
      onDrop: (_pkt, reason) => this._onEvent('drop', { reason }),
      onGap: (gapMs) => this._onEvent('gap', { gapMs }),
    });

    this._started = false;
    this._stopping = false;
    this._paused = false;
    this._lastRtpAt = 0;
    this._lastSendErrorAt = 0;
    this._sendErrorCount = 0;
  }

  start() {
    if (this._started) return;
    this._started = true;
    this._consumer.on('rtp', this._onRtp);
  }

  _onRtp = (rtpPacket) => {
    if (this._stopping) return;
    this._lastRtpAt = Date.now();
    this._onEvent('rtp');
    // COPY the packet before it leaves this callback. mediasoup's
    // PayloadChannel hands 'rtp' listeners a VIEW into its reused
    // receive buffer — the bytes are only guaranteed valid
    // synchronously within this event callback. Both the reorder
    // buffer (holds packets across ticks whenever a seq gap is open)
    // and dgram.send() (async — the kernel copy can land after this
    // callback returns; Node docs: "the buffer must not be modified
    // until the callback is invoked") outlive that window. One
    // ~1200-byte copy per packet is noise next to a silent-corruption
    // class of bug.
    this._reorder.push(Buffer.from(rtpPacket));
    this._drainAndMaybePause();
  };

  _drainAndMaybePause() {
    if (this._stopping) return;
    // Drain everything contiguous from the reorder buffer.
    let pkt;
    while ((pkt = this._reorder.pop())) {
      this._sendSocket.send(pkt, this._destPort, this._destHost, this._onSendErr);
      this._onEvent('send');
    }

    // Backpressure: if the reorder buffer is holding too many packets
    // waiting for a gap to fill, the producer is outpacing our send
    // path. Pause the mediasoup consumer to halt forwarding at the
    // worker boundary. This is the ONLY backpressure mechanism that
    // works on a UDP-loopback path — the sender's `dgram.send` doesn't
    // backpressure and the kernel UDP queue silently drops on overflow.
    const fill = this._reorder.stats().inFlight;
    if (!this._paused && fill >= this._pauseAtFill) {
      this._paused = true;
      this._consumer.pause().catch((err) => {
        if (this._log) this._log.warn({ err: err && err.message }, 'consumer.pause() failed');
      });
      this._onEvent('pause', { fillLevel: fill });
    }
  }

  _onSendErr = (err) => {
    if (!err) return;
    // Don't log every error — under packet storms the loopback buffer
    // can EWOULDBLOCK. Rate-limit log spam; surface to metrics.
    this._sendErrorCount++;
    this._onEvent('send-error', { error: err.code || err.message });
    const now = Date.now();
    if (this._log && now - this._lastSendErrorAt > 1000) {
      this._lastSendErrorAt = now;
      this._log.warn({ err: err.message, count: this._sendErrorCount }, 'dgram send error');
    }
  };

  /**
   * Called periodically by a tick loop to release backpressure once
   * the reorder buffer has drained. Caller responsibility because the
   * reorder buffer only drains on push() events; if RTP stops arriving
   * the buffer stays full and pause stays on forever without external
   * polling.
   *
   * Cheaper alternative: call this opportunistically in the _onRtp
   * handler — already done.
   */
  maybeResume() {
    if (this._paused && this._reorder.stats().inFlight <= this._resumeAtFill) {
      this._paused = false;
      this._consumer.resume().catch((err) => {
        if (this._log) this._log.warn({ err: err && err.message }, 'consumer.resume() failed');
      });
      this._onEvent('resume');
    }
  }

  /**
   * Drain the reorder buffer, send any final packets, close our
   * sender socket if we created it. Caller is responsible for the
   * ffmpeg lifecycle (SIGTERM → wait for moov flush).
   */
  async stop() {
    if (!this._started || this._stopping) {
      this._stopping = true;
      return;
    }
    this._stopping = true;
    this._consumer.removeListener('rtp', this._onRtp);

    // Final tail flush — any reorder-buffered packets get sent even
    // if they're behind a gap that will never close. Await the
    // callbacks BEFORE closing the socket; otherwise an immediate
    // close() can drop in-flight packets that the kernel hasn't yet
    // committed to the loopback queue.
    const tail = this._reorder.flush();
    await Promise.all(tail.map((pkt) => new Promise((resolve) => {
      this._sendSocket.send(pkt, this._destPort, this._destHost, (err) => {
        if (err) this._onSendErr(err);
        resolve();
      });
    })));

    if (this._ownsSocket) {
      try { this._sendSocket.close(); } catch (_) { /* idempotent */ }
    }
  }

  stats() {
    return {
      ...this._reorder.stats(),
      lastRtpAt: this._lastRtpAt,
      sendErrors: this._sendErrorCount,
      paused: this._paused,
      stopping: this._stopping,
      destPort: this._destPort,
    };
  }
}

module.exports = { DirectConsumerToUdp };
