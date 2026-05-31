/**
 * LvsTrack wraps a single MediaStreamTrack with the RTCPeerConnection
 * that produced it, exposing a typed kind ('audio' | 'video' | 'screen')
 * and forwarding getStats() to the underlying connection.
 */
export class LvsTrack {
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
   */
  constructor(opts) {
    this.mediaStreamTrack = opts.mediaStreamTrack;
    this.kind = opts.kind;
    this.isLocal = !!opts.isLocal;
    this.participantId = opts.participantId;
    this.sourceParticipantId = opts.sourceParticipantId || null;
    this._pc = opts.pc;
    this._muted = !opts.mediaStreamTrack.enabled;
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
   * Stop the underlying MediaStreamTrack. The track must be released this way
   * when the publisher is finished with it — the SDK does not auto-stop tracks
   * passed in via publish().
   */
  stop() {
    if (this.mediaStreamTrack && typeof this.mediaStreamTrack.stop === 'function') {
      try { this.mediaStreamTrack.stop(); } catch (_e) { /* swallow */ }
    }
  }
}
