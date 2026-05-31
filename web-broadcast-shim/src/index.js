/**
 * @local-ivs/web-broadcast
 *
 * DEPRECATED — superseded by `@connorhoehn/lvs-client` (packages/lvs-client/).
 * New consumers should adopt the LVS-native SDK directly. This shim is kept
 * in tree for existing consumers (gateway, OrgIQ) during their migration
 * window; removal is tracked in hub#1190.
 *
 * Migration guide: docs/migration/web-broadcast-shim-to-lvs-client.md
 *
 * Browser-side SDK that mimics the surface of `@amazon-ivs/web-broadcast`'s
 * `Stage` API but talks to a local IVS-compatible cluster using:
 *  - WHIP (POST SDP, get SDP answer) for publishing.
 *  - WHEP (POST SDP, get SDP answer) for subscribing.
 *  - WebSocket for participant discovery (producer.added / producer.removed).
 *
 * No build tooling, no deps. Browser-native APIs only:
 *   RTCPeerConnection, fetch, WebSocket.
 */

// One-shot deprecation warning on first import. Suppressed via env (Node)
// or window flag (browser) so test suites and known migration windows
// don't spam.
let _warnedDeprecation = false;
function emitDeprecationWarning() {
  if (_warnedDeprecation) return;
  _warnedDeprecation = true;
  const suppress = (typeof process !== 'undefined' && process.env && process.env.LVS_SUPPRESS_SHIM_DEPRECATION)
    || (typeof globalThis !== 'undefined' && globalThis.LVS_SUPPRESS_SHIM_DEPRECATION);
  if (suppress) return;
  // eslint-disable-next-line no-console
  console.warn(
    '[@local-ivs/web-broadcast] DEPRECATED: this shim has been superseded by '
    + '@connorhoehn/lvs-client. See docs/migration/web-broadcast-shim-to-lvs-client.md '
    + 'for the migration recipe. Set LVS_SUPPRESS_SHIM_DEPRECATION=1 to silence this warning.'
  );
}
emitDeprecationWarning();

// ----------------------------------------------------------------------------
// Enums
// ----------------------------------------------------------------------------

export const StageEvents = Object.freeze({
  STAGE_PARTICIPANT_JOINED: 'stageParticipantJoined',
  STAGE_PARTICIPANT_PUBLISHED: 'stageParticipantPublished',
  STAGE_PARTICIPANT_UNPUBLISHED: 'stageParticipantUnpublished',
  STAGE_PARTICIPANT_LEFT: 'stageParticipantLeft',
  STAGE_CONNECTION_STATE_CHANGED: 'stageConnectionStateChanged',
  STAGE_PARTICIPANT_STREAMS_ADDED: 'stageParticipantStreamsAdded',
  STAGE_PARTICIPANT_STREAMS_REMOVED: 'stageParticipantStreamsRemoved',
  // ~1Hz per subscribed participant. Payload: (participant, level)
  // where level is a normalized 0..1 audio-level reading sampled from the
  // subscriber's RTCPeerConnection.getStats() inbound-rtp/audio entry.
  // Consumers (gateway useHangoutEmbed) drive the active-speaker UI
  // from this signal.
  STAGE_PARTICIPANT_AUDIO_LEVEL: 'stageParticipantAudioLevel',
});

export const StageConnectionState = Object.freeze({
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  DISCONNECTING: 'disconnecting',
});

export const SubscribeType = Object.freeze({
  NONE: 'none',
  AUDIO_ONLY: 'audio-only',
  AUDIO_VIDEO: 'audio-video',
});

export const StageParticipantPublishState = Object.freeze({
  NOT_PUBLISHED: 'not-published',
  ATTEMPTING_PUBLISH: 'attempting-publish',
  PUBLISHED: 'published',
  PUBLISH_ERROR: 'publish-error',
});

export const StageParticipantSubscribeState = Object.freeze({
  NOT_SUBSCRIBED: 'not-subscribed',
  ATTEMPTING_SUBSCRIBE: 'attempting-subscribe',
  SUBSCRIBED: 'subscribed',
  SUBSCRIBE_ERROR: 'subscribe-error',
});

// ----------------------------------------------------------------------------
// JWT decode helper (no validation)
// ----------------------------------------------------------------------------

/**
 * Best-effort JWT decode. Returns the payload object, or null if undecodable.
 * No signature verification — use only to extract claims (e.g. `arn`).
 */
export function decodeJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '==='.slice((b64.length + 3) % 4);
    const json = (typeof atob === 'function')
      ? atob(padded)
      : Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch (_e) {
    return null;
  }
}

