import { waitForIceGather, resolveResourceUrl } from './sdp.js';
import { SDK_VERSION, SDK_VERSION_HEADER } from './version.js';

/**
 * The camera's simulcast ladder, lowest layer first (mediasoup's spatial
 * layer 0 is the first encoding): a quarter, a half and the full capture
 * resolution. A 640×480 camera sends 160×120 / 320×240 / 640×480; a 720p one
 * 320×180 / 640×360 / 1280×720. The bitrate caps keep the two small layers
 * cheap — they exist so a thumbnail-sized tile is not fed full resolution.
 */
export const DEFAULT_SIMULCAST_ENCODINGS = Object.freeze([
  Object.freeze({ rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 150_000, scalabilityMode: 'L1T1' }),
  Object.freeze({ rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 500_000, scalabilityMode: 'L1T1' }),
  Object.freeze({ rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 1_500_000, scalabilityMode: 'L1T1' }),
]);

/**
 * The part of the ladder a capture of `width`×`height` can carry. Chrome
 * sends at most 3 simulcast layers from 960×540 up, 2 from 480×270 and 1
 * below — and when it has to drop one it drops the TOP encoding, so a
 * 640×480 camera offered q/h/f sent only 160×120 and 320×240 and a large
 * view never got full resolution. Ask only for the layers it will send:
 * the top ones (full resolution always included). `scalabilityMode: 'L1T1'`
 * keeps every frame in one temporal layer — LVS reads no scalability mode
 * from the SDP, so with Chrome's default three temporal layers it forwarded
 * only the base one (a quarter of the frames).
 * @param {number} width
 * @param {number} height
 * @param {ReadonlyArray<RTCRtpEncodingParameters>} [ladder]
 * @returns {RTCRtpEncodingParameters[] | null}  null → publish one encoding
 */
