/**
 * FfmpegReadySignal — parses ffmpeg's stderr output looking for the
 * signal that all input UDP sockets have been bound. Used by the
 * recording pipeline to gate `consumer.resume()` until ffmpeg is
 * confirmed listening, eliminating the port-bind race that motivated
 * ADR-001.
 *
 * Why race-mitigation by stderr-parse vs FD inheritance:
 *   FD inheritance (pass a pre-bound dgram socket to ffmpeg via
 *   stdio) is theoretically cleaner but the `udp://?fd=N` URL is
 *   under-documented in ffmpeg and adds cross-platform fragility.
 *   The stderr-ready-signal approach uses ffmpeg's well-tested
 *   SDP-driven RTP demuxer path — every shipped mediasoup recording
 *   demo uses it. Node doesn't release the mediasoup consumer until
 *   ffmpeg confirms bind via stderr, so the race window is effectively
 *   zero from the perspective of packet flow.
 *
 * Signal we look for:
 *   ffmpeg with `-f sdp -i input.sdp` prints these stderr lines (in
 *   order) during input setup:
 *     [sdp @ 0x...] Estimating duration from bitrate, this may be inaccurate
 *     Input #0, sdp, from 'input.sdp':
 *       ...
 *       Stream #0:0: Video: vp8, ...
 *       Stream #0:1: Audio: opus, ...
 *   The "Input #0, sdp" line is emitted AFTER libavformat has opened
 *   the SDP and bound the underlying UDP sockets. We resolve on that
 *   line.
 *
 *   We also watch for hard failure lines (e.g. "Address already in
 *   use", "Connection refused", "Unable to open"). Those resolve the
 *   promise with the error rather than waiting for a timeout.
 *
 * Usage:
 *   const signal = new FfmpegReadySignal({ stderr: proc.stderr, timeoutMs: 5000 });
 *   try {
 *     await signal.ready();
 *     await consumer.resume();      // now safe to flow RTP
 *   } catch (e) {
 *     // bind failed; SIGKILL ffmpeg + retry with a different port
 *   }
 */

'use strict';

const READY_PATTERNS = [
  // libavformat prints this line after the SDP input has been opened,
  // which includes the UDP bind for every m= line. Most reliable.
  /Input #0, sdp,/,
  // Fallback — "Stream mapping" comes after Input # so it's strictly
  // later. Useful if -loglevel info hides the Input # line.
  /Stream mapping:/,
];

const FAILURE_PATTERNS = [
  /Address already in use/i,
  /Connection refused/i,
  /Unable to open/i,
  /Invalid data found when processing input/i,
  /Protocol not found/i,
  /No such file or directory/i,
];

class FfmpegReadySignal {
  /**
   * @param {object} opts
   * @param {NodeJS.ReadableStream} opts.stderr   ffmpeg child's stderr
   * @param {number} [opts.timeoutMs=5000]        cap on how long ready() may wait
   * @param {(line: string) => void} [opts.onLine] optional sink for every parsed line — useful
   *   for piping ffmpeg stderr to structured logs
   * @param {object} [opts.log]                   pino-style logger
   */
  constructor(opts) {
    if (!opts || !opts.stderr) {
      throw new Error('FfmpegReadySignal requires { stderr }');
    }
    this._stderr = opts.stderr;
    this._timeoutMs = opts.timeoutMs ?? 5000;
    this._onLine = opts.onLine ?? (() => {});
    this._log = opts.log ?? null;
    this._resolved = false;
    this._buffer = '';
    this._readyPromise = null;
    this._matchedLine = null;
    this._failure = null;
  }

  /**
   * Returns a promise that resolves when ffmpeg confirms bind, or
   * rejects if ffmpeg emits a known-failure pattern or the timeout
   * elapses. Idempotent — calling ready() multiple times returns the
   * same promise.
   */
  ready() {
    if (this._readyPromise) return this._readyPromise;

    this._readyPromise = new Promise((resolve, reject) => {
      let timer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this._stderr.removeListener('data', onData);
        this._stderr.removeListener('close', onClose);
        this._stderr.removeListener('error', onError);
      };

      const onData = (chunk) => {
        // ffmpeg's stderr is line-oriented but chunks can split lines.
        this._buffer += chunk.toString('utf8');
        let nl;
        while ((nl = this._buffer.indexOf('\n')) >= 0) {
          const line = this._buffer.slice(0, nl);
          this._buffer = this._buffer.slice(nl + 1);
          this._onLine(line);

          for (const pat of FAILURE_PATTERNS) {
            if (pat.test(line)) {
              this._failure = line;
              cleanup();
              return reject(new Error(`ffmpeg failed before ready: ${line}`));
            }
          }
          for (const pat of READY_PATTERNS) {
            if (pat.test(line)) {
              this._matchedLine = line;
              this._resolved = true;
              cleanup();
              return resolve(line);
            }
          }
        }
      };

      const onClose = () => {
        cleanup();
        if (!this._resolved) reject(new Error('ffmpeg stderr closed before ready signal'));
      };

      const onError = (err) => {
        cleanup();
        if (!this._resolved) reject(err);
      };

      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`FfmpegReadySignal timeout after ${this._timeoutMs}ms (no Input # or Stream mapping line)`));
      }, this._timeoutMs);

      this._stderr.on('data', onData);
      this._stderr.on('close', onClose);
      this._stderr.on('error', onError);
    });

    return this._readyPromise;
  }

  /** Diagnostic — what line proved readiness, if any. */
  matchedLine() { return this._matchedLine; }
  failure() { return this._failure; }
  isResolved() { return this._resolved; }
}

module.exports = { FfmpegReadySignal, READY_PATTERNS, FAILURE_PATTERNS };