// ----------------------------------------------------------------------------
// LocalStageStream
// ----------------------------------------------------------------------------

/**
 * Wraps a single MediaStreamTrack for publishing through a Stage.
 *
 * @example
 *   const cam = new LocalStageStream(videoTrack);
 *   cam.setMuted(true);
 */
export class LocalStageStream {
  constructor(mediaStreamTrack, config = {}) {
    if (!mediaStreamTrack) {
      throw new Error('LocalStageStream requires a MediaStreamTrack');
    }
    this._track = mediaStreamTrack;
    this._config = config || {};
    this._muted = !mediaStreamTrack.enabled ? true : false;
    // AWS exposes the wrapped track as a public `mediaStreamTrack` property.
    // Consumers (VNL useHangout, ui-components useHangoutEmbed) read it
    // directly without calling getMediaStreamTrack(). Mirror that surface.
    this.mediaStreamTrack = mediaStreamTrack;
  }

  getMediaStreamTrack() {
    return this._track;
  }

  setMuted(muted) {
    this._muted = !!muted;
    if (this._track) {
      this._track.enabled = !this._muted;
    }
  }

  get isMuted() {
    return this._muted;
  }
}

// ----------------------------------------------------------------------------
// Tiny EventTarget-like base
// ----------------------------------------------------------------------------

class Emitter {
  constructor() {
    this._listeners = new Map(); // type -> Set<handler>
  }

  addEventListener(type, handler) {
    if (typeof handler !== 'function') return;
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(handler);
  }

  removeEventListener(type, handler) {
    const set = this._listeners.get(type);
    if (set) set.delete(handler);
  }

  // amazon-ivs-web-broadcast exposes both DOM-style (addEventListener) and
  // EventEmitter-style (.on / .off) APIs. Keep both aliased so consumer code
  // written against either flavor (including the IVS reference samples) works
  // unmodified against the shim.
  on(type, handler) { this.addEventListener(type, handler); }
  off(type, handler) { this.removeEventListener(type, handler); }

  _emit(type, ...args) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const h of [...set]) {
      try {
        h(...args);
      } catch (e) {
        // Don't let one bad listener break the rest.
        // eslint-disable-next-line no-console
        console.error(`[local-ivs] listener for "${type}" threw:`, e);
      }
    }
  }
}

// ----------------------------------------------------------------------------
// Stage
// ----------------------------------------------------------------------------

/**
 * Mirrors the AWS `Stage` class surface. Construct with a token + strategy,
 * then call `await stage.join({ endpoint })`.
 *
 * Strategy shape (compatible with AWS):
 *   {
 *     stageStreamsToPublish?: () => LocalStageStream[],
 *     shouldPublishParticipant: (participant) => boolean,
 *     shouldSubscribeToParticipant: (participant) => SubscribeType | boolean,
 *   }
 */
export class Stage extends Emitter {
  constructor(token, strategy) {
    super();
    this._token = token || '';
    this._strategy = strategy || {};
    this._tokenClaims = decodeJwt(this._token) || {};

    this._endpoint = null;        // base URL given to join()
    this._httpBase = null;        // normalized https?://host
    this._wsUrl = null;           // ws(s)://host/...

    this._ws = null;
    this._wsReconnectTimer = null;
    this._publisherReconnectTimer = null;

    this._connectionState = StageConnectionState.DISCONNECTED;

    this._localStream = null;     // MediaStream we are publishing
    this._publisherPc = null;     // RTCPeerConnection for WHIP
    this._publisherResource = null; // Location URL returned by WHIP (if any)
    this._publishState = StageParticipantPublishState.NOT_PUBLISHED;

    // participantId -> { pc, stream, info, subscribeState }
    this._subscribers = new Map();

    // participantId -> info object (own + remote)
    this._participants = new Map();

    // The local participant identity (best-effort from the JWT).
    this._localParticipant = {
      id: this._tokenClaims.participantId
        || this._tokenClaims.sub
        || this._tokenClaims.arn
        || `local-${Math.random().toString(36).slice(2, 10)}`,
      arn: this._tokenClaims.arn || null,
      attributes: this._tokenClaims.attributes || {},
      isLocal: true,
    };
  }

  // -------------------- public API --------------------

