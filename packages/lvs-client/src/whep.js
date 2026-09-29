import { waitForIceGather, resolveResourceUrl } from './sdp.js';

/**
 * WHEP subscriber for one producer identity. Spins up an RTCPeerConnection
 * with recv-only transceivers, posts the offer, applies the answer, and
 * exposes the inbound tracks through `pc.ontrack`.
 *
 * ICE recovery ladder (G1 + G11):
 *   1. `iceconnectionstatechange === 'disconnected'` → starts a 5 s deadline.
 *      If ICE recovers to 'connected' before the deadline, the timer is cancelled.
 *   2. Deadline fires OR state jumps directly to 'failed' → calls
 *      `pc.restartIce()` and PATCHes the WHEP resource URL with the resulting
 *      SDP fragment (Content-Type: application/trickle-ice-sdpfrag, If-Match: *).
 *   3. PATCH returns non-2xx OR times out (5 s) → DELETE the resource and
 *      re-POST a fresh WHEP request to fully re-establish the session.
 *
 * State transitions visible externally:
 *   'open' → 'recovering' on disconnect/failure.
 *   'recovering' → 'open' on successful PATCH or re-POST.
 *   'recovering' → 'failed' when the fallback re-POST also fails.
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
   * @param {number} [opts.iceDisconnectDeadlineMs=5000]  Deadline before PATCH fires on 'disconnected'.
   * @param {number} [opts.icePatchTimeoutMs=5000]  Max time to wait for PATCH response.
   */
  constructor(opts) {
    this._httpOrigin = opts.httpOrigin;
    this._channelArn = opts.channelArn;
    this._token = opts.token;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    this._targetParticipantId = opts.targetParticipantId;
    this._excludeParticipantId = opts.excludeParticipantId || null;
    this._kinds = opts.kinds || 'audio-video';
    // Simulcast layer to start on (0.5.0): sent as `Prefer-Layer` on the POST
    // (and on a recovery re-POST); `setPreferredLayers()` changes it on the
    // live subscription. null → the SFU's default, the highest layer.
    this._preferLayer = normalizeLayers(opts.preferLayer);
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

    // ICE recovery state
    this._iceDisconnectDeadlineMs = (typeof opts.iceDisconnectDeadlineMs === 'number')
      ? opts.iceDisconnectDeadlineMs : 5000;
    this._icePatchTimeoutMs = (typeof opts.icePatchTimeoutMs === 'number')
      ? opts.icePatchTimeoutMs : 5000;
    this._iceDisconnectTimer = null;  // deadline timer for 'disconnected' state
    this._iceRecoveryInFlight = false; // guard against concurrent recovery attempts

    // connectionStateChange handler — called when ICE recovery transitions state.
    this._onConnectionStateChange = null;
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

  /**
   * Register a handler for ICE recovery state transitions. Called whenever
   * the subscriber's effective connection state changes due to ICE events:
   *   'recovering' — ICE failure/disconnect triggered a recovery attempt.
   *   'open'       — Recovery succeeded (PATCH or re-POST).
   *   'failed'     — Recovery exhausted all steps; subscriber is dead.
   * @param {(state: string) => void} handler
   */
  onConnectionStateChange(handler) {
    if (typeof handler !== 'function') return;
    this._onConnectionStateChange = handler;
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
          headers: this._postHeaders(token),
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
            headers: this._postHeaders(token),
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
      const err = new Error(`WHEP: server returned ${res.status} ${res.statusText}`);
      err.status = res.status;
      throw err;
    }

    const answerSdp = await res.text();
    const location = (res.headers && res.headers.get && res.headers.get('Location')) || null;
    this.resourceUrl = resolveResourceUrl(location, this._httpOrigin);
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    this.state = 'open';

    // Wire ICE recovery ladder onto the RTCPeerConnection.
    // This MUST run after setRemoteDescription so the ICE agent is active.
    this._wireIceRecovery(pc);

    return pc;
  }

  _postHeaders(token) {
    const headers = {
      'Content-Type': 'application/sdp',
      'Authorization': `Bearer ${token}`,
    };
    const l = this._preferLayer;
    if (l) {
      headers['Prefer-Layer'] = [
        typeof l.spatialLayer === 'number' ? `spatial=${l.spatialLayer}` : null,
        typeof l.temporalLayer === 'number' ? `temporal=${l.temporalLayer}` : null,
      ].filter(Boolean).join(',');
    }
    return headers;
  }

  /**
   * Change the simulcast layer this live subscription receives (0.5.0) —
   * `POST <resource>/layers` on LVS, no re-subscribe. Remembered for a
   * recovery re-POST. Resolves true when LVS applied it to a consumer;
   * false for a non-simulcast publisher, before start(), or on any error
   * (a preference, never worth failing the call over).
   * @param {{ spatialLayer?: number, temporalLayer?: number } | null} layers
   */
  async setPreferredLayers(layers) {
    this._preferLayer = normalizeLayers(layers);
    if (!this._preferLayer || !this.resourceUrl || this.state === 'closed') return false;
    try {
      const token = await this._resolveToken();
      const res = await this._fetch(`${this.resourceUrl}/layers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify(this._preferLayer),
      });
      if (!res.ok) return false;
      let body = null;
      try { body = JSON.parse(await res.text()); } catch (_e) { /* not JSON */ }
      return Boolean(body && body.applied > 0);
    } catch (_e) {
      return false;
    }
  }

  async stop() {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this._cancelIceDisconnectTimer();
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

  // ---------------------------------------------------------------------------
  // ICE recovery ladder — internal
  // ---------------------------------------------------------------------------

  /**
   * Wire `iceconnectionstatechange` onto `pc` to drive the 3-step recovery
   * ladder. Idempotent — only one listener is registered per pc instance.
   * @param {RTCPeerConnection} pc
   */
  _wireIceRecovery(pc) {
    pc.oniceconnectionstatechange = () => {
      const iceState = pc.iceConnectionState;
      if (iceState === 'connected' || iceState === 'completed') {
        // ICE recovered on its own (or was never broken) — cancel any pending deadline.
        this._cancelIceDisconnectTimer();
        // If we were in 'recovering', surface the state transition.
        if (this.state === 'recovering') {
          this.state = 'open';
          this._emitConnectionStateChange('open');
        }
        return;
      }
      if (iceState === 'disconnected') {
        // Step 1: Start the deadline timer. If ICE recovers to 'connected'
        // before the deadline, the timer is cancelled above.
        if (this._iceDisconnectTimer !== null) return; // already pending
        this._iceDisconnectTimer = setTimeout(() => {
          this._iceDisconnectTimer = null;
          this._triggerIceRestart();
        }, this._iceDisconnectDeadlineMs);
        return;
      }
      if (iceState === 'failed') {
        // Step 2a: Skip the disconnect deadline — jump straight to restart.
        this._cancelIceDisconnectTimer();
        this._triggerIceRestart();
      }
    };
  }

  _cancelIceDisconnectTimer() {
    if (this._iceDisconnectTimer !== null) {
      clearTimeout(this._iceDisconnectTimer);
      this._iceDisconnectTimer = null;
    }
  }

  /**
   * Entry point for the recovery ladder. Called when the disconnect deadline
   * fires or ICE state jumps to 'failed'. Guarded against concurrent calls.
   */
  _triggerIceRestart() {
    if (this.state === 'closed' || this.state === 'failed') return;
    if (this._iceRecoveryInFlight) return;
    this._iceRecoveryInFlight = true;
    this.state = 'recovering';
    this._emitConnectionStateChange('recovering');
    this.recover().finally(() => {
      this._iceRecoveryInFlight = false;
    });
  }

  /**
   * Execute the full ICE recovery sequence:
   *   1. PATCH the WHEP resource URL with an ICE-restart SDP fragment.
   *   2. On PATCH failure / timeout → DELETE + re-POST.
   *
   * Exposed as a public method so tests can call it directly without
   * simulating the RTCPeerConnection event sequence.
   *
   * @returns {Promise<void>}
   */
  async recover() {
    if (this.state === 'closed') return;
    // Ensure state is 'recovering' even when called directly from tests.
    if (this.state !== 'recovering') {
      this.state = 'recovering';
      this._emitConnectionStateChange('recovering');
    }

    const patchOk = await this._tryPatchIceRestart();
    if (patchOk) {
      this.state = 'open';
      this._emitConnectionStateChange('open');
      return;
    }

    // Step 3: PATCH failed — fall back to DELETE + re-POST.
    await this._fallbackReconnect();
  }

  /**
   * PATCH the existing WHEP resource URL with an ICE-restart SDP fragment.
   * Returns true on 2xx, false on non-2xx or timeout.
   *
   * Server contract (whep-patch.js):
   *   PATCH /:arn/whep/:transportId
   *   Content-Type: application/trickle-ice-sdpfrag
   *   If-Match: *    (triggers restart path vs. trickle path)
   *   Body: SDP fragment containing a=ice-ufrag / a=ice-pwd
   *
   * The SDP fragment is generated by calling `pc.restartIce()` followed by
   * `pc.createOffer()` to capture the new ICE credentials from the local SDP.
   * @returns {Promise<boolean>}
   */
  async _tryPatchIceRestart() {
    const pc = this.pc;
    const resourceUrl = this.resourceUrl;
    if (!pc || !resourceUrl) return false;

    let fragment;
    try {
      // `restartIce()` queues an ICE restart; the new credentials appear in
      // the next createOffer() result. We build a minimal SDP fragment from
      // those credentials to send to the server.
      if (typeof pc.restartIce === 'function') {
        pc.restartIce();
      }
      const offer = await pc.createOffer({ iceRestart: true });
      fragment = _extractIceFragment(offer.sdp);
    } catch (_e) {
      return false;
    }

    if (!fragment) return false;

    const token = await this._resolveToken().catch(() => null);
    if (!token) return false;

    try {
      const res = await _fetchWithTimeout(this._fetch, resourceUrl, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/trickle-ice-sdpfrag',
          'Authorization': `Bearer ${token}`,
          // If-Match: * triggers the ICE-restart path on the server
          // (whep-patch.js isRestart check). Using '*' avoids needing to
          // track the ETag across restart cycles; the server validates the
          // transport still exists regardless.
          'If-Match': '*',
        },
        body: fragment,
      }, this._icePatchTimeoutMs);
      return res.ok;
    } catch (_e) {
      return false;
    }
  }

  /**
   * Fallback reconnect: DELETE the existing resource and POST a fresh WHEP.
   * The subscriber's `pc`, `resourceUrl`, and `state` are reset so `start()`
   * can be re-invoked cleanly.
   */
  async _fallbackReconnect() {
    if (this.state === 'closed') return;

    // DELETE the existing resource so the server cleans up the consumer.
    if (this.resourceUrl) {
      try {
        const token = await this._resolveToken().catch(() => null);
        if (token) {
          await this._fetch(this.resourceUrl, {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${token}` },
          });
        }
      } catch (_e) { /* best effort */ }
    }

    // Close the old PeerConnection.
    if (this.pc) {
      try { this.pc.close(); } catch (_e) { /* */ }
      this.pc = null;
    }
    this.resourceUrl = null;

    // Re-POST. The `state` guard in start() checks for an existing `pc`
    // (not state), so we reset pc above and call start() directly.
    try {
      await this.start();
      // start() sets state='open' on success.
      this._emitConnectionStateChange('open');
    } catch (e) {
      // Keep the HTTP status of the re-POST that failed: a 401/403 means
      // LVS no longer accepts this participant's token, which the client
      // surfaces as a failed call instead of a leg that silently stays dark.
      this.failureStatus = (e && typeof e.status === 'number') ? e.status : null;
      this.state = 'failed';
      this._emitConnectionStateChange('failed');
    }
  }

  /** Emit a connectionStateChange notification to the registered handler. */
  _emitConnectionStateChange(newState) {
    const h = this._onConnectionStateChange;
    if (typeof h === 'function') {
      try { h(newState); } catch (_e) { /* swallow */ }
    }
  }

  // ---------------------------------------------------------------------------
  // End ICE recovery
  // ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

