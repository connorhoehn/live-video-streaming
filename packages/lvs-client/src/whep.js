import { waitForIceGather, resolveResourceUrl } from './sdp.js';

/**
 * WHEP subscriber for one producer identity. Spins up an RTCPeerConnection
 * with recv-only transceivers, posts the offer, applies the answer, and
 * exposes the inbound tracks through `pc.ontrack`.
 */
export class WhepSubscriber {
  /**
   * @param {object} opts
   * @param {string} opts.httpOrigin
   * @param {string} opts.channelArn
   * @param {string} opts.token
   * @param {string} opts.targetParticipantId  Wire id of producer (may carry :screen).
   * @param {string} [opts.excludeParticipantId]  Self-id to exclude from fan-out.
   * @param {'audio' | 'video' | 'audio-video'} [opts.kinds]
   * @param {() => string | Promise<string>} [opts.getAuthToken]  Async refresh hook.
   *        Called before each WHEP request (POST, DELETE). Lets a long-lived
   *        subscriber survive stage-token expiry (hub#1249). When absent, the
   *        static `opts.token` is used (back-compat).
   * @param {RTCConfiguration} [opts.rtcConfig]
   * @param {typeof RTCPeerConnection} [opts.RTCPeerConnectionImpl]
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor(opts) {
    this._httpOrigin = opts.httpOrigin;
    this._channelArn = opts.channelArn;
    this._token = opts.token;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    this._targetParticipantId = opts.targetParticipantId;
    this._excludeParticipantId = opts.excludeParticipantId || null;
    this._kinds = opts.kinds || 'audio-video';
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

  async start() {
    if (this.pc) throw new Error('WhepSubscriber already started');

    const pc = new this._RTCPC(this._rtcConfig);
    this.pc = pc;
    this.state = 'connecting';

    const wantAudio = this._kinds === 'audio' || this._kinds === 'audio-video';
    const wantVideo = this._kinds === 'video' || this._kinds === 'audio-video';
    if (wantAudio) pc.addTransceiver('audio', { direction: 'recvonly' });
    if (wantVideo) pc.addTransceiver('video', { direction: 'recvonly' });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGather(pc);

    const sdp = (pc.localDescription && pc.localDescription.sdp) || (offer && offer.sdp);
    if (!sdp) {
      this.state = 'failed';
      throw new Error('WHEP: failed to produce local SDP');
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
      throw new Error(`WHEP: server returned ${res.status} ${res.statusText}`);
    }

    const answerSdp = await res.text();
    const location = (res.headers && res.headers.get && res.headers.get('Location')) || null;
    this.resourceUrl = resolveResourceUrl(location, this._httpOrigin);
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    this.state = 'open';
    return pc;
  }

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
      } catch (_e) { /* */ }
    }
    if (this.pc) {
      try { this.pc.close(); } catch (_e) { /* */ }
      this.pc = null;
    }
  }

  _endpointUrl() {
    const params = new URLSearchParams();
    params.set('participantId', this._targetParticipantId);
    if (this._excludeParticipantId) {
      params.set('excludeParticipantId', this._excludeParticipantId);
    }
    return `${this._httpOrigin}/api/channels/${encodeURIComponent(this._channelArn)}/whep?${params}`;
  }

  async _resolveToken() {
    if (!this._getAuthToken) return this._token;
    const next = await this._getAuthToken();
    if (typeof next !== 'string' || !next) {
      throw new Error('WHEP: getAuthToken returned an empty token');
    }
    return next;
  }
}