  /**
   * Join the stage. `endpoint` is the base URL of your local cluster
   * (e.g. https://your-cluster.local). If omitted, defaults to
   * `window.location.origin` so AWS-compatible call sites that invoke
   * `await stage.join()` with no args work unchanged.
   */
  async join(opts) {
    let endpoint = opts && opts.endpoint;
    if (!endpoint) {
      if (typeof window !== 'undefined' && window.location && window.location.origin) {
        endpoint = window.location.origin;
      } else {
        throw new Error('Stage.join requires { endpoint } (or a window.location.origin to default to)');
      }
    }
    if (
      this._connectionState === StageConnectionState.CONNECTED
      || this._connectionState === StageConnectionState.CONNECTING
    ) {
      return;
    }

    this._endpoint = endpoint;
    this._httpBase = normalizeHttp(endpoint);
    // Channel-scoped WS endpoint: /api/channels/:arn/ws
    // Falls back to /ws (legacy) when no ARN claim is available, but the
    // real LVS server only mounts /api/channels/:arn/ws.
    const arnForUrl = this._channelArn();
    this._wsUrl = arnForUrl
      ? `${httpToWs(this._httpBase)}/api/channels/${encodeURIComponent(arnForUrl)}/ws`
      : httpToWs(this._httpBase) + '/ws';

    this._setConnectionState(StageConnectionState.CONNECTING);

    try {
      // 1) Open WS for participant discovery.
      await this._openWebSocket();

      // 2) If strategy says we should publish, kick off WHIP using the
      //    streams returned by stageStreamsToPublish().
      if (this._shouldPublishLocal()) {
        const streams = this._collectLocalStreams();
        if (streams && streams.length > 0) {
          const ms = streamsToMediaStream(streams);
          await this.publish(ms);
        }
      }

      this._setConnectionState(StageConnectionState.CONNECTED);
    } catch (err) {
      this._setConnectionState(StageConnectionState.DISCONNECTED);
      throw err;
    }
  }

  /**
   * Leave the stage: close all peer connections + WS.
   */
  async leave() {
    if (this._connectionState === StageConnectionState.DISCONNECTED) return;
    this._setConnectionState(StageConnectionState.DISCONNECTING);

    // Stop publishing.
    try { await this.unpublish(); } catch (_e) { /* swallow */ }

    // Tear down all subscribers.
    for (const [pid, sub] of [...this._subscribers]) {
      this._teardownSubscriber(pid, sub);
    }
    this._subscribers.clear();

    // Close WS.
    if (this._ws) {
      try { this._ws.close(); } catch (_e) { /* */ }
      this._ws = null;
    }
    if (this._wsReconnectTimer) {
      clearTimeout(this._wsReconnectTimer);
      this._wsReconnectTimer = null;
    }
    if (this._publisherReconnectTimer) {
      clearTimeout(this._publisherReconnectTimer);
      this._publisherReconnectTimer = null;
    }

    this._participants.clear();
    this._setConnectionState(StageConnectionState.DISCONNECTED);
  }