/**
 * Extract a minimal ICE-restart SDP fragment from a full SDP string.
 * Returns a string containing the a=ice-ufrag and a=ice-pwd lines for
 * the first media section, or null if either is absent.
 *
 * The server's parseFragment() (whep-patch.js) accepts a fragment with
 * just ufrag + pwd; a candidate line is not required for a restart.
 *
 * @param {string} sdp
 * @returns {string|null}
 */
function _extractIceFragment(sdp) {
  if (typeof sdp !== 'string') return null;
  const lines = sdp.split(/\r?\n/);
  let ufrag = null;
  let pwd = null;
  let inMedia = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('m=')) { inMedia = true; continue; }
    if (line.startsWith('a=ice-ufrag:')) {
      // Prefer the media-section value (consistent with whep-patch.js parser).
      const v = line.slice('a=ice-ufrag:'.length).trim();
      if (inMedia && ufrag === null) { ufrag = v; continue; }
      if (!inMedia && ufrag === null) { ufrag = v; }
    } else if (line.startsWith('a=ice-pwd:')) {
      const v = line.slice('a=ice-pwd:'.length).trim();
      if (inMedia && pwd === null) { pwd = v; continue; }
      if (!inMedia && pwd === null) { pwd = v; }
    }
    if (ufrag !== null && pwd !== null && inMedia) break;
  }
  if (!ufrag || !pwd) return null;
  return `a=ice-ufrag:${ufrag}\r\na=ice-pwd:${pwd}\r\n`;
}

/**
 * Wrap a fetch call with a hard timeout. Rejects with an error when
 * `timeoutMs` elapses before the response arrives.
 *
 * @param {typeof fetch} fetchFn
 * @param {string} url
 * @param {object} init
 * @param {number} timeoutMs
 * @returns {Promise<Response>}
 */
function _fetchWithTimeout(fetchFn, url, init, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WHEP PATCH: request timed out')), timeoutMs);
    fetchFn(url, init).then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function normalizeLayers(l) {
  if (!l || typeof l !== 'object') return null;
  const out = {};
  if (Number.isInteger(l.spatialLayer) && l.spatialLayer >= 0) out.spatialLayer = l.spatialLayer;
  if (Number.isInteger(l.temporalLayer) && l.temporalLayer >= 0) out.temporalLayer = l.temporalLayer;
  return Object.keys(out).length ? out : null;
}