export function simulcastEncodingsFor(width, height, ladder = DEFAULT_SIMULCAST_ENCODINGS) {
  const px = (Number(width) || 0) * (Number(height) || 0);
  const layers = px >= 960 * 540 ? 3 : px >= 480 * 270 ? 2 : 1;
  if (layers < 2 || ladder.length < 2) return null;
  const top = ladder.slice(-layers);
  // Re-base the scale so the top layer is full resolution and each one
  // below keeps its ratio to it.
  const topScale = top[top.length - 1].scaleResolutionDownBy || 1;
  return top.map((e) => ({ ...e, scaleResolutionDownBy: (e.scaleResolutionDownBy || 1) / topScale }));
}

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
   * @param {string} [opts.sdkVersion]  Sent as `X-LVS-SDK-Version` on the
   *        POST (default `lvs-client/<VERSION>`); LVS shows it on the
   *        participant resource.
   */
  constructor(opts) {
    this._httpOrigin = opts.httpOrigin;
    this._sdkVersion = typeof opts.sdkVersion === 'string' && opts.sdkVersion ? opts.sdkVersion : SDK_VERSION;
    this._channelArn = opts.channelArn;
    this._token = opts.token;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    this._participantId = opts.participantId;
    // Optional Wave 5+ memberId (JWT `mid` claim). When set, the WHIP URL
    // carries it so the SFU can register the producer under a stable
    // cross-tab identity. Falls back to participantId routing when absent.
    this._memberId = typeof opts.memberId === 'string' && opts.memberId ? opts.memberId : null;
    this._initialTracks = [...opts.tracks];
    // Simulcast (0.5.0): send the video track as several spatial layers
    // (RFC 8853 rids) so the SFU can forward each subscriber the layer its
    // tile needs. `true` → DEFAULT_SIMULCAST_ENCODINGS; an array → those
    // RTCRtpEncodingParameters (each needs a `rid`, lowest layer first).
    this._simulcast = opts.simulcast === true
      ? DEFAULT_SIMULCAST_ENCODINGS
      : (Array.isArray(opts.simulcast) && opts.simulcast.length > 1 ? opts.simulcast : null);
    // An explicit array is used as given; the default ladder is fitted to
    // the capture size (simulcastEncodingsFor).
    this._simulcastExplicit = Array.isArray(opts.simulcast);
    // SFU-architecture default: no STUN. See whep.js for full rationale —
    // public STUN starves the UDP host pair on loopback / private networks
    // and forces ICE to fall to TCP, where any packet loss head-of-line-
    // blocks all subsequent RTP. Pass `rtcConfig` explicitly when running
    // behind real NAT; the SFU's `/api/ice-servers` is the recommended
    // source (honors TURN_PUBLIC_URL).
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
      const settings = track.kind === 'video' && typeof track.getSettings === 'function' ? track.getSettings() : {};
      const encodings = track.kind === 'video' && this._simulcast
        ? (this._simulcastExplicit
          ? this._simulcast.map((e) => ({ ...e }))
          // Unknown size (no settings): assume a camera big enough for two.
          : simulcastEncodingsFor(settings.width || 640, settings.height || 480, this._simulcast))
        : null;
      if (encodings && typeof pc.addTransceiver === 'function') {
        pc.addTransceiver(track, { direction: 'sendonly', sendEncodings: encodings });
      } else {
        pc.addTrack(track);
      }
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
          [SDK_VERSION_HEADER]: this._sdkVersion,
        },
        body: sdp,
      });
    } catch (err) {
      this.state = 'failed';
      throw err;
    }
    if (!res.ok) {
      this.state = 'failed';
      throw await whipRefusal(res);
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
   *
   * @param {{ notifyServer?: boolean }} [opts]  `notifyServer: false` skips
   *        the DELETE — for a session LVS has already closed (publishing
   *        revoked), where it would only answer 404.
   */
  async stop(opts = {}) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.resourceUrl && opts.notifyServer !== false) {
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
    // Must carry `participantId` (and `memberId` when known) so the SFU's
    // WHIP handler keys the producer under the API-level identity rather
    // than falling back to a synthetic `whip-${Date.now()}`. The fallback
    // fragments the ID namespace across the loop (producer.added events
    // advertise the synthetic id; the client's self-filter, exclude
    // semantics, and member-merge all key off the API participantId) and
    // breaks remote-tile rendering for any consumer that joins after the
    // first publisher. See SFU src/api/channels/index.js for the
    // `req.query.memberId || req.query.participantId || whip-${ts}`
    // fallback chain that this query string satisfies.
    const base = `${this._httpOrigin}/api/channels/${encodeURIComponent(this._channelArn)}/whip`;
    const params = new URLSearchParams();
    if (this._participantId) {
      params.set('participantId', this._participantId);
    }
    if (this._memberId) {
      params.set('memberId', this._memberId);
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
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

/**
 * The Error a refused WHIP POST rejects with: `status`, and the server's
 * `reason` / `error` when the body is JSON. `403 { reason: 'publish_revoked' }`
 * (src/api/channels/index.js) is final for this participant until a grant:
 * `code: 'LVS_PUBLISH_REVOKED'`, `final: true` — retrying cannot succeed.
 */
async function whipRefusal(res) {
  let body = null;
  try {
    const raw = typeof res.text === 'function' ? await res.text() : '';
    body = raw ? JSON.parse(raw) : null;
  } catch (_e) { body = null; }
  const reason = body && typeof body.reason === 'string' ? body.reason : null;
  const serverError = body && typeof body.error === 'string' ? body.error : null;
  const revoked = res.status === 403 && reason === 'publish_revoked';
  const err = new Error(revoked
    ? `WHIP: publishing revoked for this participant${serverError ? ` (${serverError})` : ''}`
    : `WHIP: server returned ${res.status} ${res.statusText || ''}`.trimEnd());
  err.status = res.status;
  err.reason = reason;
  err.serverError = serverError;
  if (revoked) {
    err.code = 'LVS_PUBLISH_REVOKED';
    err.final = true;
  }
  return err;
}