  /**
   * Start publishing the given MediaStream over WHIP.
   * If we are already publishing, this is a no-op.
   */
  async publish(localStream) {
    if (this._publisherPc) return; // already publishing
    if (!localStream) throw new Error('publish() requires a MediaStream');

    this._localStream = localStream;
    this._publishState = StageParticipantPublishState.ATTEMPTING_PUBLISH;

    const pc = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });
    this._publisherPc = pc;

    // Monitor connection health and auto-republish on failure.
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this._handlePublisherConnectionLoss();
      }
    });
    pc.addEventListener('iceconnectionstatechange', () => {
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        this._handlePublisherConnectionLoss();
      }
    });

    // Add tracks.
    for (const track of localStream.getTracks()) {
      pc.addTrack(track, localStream);
    }

    // Create offer + wait for ICE gather.
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGather(pc);

    const sdp = pc.localDescription && pc.localDescription.sdp;
    if (!sdp) throw new Error('Failed to generate local SDP');

    // POST WHIP.
    const whipUrl = this._buildUrl('/whip');
    let res;
    try {
      res = await fetch(whipUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/sdp',
          'Authorization': `Bearer ${this._token}`,
        },
        body: sdp,
      });
    } catch (err) {
      this._publishState = StageParticipantPublishState.PUBLISH_ERROR;
      throw err;
    }

    if (!res.ok) {
      this._publishState = StageParticipantPublishState.PUBLISH_ERROR;
      throw new Error(`WHIP failed: ${res.status} ${res.statusText}`);
    }

    const answerSdp = await res.text();
    this._publisherResource = res.headers.get('Location') || null;

    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

    this._publishState = StageParticipantPublishState.PUBLISHED;

    // Treat the local participant as "published" for event purposes.
    const local = this._localParticipant;
    this._participants.set(local.id, local);
    this._emit(StageEvents.STAGE_PARTICIPANT_PUBLISHED, local);
    this._emit(
      StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED,
      local,
      [localStream]
    );
  }

  /**
   * Stop publishing. Closes the publisher RTCPeerConnection and notifies the
   * server (DELETE on the WHIP resource) when possible.
   */
  async unpublish() {
    if (!this._publisherPc) return;

    // Cancel any pending reconnect.
    if (this._publisherReconnectTimer) {
      clearTimeout(this._publisherReconnectTimer);
      this._publisherReconnectTimer = null;
    }

    // Tell server to drop the resource (best-effort).
    if (this._publisherResource) {
      try {
        const url = absoluteUrl(this._publisherResource, this._httpBase);
        await fetch(url, {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${this._token}` },
        });
      } catch (_e) { /* swallow */ }
    }

    try { this._publisherPc.close(); } catch (_e) { /* */ }
    this._publisherPc = null;
    this._publisherResource = null;
    this._publishState = StageParticipantPublishState.NOT_PUBLISHED;

    const local = this._localParticipant;
    this._emit(StageEvents.STAGE_PARTICIPANT_UNPUBLISHED, local);

    if (this._localStream) {
      this._emit(
        StageEvents.STAGE_PARTICIPANT_STREAMS_REMOVED,
        local,
        [this._localStream]
      );
    }
  }

  // -------------------- internals: connection health --------------------

  _handlePublisherConnectionLoss() {
    if (!this._publisherPc) return;
    // Avoid rapid re-publish loops — only re-publish if we are still "connected" to the stage.
    if (this._connectionState !== StageConnectionState.CONNECTED) return;
    // Already in error state? Don't loop.
    if (this._publishState === StageParticipantPublishState.PUBLISH_ERROR) return;

    // Debounce: if already scheduled, skip.
    if (this._publisherReconnectTimer) return;

    this._publisherReconnectTimer = setTimeout(async () => {
      this._publisherReconnectTimer = null;
      if (!this._localStream) return;
      try {
        await this.unpublish();
        await this.publish(this._localStream);
      } catch (_e) {
        // If re-publish fails, set error state and stop retrying.
        this._publishState = StageParticipantPublishState.PUBLISH_ERROR;
      }
    }, 1000);
  }

  _handleSubscriberConnectionLoss(participantId) {
    const sub = this._subscribers.get(participantId);
    if (!sub) return;
    // Don't re-subscribe if we are not connected.
    if (this._connectionState !== StageConnectionState.CONNECTED) return;
    // Already in error state? Don't loop.
    if (sub.subscribeState === StageParticipantSubscribeState.SUBSCRIBE_ERROR) return;

    // Debounce.
    if (sub.reconnectTimer) return;

    sub.reconnectTimer = setTimeout(async () => {
      sub.reconnectTimer = null;
      const participant = sub.info;
      try {
        this._teardownSubscriber(participantId, sub);
        this._subscribers.delete(participantId);
        const subType = this._shouldSubscribeTo(participant);
        if (subType && subType !== SubscribeType.NONE) {
          await this._subscribeToParticipant(participant, subType);
        }
      } catch (_e) {
        // If re-subscribe fails, leave it torn down.
      }
    }, 1000);
  }

  // -------------------- internals: WS --------------------

  async _openWebSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this._wsUrl);
      this._ws = ws;

      ws.onopen = () => {
        // subscribe-channel: tell the server which channel/stage we want
        // updates for.
        const channelArn = this._localParticipant.arn
          || this._tokenClaims.channelArn
          || this._tokenClaims.stageArn
          || null;

        try {
          ws.send(JSON.stringify({
            type: 'subscribe-channel',
            channelArn,
            participantId: this._localParticipant.id,
            token: this._token,
          }));
        } catch (_e) { /* */ }

        if (!settled) { settled = true; resolve(); }
      };

      ws.onmessage = (ev) => {
        let msg = null;
        try { msg = JSON.parse(ev.data); } catch (_e) { return; }
        this._handleWsMessage(msg);
      };

      ws.onerror = (err) => {
        if (!settled) { settled = true; reject(err); }
      };

      ws.onclose = () => {
        // Auto-reconnect if we didn't explicitly leave.
        if (this._connectionState === StageConnectionState.CONNECTED) {
          this._wsReconnectTimer = setTimeout(() => {
            this._openWebSocket().catch(() => { /* swallow */ });
          }, 1000);
        }
      };
    });
  }

  _handleWsMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'producer.added':
      case 'participant.published': {
        const info = normalizeParticipant(msg);
        if (!info || info.id === this._localParticipant.id) return;
        const isNew = !this._participants.has(info.id);
        this._participants.set(info.id, info);
        // STAGE_PARTICIPANT_JOINED fires once per participant lifecycle —
        // VNL/ui-components use it to seed the participant list. PUBLISHED
        // can fire repeatedly as producers cycle (camera ↔ screen share);
        // gate JOINED on first sight.
        if (isNew) this._emit(StageEvents.STAGE_PARTICIPANT_JOINED, info);
        this._emit(StageEvents.STAGE_PARTICIPANT_PUBLISHED, info);
        // Auto-subscribe based on strategy.
        const sub = this._shouldSubscribeTo(info);
        if (sub && sub !== SubscribeType.NONE) {
          this._subscribeToParticipant(info, sub).catch((err) => {
            // eslint-disable-next-line no-console
            console.error('[local-ivs] subscribe failed:', err);
          });
        }
        break;
      }

      case 'producer.removed':
      case 'participant.unpublished': {
        const info = normalizeParticipant(msg);
        if (!info) return;
        this._emit(StageEvents.STAGE_PARTICIPANT_UNPUBLISHED, info);
        const sub = this._subscribers.get(info.id);
        if (sub) {
          this._teardownSubscriber(info.id, sub);
          this._subscribers.delete(info.id);
        }
        break;
      }

      case 'participant.left': {
        const info = normalizeParticipant(msg);
        if (!info) return;
        const sub = this._subscribers.get(info.id);
        if (sub) {
          this._teardownSubscriber(info.id, sub);
          this._subscribers.delete(info.id);
        }
        this._participants.delete(info.id);
        this._emit(StageEvents.STAGE_PARTICIPANT_LEFT, info);
        break;
      }

      default:
        // Unknown / ignored for now.
        break;
    }
  }

  // -------------------- internals: subscribe (WHEP) --------------------

  async _subscribeToParticipant(participant, subscribeType) {
    if (this._subscribers.has(participant.id)) return;

    const pc = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });
    const remoteStream = new MediaStream();

    // Recv-only transceivers.
    const wantVideo = subscribeType === SubscribeType.AUDIO_VIDEO;
    const wantAudio = subscribeType === SubscribeType.AUDIO_VIDEO
      || subscribeType === SubscribeType.AUDIO_ONLY;

    if (wantAudio) pc.addTransceiver('audio', { direction: 'recvonly' });
    if (wantVideo) pc.addTransceiver('video', { direction: 'recvonly' });

    pc.ontrack = (ev) => {
      remoteStream.addTrack(ev.track);
      // Re-emit each time so consumers can re-render.
      this._emit(
        StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED,
        participant,
        [remoteStream]
      );
    };

    // Monitor subscriber connection health and auto-resubscribe on failure.
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this._handleSubscriberConnectionLoss(participant.id);
      }
    });
    pc.addEventListener('iceconnectionstatechange', () => {
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        this._handleSubscriberConnectionLoss(participant.id);
      }
    });

    const subscriber = {
      pc,
      stream: remoteStream,
      info: participant,
      subscribeState: StageParticipantSubscribeState.ATTEMPTING_SUBSCRIBE,
      resource: null,
      reconnectTimer: null,
      audioLevelTimer: null,
    };
    this._subscribers.set(participant.id, subscriber);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGather(pc);

    const sdp = pc.localDescription && pc.localDescription.sdp;
    if (!sdp) throw new Error('Failed to generate WHEP local SDP');

    const whepUrl = this._buildUrl('/whep')
      + '?participantId=' + encodeURIComponent(participant.id);

    const res = await fetch(whepUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/sdp',
        'Authorization': `Bearer ${this._token}`,
      },
      body: sdp,
    });

    if (!res.ok) {
      subscriber.subscribeState = StageParticipantSubscribeState.SUBSCRIBE_ERROR;
      this._teardownSubscriber(participant.id, subscriber);
      this._subscribers.delete(participant.id);
      throw new Error(`WHEP failed: ${res.status} ${res.statusText}`);
    }

    const answerSdp = await res.text();
    subscriber.resource = res.headers.get('Location') || null;
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

    subscriber.subscribeState = StageParticipantSubscribeState.SUBSCRIBED;

    // Active-speaker signal — start ~1Hz audioLevel sampling.
    this._startAudioLevelMonitor(subscriber);
  }

  /**
   * Sample audio level from `subscriber.pc.getStats()` ~1Hz and emit
   * STAGE_PARTICIPANT_AUDIO_LEVEL. Active-speaker UI on the consumer
   * (gateway useHangoutEmbed) reads this stream to highlight whoever
   * is currently speaking.
   *
   * Skips silently for video-only subscribers (no inbound-rtp/audio
   * entry, no level to report) so this is safe to call unconditionally.
   * Cleaned up by _teardownSubscriber.
   */
  _startAudioLevelMonitor(subscriber) {
    if (!subscriber || !subscriber.pc || subscriber.audioLevelTimer) return;
    if (typeof subscriber.pc.getStats !== 'function') return;

    subscriber.audioLevelTimer = setInterval(async () => {
      let stats;
      try { stats = await subscriber.pc.getStats(); }
      catch (_e) { return; }
      if (!stats || typeof stats.forEach !== 'function') return;

      let level = null;
      stats.forEach((report) => {
        if (!report || level != null) return;
        // RTCInboundRtpStreamStats with kind==='audio' carries audioLevel
        // (range 0..1) on browsers that implement the receiver-side
        // audio-level extension. Chrome / WebKit both populate this.
        const isInboundAudio = (report.type === 'inbound-rtp')
          && (report.kind === 'audio' || report.mediaType === 'audio');
        if (isInboundAudio && typeof report.audioLevel === 'number') {
          level = report.audioLevel;
        }
      });
      if (level == null) return;

      this._emit(
        StageEvents.STAGE_PARTICIPANT_AUDIO_LEVEL,
        subscriber.info,
        level,
      );
    }, 1000);
  }

  _teardownSubscriber(_pid, sub) {
    if (!sub) return;
    // Cancel any pending reconnect.
    if (sub.reconnectTimer) {
      clearTimeout(sub.reconnectTimer);
      sub.reconnectTimer = null;
    }
    if (sub.audioLevelTimer) {
      clearInterval(sub.audioLevelTimer);
      sub.audioLevelTimer = null;
    }
    if (sub.resource) {
      try {
        const url = absoluteUrl(sub.resource, this._httpBase);
        // Best-effort. Don't await — we're tearing down.
        fetch(url, {
          method: 'DELETE',
          headers: { 'Authorization': `Bearer ${this._token}` },
        }).catch(() => {});
      } catch (_e) { /* */ }
    }
    try { sub.pc && sub.pc.close(); } catch (_e) { /* */ }
    if (sub.stream && sub.info) {
      this._emit(
        StageEvents.STAGE_PARTICIPANT_STREAMS_REMOVED,
        sub.info,
        [sub.stream]
      );
    }
  }

  // -------------------- internals: misc --------------------

  _setConnectionState(next) {
    if (next === this._connectionState) return;
    this._connectionState = next;
    this._emit(StageEvents.STAGE_CONNECTION_STATE_CHANGED, next);
  }

  _buildUrl(path) {
    // Channel-scoped paths: /api/channels/:arn/whip, .../whep, etc.
    // Falls back to root-prefixed path when no ARN is present (legacy/test).
    const arn = this._channelArn();
    if (arn && (path === '/whip' || path === '/whep')) {
      return `${this._httpBase}/api/channels/${encodeURIComponent(arn)}${path}`;
    }
    return this._httpBase + path;
  }

  /**
   * The channel/stage ARN, extracted from the JWT claims. WHIP/WHEP/WS
   * paths are scoped to this. Returns null when not derivable.
   */
  _channelArn() {
    return this._localParticipant.arn
      || this._tokenClaims.channelArn
      || this._tokenClaims.stageArn
      || this._tokenClaims.arn
      || null;
  }

  /**
   * AWS-compat: re-evaluate `stageStreamsToPublish` and update the published
   * tracks accordingly. Consumers call this after swapping camera ↔ screen
   * share so the publisher PC starts sending the new track.
   *
   * Strategy: replace each existing sender's track in-place when kind
   * matches; add a new track when a kind appears that wasn't there; close
   * senders whose kind disappears.
   */
  refreshStrategy() {
    if (!this._publisherPc) {
      // Not publishing yet — nothing to refresh. The current published
      // stream will be picked up the next time publish() runs.
      return;
    }
    const streams = this._collectLocalStreams();
    const desiredTracks = streams
      .map((s) => (s && typeof s.getMediaStreamTrack === 'function')
        ? s.getMediaStreamTrack()
        : (s && s.mediaStreamTrack) || null)
      .filter(Boolean);

    const pc = this._publisherPc;
    const senders = pc.getSenders ? pc.getSenders() : [];

    // Replace tracks by kind; collect kinds we've matched so unmatched
    // desired tracks can be added below.
    const matched = new Set();
    for (const sender of senders) {
      const sTrack = sender.track;
      const sKind = sTrack && sTrack.kind;
      if (!sKind) continue;
      // Find first desired track of same kind we haven't matched yet.
      const next = desiredTracks.find((t) => t.kind === sKind && !matched.has(t));
      if (next) {
        matched.add(next);
        if (next !== sTrack) {
          try { sender.replaceTrack(next); } catch (_e) { /* */ }
        }
      } else {
        // No desired track of this kind — drop the sender.
        try { sender.replaceTrack(null); } catch (_e) { /* */ }
      }
    }

    // Add tracks for kinds that didn't have a matching sender.
    for (const track of desiredTracks) {
      if (matched.has(track)) continue;
      // Build/refresh the canonical localStream so addTrack stays consistent.
      if (!this._localStream) this._localStream = new MediaStream();
      try {
        if (!this._localStream.getTracks().includes(track)) {
          this._localStream.addTrack(track);
        }
        pc.addTrack(track, this._localStream);
      } catch (_e) { /* swallow — best-effort */ }
    }
  }

  _shouldPublishLocal() {
    const fn = this._strategy && this._strategy.shouldPublishParticipant;
    if (typeof fn !== 'function') return true;
    try { return !!fn(this._localParticipant); }
    catch (_e) { return false; }
  }

  _shouldSubscribeTo(participant) {
    const fn = this._strategy && this._strategy.shouldSubscribeToParticipant;
    if (typeof fn !== 'function') return SubscribeType.AUDIO_VIDEO;
    let result;
    try { result = fn(participant); }
    catch (_e) { return SubscribeType.NONE; }
    if (result === true) return SubscribeType.AUDIO_VIDEO;
    if (result === false) return SubscribeType.NONE;
    return result;
  }

  _collectLocalStreams() {
    const fn = this._strategy && this._strategy.stageStreamsToPublish;
    if (typeof fn !== 'function') return [];
    try {
      const out = fn();
      return Array.isArray(out) ? out : [];
    } catch (_e) { return []; }
  }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function normalizeHttp(endpoint) {
  let s = String(endpoint).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s;
}

function httpToWs(httpUrl) {
  return httpUrl.replace(/^http/i, (m) => (m.toLowerCase() === 'https' ? 'wss' : 'ws'));
}

function absoluteUrl(maybeRelative, base) {
  if (/^https?:\/\//i.test(maybeRelative)) return maybeRelative;
  if (maybeRelative.startsWith('/')) return base + maybeRelative;
  return base + '/' + maybeRelative;
}

function waitForIceGather(pc, timeoutMs = 3000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    pc.addEventListener('icegatheringstatechange', onChange);
    setTimeout(done, timeoutMs);
  });
}

function streamsToMediaStream(localStageStreams) {
  const ms = new MediaStream();
  for (const s of localStageStreams) {
    const t = (s && typeof s.getMediaStreamTrack === 'function')
      ? s.getMediaStreamTrack()
      : (s && s.mediaStreamTrack)
        || null;
    if (t) ms.addTrack(t);
  }
  return ms;
}

function normalizeParticipant(msg) {
  if (!msg) return null;
  const p = msg.participant || msg.producer || msg;
  const id = p.participantId || p.id || p.producerId || msg.participantId
    || msg.producerId || msg.id;
  if (!id) return null;
  // SFU emits `${baseId}:screen` as the participantId for screen-share
  // tracks (msid colon is preserved end-to-end by the SDP rewriter — see
  // SFU commits 5846c8c/208bd7f). Surface this as a discriminator so
  // consumers (gateway useHangoutEmbed) can render a screen-share tile
  // distinct from the camera tile of the same human.
  const colonIdx = typeof id === 'string' ? id.lastIndexOf(':') : -1;
  const isScreenShare = colonIdx >= 0 && id.slice(colonIdx + 1) === 'screen';
  return {
    id,
    arn: p.arn || msg.arn || null,
    attributes: p.attributes || {},
    isLocal: false,
    isScreenShare,
    // The "human" pid this track belongs to. Equal to id for camera
    // tracks; the base half for `${base}:screen` tracks. Lets consumers
    // group screen + camera under one Participant in their UI without
    // re-parsing the suffix everywhere.
    sourceParticipantId: isScreenShare ? id.slice(0, colonIdx) : id,
  };
}

// ----------------------------------------------------------------------------
// BroadcastClient — IVS Studio-style RTMP ingest (NOT IMPLEMENTED).
//
// The AWS `IVSBroadcastClient.create({ streamConfig, ingestEndpoint })` API is
// fundamentally different from Stage/WHIP: it encodes to FLV and pushes
// over RTMP/RTMPS to an AWS-IVS channel endpoint. There is no browser-side
// RTMP and the LVS publish path is WHIP, so a faithful translation requires
// a transcode layer we don't have.
//
// We expose the shape so that module-level imports + tree-shaking work
// (e.g. ui-components includes a video chunk that statically imports the
// default export), but every operation throws so misuse is loud rather than
// silently dropping bytes.
// ----------------------------------------------------------------------------

export const STANDARD_LANDSCAPE = Object.freeze({
  maxResolution: { width: 1280, height: 720 },
  maxFramerate: 30,
  maxBitrate: 3500000,
  // Marker so callers can detect they got the shim version.
  __shim: true,
});

export const STANDARD_PORTRAIT = Object.freeze({
  maxResolution: { width: 720, height: 1280 },
  maxFramerate: 30,
  maxBitrate: 3500000,
  __shim: true,
});

export const BASIC_LANDSCAPE = Object.freeze({
  maxResolution: { width: 852, height: 480 },
  maxFramerate: 30,
  maxBitrate: 1500000,
  __shim: true,
});

class _NotImplementedBroadcastClient {
  constructor(_config) {
    // eslint-disable-next-line no-console
    console.warn(
      '[local-ivs] IVSBroadcastClient is NOT implemented in @local-ivs/web-broadcast. '
      + 'Use the Stage API (publish/subscribe via WHIP/WHEP) instead. '
      + 'See README.md "API coverage matrix" for details.'
    );
  }
  attachPreview() { throw new Error('IVSBroadcastClient.attachPreview is NOT implemented in shim — use Stage'); }
  detachPreview() { throw new Error('IVSBroadcastClient.detachPreview is NOT implemented in shim — use Stage'); }
  addVideoInputDevice() { throw new Error('IVSBroadcastClient.addVideoInputDevice is NOT implemented — use LocalStageStream(track) + Stage.publish'); }
  removeVideoInputDevice() { throw new Error('IVSBroadcastClient.removeVideoInputDevice is NOT implemented — use Stage.refreshStrategy'); }
  addAudioInputDevice() { throw new Error('IVSBroadcastClient.addAudioInputDevice is NOT implemented — use LocalStageStream(track) + Stage.publish'); }
  removeAudioInputDevice() { throw new Error('IVSBroadcastClient.removeAudioInputDevice is NOT implemented'); }
  startBroadcast() { throw new Error('IVSBroadcastClient.startBroadcast (RTMP ingest) is NOT implemented in shim — LVS uses WHIP via Stage.publish'); }
  stopBroadcast() { /* best-effort no-op so cleanup paths don't throw */ }
  getAudioContext() { throw new Error('IVSBroadcastClient.getAudioContext is NOT implemented'); }
}

export const IVSBroadcastClient = Object.freeze({
  create(config) {
    return new _NotImplementedBroadcastClient(config);
  },
  STANDARD_LANDSCAPE,
  STANDARD_PORTRAIT,
  BASIC_LANDSCAPE,
});

// ----------------------------------------------------------------------------
// Default export — convenience for `import shim from ...` usage.
//
// AWS's `amazon-ivs-web-broadcast` ships IVSBroadcastClient as the default
// export. Preserve that shape so VNL-style `import IVSBroadcastClient, { STANDARD_LANDSCAPE }`
// resolves the default to the BroadcastClient factory and named imports to
// the surrounding utilities. Add Stage helpers as static properties for
// `import shim from ...; shim.Stage` consumers.
// ----------------------------------------------------------------------------

const _defaultExport = Object.assign(
  function _defaultExportThrows() {
    throw new Error('Call IVSBroadcastClient.create(...) — the default export is not directly invokable.');
  },
  IVSBroadcastClient,
  {
    Stage,
    LocalStageStream,
    StageEvents,
    StageConnectionState,
    SubscribeType,
    StageParticipantPublishState,
    StageParticipantSubscribeState,
    decodeJwt,
  }
);

export default _defaultExport;
