import { TypedEmitter } from './emitter.js';

/**
 * LvsTrack wraps a single MediaStreamTrack with the RTCPeerConnection
 * that produced it, exposing a typed kind ('audio' | 'video' | 'screen')
 * and forwarding getStats() to the underlying connection.
 *
 * Extends TypedEmitter so consumers can subscribe to W3C-level track
 * lifecycle events bridged from the underlying MediaStreamTrack:
 *
 *   - 'mute'   — fired when the browser flips MediaStreamTrack.muted=true
 *                (decoder starvation / producer paused). Sets _muted=true.
 *   - 'unmute' — fired when MediaStreamTrack.muted=false (decoded frames
 *                resume flowing). Sets _muted=false.
 *   - 'ended'  — fired when the underlying track ends (track.readyState
 *                transitions to 'ended', e.g. screen-share "Stop sharing"
 *                or remote producer leaves).
 *
 * These events are independent of the server's `producer.state-changed`
 * envelope and `setLocalTrackMuted` calls — they reflect the live decoder
 * pipeline, which is what UI gates like `RemoteTileSlot`'s `cameraOn`
 * prop actually need to track. Previously `_muted` was only set in the
 * constructor and from server envelopes, so a remote video flipping
 * muted→unmuted in the decoder never propagated to React state.
 */
export class LvsTrack extends TypedEmitter {
  /**
   * @param {object} opts
   * @param {MediaStreamTrack} opts.mediaStreamTrack
   * @param {'audio' | 'video' | 'screen'} opts.kind
   * @param {boolean} opts.isLocal
   * @param {string} opts.participantId  Owning participant id (LVS-native, no :screen suffix).
   * @param {RTCPeerConnection} opts.pc
   * @param {string} [opts.sourceParticipantId]  For screen-share tracks, the
   *   identity of the human who initiated the share (when distinct from
   *   participantId). Empty for camera/mic tracks.
   * @param {MediaStream} [opts.inboundStream]  The receiver-grouped MediaStream
   *   from `RTCTrackEvent.streams[0]` for remote tracks. Capturing this
   *   preserves the browser's RTP→stream binding — `addtrack` / `mute` /
   *   `unmute` events on inbound media only fire on the receiver-grouped
   *   stream, not on hand-built `new MediaStream([t])` wrappers, so consumers
   *   that gate UI on `MediaStreamTrack.muted` (the W3C "is media flowing
   *   right now" flag) only see it flip on the right object. Null for
   *   locally-published tracks (they own their pc's outbound transceivers,
   *   not an inbound receiver stream).
   */
  constructor(opts) {
    super();
    this.mediaStreamTrack = opts.mediaStreamTrack;
    this.kind = opts.kind;
    this.isLocal = !!opts.isLocal;
    this.participantId = opts.participantId;
    this.sourceParticipantId = opts.sourceParticipantId || null;
    this._pc = opts.pc;
    // Initial _muted seed honors both the legacy `enabled` flag (set by
    // setLocalTrackMuted / server envelopes) AND the W3C `muted` flag (live
    // decoder state). A remote track that's already starved at attach time
    // arrives with `mediaStreamTrack.muted === true`; we must not start as
    // un-muted only to be corrected microseconds later.
    const mst = opts.mediaStreamTrack;
    this._muted = mst ? (mst.muted === true || mst.enabled === false) : false;
    this.inboundStream = opts.inboundStream || null;

    // Bridge W3C MediaStreamTrack events → LvsTrack events + _muted state.
    // The browser fires 'mute'/'unmute' on the inbound MediaStreamTrack
    // whenever the decoder transitions between "no frames flowing" and
    // "frames flowing". These are decoder-truth, not server-truth, and
    // are what UI components actually need to gate the Avatar↔video swap.
    //
    // Listeners are kept on the instance so stop() / participant cleanup
    // can remove them — see _detachW3CListeners() for the cleanup path.
    if (mst && typeof mst.addEventListener === 'function') {
      this._onW3CMute = () => {
        this._muted = true;
        this.emit('mute');
      };
      this._onW3CUnmute = () => {
        this._muted = false;
        this.emit('unmute');
      };
      this._onW3CEnded = () => {
        this.emit('ended');
      };
      try { mst.addEventListener('mute', this._onW3CMute); } catch { /* */ }
      try { mst.addEventListener('unmute', this._onW3CUnmute); } catch { /* */ }
      try { mst.addEventListener('ended', this._onW3CEnded); } catch { /* */ }
    }
  }

