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
    // SFU-architecture default: no STUN. The browser only ever dials the
    // SFU's announced IP, so there is no peer-to-peer hole-punching to
    // discover. A public STUN server forces srflx gathering against a
    // remote destination that's unreachable on loopback / private
    // networks; the late-arriving UDP host candidates get excluded from
    // the non-trickle WHEP offer and ICE falls to TCP, where any packet
    // loss head-of-line-blocks all subsequent RTP. Consumers behind real
    // NAT must pass `rtcConfig` explicitly (typically fetched from the
    // SFU's `/api/ice-servers` endpoint, which honors TURN_PUBLIC_URL).
    this._rtcConfig = opts.rtcConfig || { iceServers: [] };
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
    // Track event plumbing. `pc.ontrack` MUST be registered BEFORE
    // `setRemoteDescription(answer)` resolves — the browser dispatches
    // `track` events as queued microtasks the moment the SDP answer is
    // applied, so a listener attached after `await subscriber.start()`
    // returns systematically loses them (the previous failure mode this
    // class shipped with). We accept the handler via `onTrack(handler)`
    // and buffer any events that fire before the handler lands so legacy
    // callsites that haven't migrated yet still work.
    this._onTrackHandler = null;
    this._bufferedTracks = [];
  }

  /**
   * Register a handler invoked for each inbound `track` event on this
   * subscriber's RTCPeerConnection. Call BEFORE `start()` for the
   * canonical no-race usage. If called after `start()`, any track
   * events that fired in the meantime are flushed synchronously to the
   * new handler before future events.
   * @param {(ev: RTCTrackEvent) => void} handler
   */
  onTrack(handler) {
    if (typeof handler !== 'function') return;
    this._onTrackHandler = handler;
    if (this._bufferedTracks.length === 0) return;
    const drained = this._bufferedTracks;
    this._bufferedTracks = [];
    for (const ev of drained) {
      try { handler(ev); } catch (_e) { /* swallow — match pc.ontrack semantics */ }
    }
  }

  async start() {
    if (this.pc) throw new Error('WhepSubscriber already started');

    const pc = new this._RTCPC(this._rtcConfig);
    this.pc = pc;
    this.state = 'connecting';

    // Attach the track listener BEFORE any SDP operation so events
    // raised by `setRemoteDescription(answer)` below can't outrun us.
    pc.ontrack = (ev) => {
      const handler = this._onTrackHandler;
      if (handler) {
        try { handler(ev); } catch (_e) { /* swallow — best-effort delivery */ }
      } else {
        this._bufferedTracks.push(ev);
      }
    };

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
    // v3.1 (Agent 2 audit) — retry once on 425 Too Early. The server
    // emits 425 when the target's publisher PeerConnection exists but
    // its DTLS handshake hasn't completed yet (transient race common
    // on tab 4+ of a multi-publisher hangout where ICE backlog
    // serializes). 409 stays terminal ("channel empty"); other 5xx
    // are not retried here (start() is wrapped by LvsClient's
    // _handleProducerAdded which records failed state so the next
    // producer.added re-attempts).
    const fetchWithRetry = async () => {
      let attempt;
      try {
        attempt = await this._fetch(url, {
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
      if (attempt.status === 425) {
        const retryAfter = parseFloat(attempt.headers
          && attempt.headers.get && attempt.headers.get('Retry-After')) || 0.5;
        const delayMs = Math.max(250, Math.min(2000, retryAfter * 1000));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        try {
          return await this._fetch(url, {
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
      }
      return attempt;
    };
    const res = await fetchWithRetry();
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
