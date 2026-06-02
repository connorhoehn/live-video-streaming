import { waitForIceGather, resolveResourceUrl } from './sdp.js';

/**
 * WHIP publisher. Wraps one RTCPeerConnection that publishes a logical
 * stream (camera, mic, screen share) to the cluster. Each `WhipPublisher`
 * targets ONE producer identity — for screen-share, callers should create
 * a separate publisher with the `:screen` sub-pid (the SDK's screen-share
 * helper handles this automatically).
 */
export class WhipPublisher {
  /**
   * @param {object} opts
   * @param {string} opts.httpOrigin
   * @param {string} opts.channelArn
   * @param {string} opts.token
   * @param {string} opts.participantId  Wire identity (may include :screen suffix).
   * @param {Iterable<MediaStreamTrack>} opts.tracks
   * @param {() => string | Promise<string>} [opts.getAuthToken]  Async refresh hook.
   *        Called immediately before each WHIP request (POST, DELETE). When
   *        present, its return value supersedes `opts.token` for the wire
   *        Authorization header — that's how long-lived publishers survive
   *        token expiry (hub#1249) without needing to be torn down. When
   *        absent, the static `opts.token` is used (back-compat).
   * @param {RTCConfiguration} [opts.rtcConfig]
   * @param {typeof RTCPeerConnection} [opts.RTCPeerConnectionImpl]
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor(opts) {
    this._httpOrigin = opts.httpOrigin;
    this._channelArn = opts.channelArn;
    this._token = opts.token;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    this._participantId = opts.participantId;
    this._initialTracks = [...opts.tracks];
    this._rtcConfig = opts.rtcConfig || { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
    const RTCPC = opts.RTCPeerConnectionImpl
      || (typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null);
    if (!RTCPC) {
      throw new Error('RTCPeerConnection is not available in this environment; pass options.RTCPeerConnectionImpl');
    }
    this._RTCPC = RTCPC;
    this._fetch = opts.fetchImpl || globalThis.fetch.bind(globalThis);
    this.pc = null;
    this.resourceUrl = null;
    this.state = 'idle';
  }

  /**
   * Open the WHIP session: build offer, POST it, apply answer.
   * Returns the active RTCPeerConnection.
   */
  async start() {
    if (this.pc) throw new Error('WhipPublisher already started');
    if (!this._initialTracks.length) throw new Error('WhipPublisher requires at least one track');

    const pc = new this._RTCPC(this._rtcConfig);
    this.pc = pc;
    this.state = 'connecting';

    for (const track of this._initialTracks) {
      pc.addTrack(track);
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGather(pc);

    const sdp = (pc.localDescription && pc.localDescription.sdp) || (offer && offer.sdp);
    if (!sdp) {
      this.state = 'failed';
      throw new Error('WHIP: failed to produce local SDP');
    }

    const url = this._endpointUrl();
    const token = await this._resolveToken();
    let res;
    try {
      res = await this._fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/sdp',
          'Authorization': `Bearer ${token}`,
        },
        body: sdp,
      });
    } catch (err) {
      this.state = 'failed';
      throw err;
    }
    if (!res.ok) {
      this.state = 'failed';
      throw new Error(`WHIP: server returned ${res.status} ${res.statusText}`);
    }

    const answerSdp = await res.text();
    const location = (res.headers && res.headers.get && res.headers.get('Location')) || null;
    this.resourceUrl = resolveResourceUrl(location, this._httpOrigin);
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    this.state = 'open';
    return pc;
  }

  /**
   * Replace a sender's track in place (used when swapping camera ↔ screen).
   * Returns true when a sender of the matching kind was found.
   */
  replaceTrack(kind, nextTrack) {
    if (!this.pc) return false;
    const senders = this.pc.getSenders ? this.pc.getSenders() : [];
    for (const sender of senders) {
      const cur = sender.track;
      if (cur && cur.kind === kind) {
        try { sender.replaceTrack(nextTrack); } catch (_e) { /* */ }
        return true;
      }
    }
    return false;
  }

  /**
   * Close the WHIP session. Best-effort DELETE to release the SFU resource,
   * then closes the underlying peer connection. Idempotent.
   */
  async stop() {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.resourceUrl) {
      try {
        const token = await this._resolveToken();
        await this._fetch(this.resourceUrl, {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${token}` },
        });
      } catch (_e) { /* swallow — teardown is best-effort */ }
    }
    if (this.pc) {
      try { this.pc.close(); } catch (_e) { /* */ }
      this.pc = null;
    }
  }

  _endpointUrl() {
    return `${this._httpOrigin}/api/channels/${encodeURIComponent(this._channelArn)}/whip`;
  }

  async _resolveToken() {
    if (!this._getAuthToken) return this._token;
    const next = await this._getAuthToken();
    if (typeof next !== 'string' || !next) {
      throw new Error('WHIP: getAuthToken returned an empty token');
    }
    return next;
  }
}