  /**
   * Remove the W3C MediaStreamTrack event listeners installed in the
   * constructor. Safe to call multiple times. Invoked by `stop()` and by
   * LvsClient teardown paths so leaving participants don't accumulate
   * listeners on long-lived MediaStreamTrack objects.
   */
  _detachW3CListeners() {
    const mst = this.mediaStreamTrack;
    if (!mst || typeof mst.removeEventListener !== 'function') return;
    if (this._onW3CMute) {
      try { mst.removeEventListener('mute', this._onW3CMute); } catch { /* */ }
      this._onW3CMute = null;
    }
    if (this._onW3CUnmute) {
      try { mst.removeEventListener('unmute', this._onW3CUnmute); } catch { /* */ }
      this._onW3CUnmute = null;
    }
    if (this._onW3CEnded) {
      try { mst.removeEventListener('ended', this._onW3CEnded); } catch { /* */ }
      this._onW3CEnded = null;
    }
  }

  get id() {
    return this.mediaStreamTrack ? this.mediaStreamTrack.id : null;
  }

  get isScreenShare() {
    return this.kind === 'screen';
  }

  get muted() {
    return this._muted;
  }

  /**
   * Server-declared mute state ONLY (producer-state envelopes). Distinct
   * from `muted`, which also folds in W3C decoder starvation — a freshly
   * attached WHEP track reads muted:true until frames flow, so UI gates
   * that hide the <video> on `muted` deadlock (element never mounts →
   * frames never start). Camera-off UX must key on THIS.
   */
  get serverMuted() {
    return Boolean(this._state && this._state.muted === true);
  }

  setMuted(muted) {
    this._muted = !!muted;
    if (this.mediaStreamTrack) {
      this.mediaStreamTrack.enabled = !this._muted;
    }
  }

  /**
   * Returns the underlying RTCStatsReport for the owning peer connection.
   * For per-track filtering, callers can iterate the report and match by
   * `report.trackIdentifier === track.id` or by `report.kind`.
   */
  async getStats() {
    if (!this._pc || typeof this._pc.getStats !== 'function') {
      return new Map();
    }
    if (this.mediaStreamTrack && this._pc.getStats.length >= 1) {
      try {
        return await this._pc.getStats(this.mediaStreamTrack);
      } catch (_e) {
        return this._pc.getStats();
      }
    }
    return this._pc.getStats();
  }

  /**
   * Swap the wrapped MediaStreamTrack in place. Used by
   * LvsClient.replaceCameraTrack() when a getUserMedia track ends (camera
   * unplugged, OS revoked permission) and the consumer reacquires a fresh
   * track without a full re-publish. By default stops the old MST so the
   * camera/mic is released to the OS, then rebinds W3C
   * 'mute'/'unmute'/'ended' listeners onto the new MST and reseeds
   * `_muted` from its live state.
   *
   * @param {MediaStreamTrack} next
   * @param {boolean} [stopOld=true] Pass false when the caller still owns
   *   the outgoing track — e.g. a media-effects pipeline swapping the
   *   published track canvas ↔ raw. Stopping the raw camera track there
   *   would end the source the caller intends to swap back in later
   *   (found the hard way: revert-to-raw published an ended track and
   *   remote peers went black).
   */
  _swapMediaStreamTrack(next, stopOld = true) {
    this._detachW3CListeners();
    const old = this.mediaStreamTrack;
    if (stopOld && old && typeof old.stop === 'function' && old !== next) {
      try { old.stop(); } catch (_e) { /* */ }
    }
    this.mediaStreamTrack = next;
    this._muted = next ? (next.muted === true || next.enabled === false) : false;
    if (next && typeof next.addEventListener === 'function') {
      this._onW3CMute = () => { this._muted = true; this.emit('mute'); };
      this._onW3CUnmute = () => { this._muted = false; this.emit('unmute'); };
      this._onW3CEnded = () => { this.emit('ended'); };
      try { next.addEventListener('mute', this._onW3CMute); } catch { /* */ }
      try { next.addEventListener('unmute', this._onW3CUnmute); } catch { /* */ }
      try { next.addEventListener('ended', this._onW3CEnded); } catch { /* */ }
    }
  }

  /**
   * Stop the underlying MediaStreamTrack. The track must be released this way
   * when the publisher is finished with it — the SDK does not auto-stop tracks
   * passed in via publish().
   */
  stop() {
    this._detachW3CListeners();
    if (this.mediaStreamTrack && typeof this.mediaStreamTrack.stop === 'function') {
      try { this.mediaStreamTrack.stop(); } catch (_e) { /* swallow */ }
    }
    this.removeAllListeners();
  }
}
