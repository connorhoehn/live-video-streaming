import { TypedEmitter } from './emitter.js';
import { decodeJwtClaims } from './jwt.js';
import { normalizeHttpOrigin } from './sdp.js';
import { LvsParticipant, normalizeParticipantId, isScreenSuffix } from './participant.js';
import { LvsTrack } from './track.js';
import { WhipPublisher } from './whip.js';
import { WhepSubscriber } from './whep.js';
import { StageDiscovery } from './discovery.js';

/**
 * LvsClient — first-class LVS-native client.
 *
 * Lifecycle:
 *   const client = new LvsClient({ endpoint, token });
 *   await client.connect();
 *   await client.publishCamera({ video, audio });
 *   await client.publishScreenShare({ video });
 *   ...
 *   await client.leave();
 *   client.destroy();
 *
 * Events: see README + index.d.ts for the typed surface.
 */
export class LvsClient extends TypedEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.endpoint                  Cluster origin (http(s)://).
   * @param {string} opts.token                     JWT (RS256/HS256 acceptable).
   * @param {() => string | Promise<string>} [opts.getAuthToken]
   *        Optional async refresh hook. When provided, the SDK calls it
   *        immediately before each WHIP/WHEP request and each StageDiscovery
   *        WS (re)connect, so a long-lived session survives the 1-hour
   *        stage-token expiry (hub#1249). `opts.token` is still required —
   *        the SDK reads it once to decode JWT claims (channelArn,
   *        participantId). When omitted, all transports reuse `opts.token`.
   * @param {string} [opts.participantId]           Override the JWT-derived id.
   * @param {string} [opts.channelArn]              Override the JWT-derived arn.
   * @param {RTCConfiguration} [opts.rtcConfig]
   * @param {boolean} [opts.autoSubscribe=true]     Auto-WHEP newcomers.
   * @param {'audio'|'video'|'audio-video'} [opts.subscribeKinds='audio-video']
   * @param {number} [opts.audioLevelHz=1]          Audio-level sample rate.
   * @param {typeof RTCPeerConnection} [opts.RTCPeerConnectionImpl]
   * @param {typeof WebSocket} [opts.WebSocketImpl]
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor(opts) {
    super();
    if (!opts || typeof opts !== 'object') {
      throw new Error('LvsClient requires an options object');
    }
    if (!opts.endpoint) throw new Error('LvsClient requires options.endpoint');
    if (!opts.token) throw new Error('LvsClient requires options.token');

    this._token = opts.token;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    this._claims = decodeJwtClaims(this._token) || {};
    this._httpOrigin = normalizeHttpOrigin(opts.endpoint);
    this._channelArn = opts.channelArn
      || this._claims.channelArn
      || this._claims.stageArn
      || this._claims.arn
      || null;
    if (!this._channelArn) {
      throw new Error('LvsClient could not resolve channelArn from token; pass options.channelArn');
    }
    const baseId = opts.participantId
      || this._claims.participantId
      || this._claims.mid
      || this._claims.sub
      || `lvs-${Math.random().toString(36).slice(2, 10)}`;
    this._participantId = normalizeParticipantId(baseId);

    // Wave 6 of the lvs-react migration: surface the LVS-side canonical
    // identifiers when the JWT carries them. Backward-compat: both fields
    // are null on legacy tokens (the SessionMember shape gracefully falls
    // back to participantId-based identity).
    //
    // - `_memberId` is the deterministic per-(sessionId, userId) seat key.
    //   Same across tabs of the same user; different across calls.
    // - `_userId` is the Cognito sub (or equivalent) carried as the JWT
    //   `sub` claim.
    this._memberId = (typeof this._claims.mid === 'string' && this._claims.mid)
      ? this._claims.mid
      : null;
    this._userId = (typeof this._claims.sub === 'string' && this._claims.sub)
      ? this._claims.sub
      : null;

    this._rtcConfig = opts.rtcConfig;
    this._autoSubscribe = opts.autoSubscribe !== false;
    this._subscribeKinds = opts.subscribeKinds || 'audio-video';
    this._audioLevelHz = Math.max(0, opts.audioLevelHz ?? 1);

    this._RTCPC = opts.RTCPeerConnectionImpl
      || (typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null);
    this._WS = opts.WebSocketImpl
      || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    this._fetch = opts.fetchImpl || globalThis.fetch;

    this._connectionState = 'disconnected';
    this._cameraPublisher = null;   // WhipPublisher for camera+mic
    this._screenPublisher = null;   // WhipPublisher for screen share
    this._publishedTracks = [];     // LvsTrack[] (local)
    this._subscribers = new Map();  // wireParticipantId -> { whep, tracks, stream, audioLevelTimer }
    this._participants = new Map(); // normalizedId -> LvsParticipant
    this._discovery = null;
    this._localParticipant = new LvsParticipant({
      id: this._participantId,
      isLocal: true,
      attributes: this._claims.attributes || {},
      channelArn: this._channelArn,
    });
    this._participants.set(this._participantId, this._localParticipant);
  }

  get participantId() { return this._participantId; }
  get channelArn() { return this._channelArn; }
  get connectionState() { return this._connectionState; }
  get localParticipant() { return this._localParticipant; }
  /** Wave 6: deterministic per-(session, user) memberId from JWT `mid` claim. Null on legacy tokens. */
  get memberId() { return this._memberId; }
  /** Wave 6: userId (Cognito sub) from JWT. Null on legacy tokens. */
  get userId() { return this._userId; }

  /**
   * Iterable view of remote participants in the channel (excludes local).
   */
  participants() {
    const out = [];
    for (const p of this._participants.values()) {
      if (!p.isLocal) out.push(p);
    }
    return out;
  }

  /**
   * Open the WS discovery transport. Publishing and subscribing become
   * available after this resolves.
   */
  async connect() {
    if (this._connectionState === 'connected' || this._connectionState === 'connecting') {
      return;
    }
    this._setConnectionState('connecting');
    try {
      this._discovery = new StageDiscovery({
        httpOrigin: this._httpOrigin,
        channelArn: this._channelArn,
        token: this._token,
        getAuthToken: this._getAuthToken,
        participantId: this._participantId,
        WebSocketImpl: this._WS,
      });
      this._wireDiscoveryEvents();
      await this._discovery.start();
      this._setConnectionState('connected');
    } catch (err) {
      this._setConnectionState('disconnected');
      this._emitError(err);
      throw err;
    }
  }

  /**
   * Publish camera + mic. Tracks must come from the host (getUserMedia or
   * other source); the SDK does not capture media itself.
   *
   * @param {object} opts
   * @param {MediaStreamTrack} [opts.video]
   * @param {MediaStreamTrack} [opts.audio]
   */
  async publishCamera(opts) {
    if (this._cameraPublisher) {
      throw new Error('camera/mic already published; call unpublishCamera() first');
    }
    const tracks = [];
    if (opts && opts.audio) tracks.push(opts.audio);
    if (opts && opts.video) tracks.push(opts.video);
    if (!tracks.length) {
      throw new Error('publishCamera requires at least one of { audio, video }');
    }
    const publisher = new WhipPublisher({
      httpOrigin: this._httpOrigin,
      channelArn: this._channelArn,
      token: this._token,
      getAuthToken: this._getAuthToken,
      participantId: this._participantId,
      tracks,
      rtcConfig: this._rtcConfig,
      RTCPeerConnectionImpl: this._RTCPC,
      fetchImpl: this._fetch,
    });
    try {
      await publisher.start();
    } catch (err) {
      this._emitError(err);
      throw err;
    }
    this._cameraPublisher = publisher;
    const wrapped = [];
    if (opts.audio) {
      wrapped.push(this._wrapLocalTrack(opts.audio, 'audio', this._participantId, publisher.pc));
    }
    if (opts.video) {
      wrapped.push(this._wrapLocalTrack(opts.video, 'video', this._participantId, publisher.pc));
    }
    for (const t of wrapped) {
      this._localParticipant._addTrack(t);
      this._publishedTracks.push(t);
      this.emit('trackPublished', { participant: this._localParticipant, track: t });
    }
    return wrapped;
  }

  /**
   * Publish a screen-share track. Wire protocol uses a `${participantId}:screen`
   * sub-pid producer so existing SFU fan-out routes it correctly, but the SDK
   * surface NEVER exposes the `:screen` suffix — consumers see
   * `track.kind === 'screen'` on the local participant's tracks.
   *
   * @param {object} opts
   * @param {MediaStreamTrack} opts.video
   * @param {MediaStreamTrack} [opts.audio]  Browser-tab audio if shared.
   */
  async publishScreenShare(opts) {
    if (this._screenPublisher) {
      throw new Error('screen share already published; call unpublishScreenShare() first');
    }
    if (!opts || !opts.video) {
      throw new Error('publishScreenShare requires options.video');
    }
    const tracks = [opts.video];
    if (opts.audio) tracks.push(opts.audio);
    const screenPid = `${this._participantId}:screen`;
    const publisher = new WhipPublisher({
      httpOrigin: this._httpOrigin,
      channelArn: this._channelArn,
      token: this._token,
      getAuthToken: this._getAuthToken,
      participantId: screenPid,
      tracks,
      rtcConfig: this._rtcConfig,
      RTCPeerConnectionImpl: this._RTCPC,
      fetchImpl: this._fetch,
    });
    try {
      await publisher.start();
    } catch (err) {
      this._emitError(err);
      throw err;
    }
    this._screenPublisher = publisher;
    const wrapped = [this._wrapLocalTrack(opts.video, 'screen', this._participantId, publisher.pc, this._participantId)];
    if (opts.audio) {
      wrapped.push(this._wrapLocalTrack(opts.audio, 'audio', this._participantId, publisher.pc, this._participantId));
    }
    for (const t of wrapped) {
      this._localParticipant._addTrack(t);
      this._publishedTracks.push(t);
      this.emit('trackPublished', { participant: this._localParticipant, track: t });
    }
    return wrapped;
  }

  async unpublishCamera() {
    if (!this._cameraPublisher) return;
    const tracksFromCamera = this._publishedTracks.filter(
      (t) => t.kind !== 'screen' && t.sourceParticipantId == null,
    );
    await this._cameraPublisher.stop();
    this._cameraPublisher = null;
    for (const t of tracksFromCamera) {
      this._localParticipant._removeTrack(t);
      const i = this._publishedTracks.indexOf(t);
      if (i >= 0) this._publishedTracks.splice(i, 1);
      this.emit('trackUnpublished', { participant: this._localParticipant, track: t });
    }
  }

  async unpublishScreenShare() {
    if (!this._screenPublisher) return;
    const screenTracks = this._publishedTracks.filter(
      (t) => t.kind === 'screen' || (t.sourceParticipantId === this._participantId && t !== this._publishedTracks[0]),
    );
    await this._screenPublisher.stop();
    this._screenPublisher = null;
    for (const t of screenTracks) {
      this._localParticipant._removeTrack(t);
      const i = this._publishedTracks.indexOf(t);
      if (i >= 0) this._publishedTracks.splice(i, 1);
      this.emit('trackUnpublished', { participant: this._localParticipant, track: t });
    }
  }

  /**
   * Tear down all subscribers, publishers, and the discovery transport.
   * After leave() the client is reusable; call connect() again to rejoin.
   */
  async leave() {
    if (this._connectionState === 'disconnected') return;
    this._setConnectionState('disconnecting');
    try { await this.unpublishCamera(); } catch (_e) { /* */ }
    try { await this.unpublishScreenShare(); } catch (_e) { /* */ }
    for (const [pid, sub] of [...this._subscribers]) {
      this._teardownSubscriber(pid, sub);
    }
    this._subscribers.clear();
    if (this._discovery) {
      try { this._discovery.stop(); } catch (_e) { /* */ }
      this._discovery = null;
    }
    for (const id of [...this._participants.keys()]) {
      if (id !== this._participantId) this._participants.delete(id);
    }
    this._setConnectionState('disconnected');
  }

  /**
   * Final teardown — drops listeners and releases any retained references.
   * The instance must not be reused after destroy().
   */
  destroy() {
    if (this._connectionState !== 'disconnected') {
      this.leave().catch(() => {});
    }
    this.removeAllListeners();
  }

  // -------------------- internals --------------------

  _wireDiscoveryEvents() {
    const d = this._discovery;
    if (!d) return;

    d.on('producer.added', (msg) => this._handleProducerAdded(msg));
    d.on('producer.removed', (msg) => this._handleProducerRemoved(msg));
    d.on('participant.left', (msg) => this._handleParticipantLeft(msg));
    d.on('recording.state.changed', (msg) => this.emit('recordingStateChanged', msg));
    d.on('audio.level', (msg) => this._handleAudioLevel(msg));
    // Forward generic `message` events for any frame type the discovery
    // WS didn't promote to a named verb. Wave 6 of the lvs-react
    // migration relies on this for `member.owner.changed` propagation
    // (see useLVSHangout's `client.on('message', ...)` listener) and
    // it's the canonical forward-compat path for any new server-emitted
    // stage-WS frame types: clients can opt in to handle them without a
    // lvs-client version bump.
    d.on('message', (msg) => this.emit('message', msg));
    d.on('error', (err) => this._emitError(err));
  }

  async _handleProducerAdded(msg) {
    const rawId = extractParticipantId(msg);
    if (!rawId) return;
    if (rawId === this._participantId || normalizeParticipantId(rawId) === this._participantId) {
      // Our own published producer surfaced back to us — ignore.
      return;
    }

    const isScreen = isScreenSuffix(rawId);
    const baseId = normalizeParticipantId(rawId);

    let participant = this._participants.get(baseId);
    const isNew = !participant;
    if (!participant) {
      participant = new LvsParticipant({
        id: baseId,
        isLocal: false,
        attributes: msg.attributes || {},
        channelArn: this._channelArn,
      });
      this._participants.set(baseId, participant);
    }

    if (isNew) {
      this.emit('participantJoined', { participant });
    }

    if (!this._autoSubscribe) return;
    if (this._subscribers.has(rawId)) return;
    try {
      await this._subscribeTo(rawId, participant, isScreen);
    } catch (err) {
      this._emitError(err);
    }
  }

  async _subscribeTo(wireId, participant, isScreen) {
    const subscriber = new WhepSubscriber({
      httpOrigin: this._httpOrigin,
      channelArn: this._channelArn,
      token: this._token,
      getAuthToken: this._getAuthToken,
      targetParticipantId: wireId,
      excludeParticipantId: this._participantId,
      kinds: this._subscribeKinds,
      rtcConfig: this._rtcConfig,
      RTCPeerConnectionImpl: this._RTCPC,
      fetchImpl: this._fetch,
    });
    const entry = {
      whep: subscriber,
      participant,
      isScreen,
      tracks: [],
      audioLevelTimer: null,
    };
    this._subscribers.set(wireId, entry);

    subscriber._initialTracksHandled = false;
    const pcWillBe = await subscriber.start();
    if (!pcWillBe || !pcWillBe.addEventListener) {
      // Mock or unusual implementation — accept and continue.
      return;
    }
    pcWillBe.addEventListener('track', (ev) => {
      const t = ev.track;
      const baseKind = t.kind;
      const lvsKind = (baseKind === 'video' && isScreen) ? 'screen' : baseKind;
      const track = new LvsTrack({
        mediaStreamTrack: t,
        kind: lvsKind,
        isLocal: false,
        participantId: participant.id,
        sourceParticipantId: isScreen ? participant.id : null,
        pc: pcWillBe,
      });
      entry.tracks.push(track);
      participant._addTrack(track);
      this.emit('trackPublished', { participant, track });
    });

    if (this._audioLevelHz > 0 && this._subscribeKinds !== 'video') {
      entry.audioLevelTimer = setInterval(
        () => this._sampleAudioLevel(entry),
        Math.round(1000 / this._audioLevelHz),
      );
    }
  }

  async _sampleAudioLevel(entry) {
    if (!entry || !entry.whep || !entry.whep.pc) return;
    const pc = entry.whep.pc;
    if (typeof pc.getStats !== 'function') return;
    let stats;
    try { stats = await pc.getStats(); }
    catch (_e) { return; }
    if (!stats || typeof stats.forEach !== 'function') return;
    let level = null;
    stats.forEach((report) => {
      if (!report || level != null) return;
      const isInboundAudio = (report.type === 'inbound-rtp')
        && (report.kind === 'audio' || report.mediaType === 'audio');
      if (isInboundAudio && typeof report.audioLevel === 'number') {
        level = report.audioLevel;
      }
    });
    if (level == null) return;
    entry.participant.audioLevel = level;
    this.emit('audioLevelChanged', { participant: entry.participant, audioLevel: level });
  }

  _handleProducerRemoved(msg) {
    const rawId = extractParticipantId(msg);
    if (!rawId) return;
    const sub = this._subscribers.get(rawId);
    if (sub) this._teardownSubscriber(rawId, sub);
    this._subscribers.delete(rawId);
  }

  _handleParticipantLeft(msg) {
    const rawId = extractParticipantId(msg);
    if (!rawId) return;
    const baseId = normalizeParticipantId(rawId);
    // Tear down any subscriber against this identity (camera and :screen).
    for (const [wireId, sub] of [...this._subscribers]) {
      if (wireId === baseId || wireId === `${baseId}:screen`) {
        this._teardownSubscriber(wireId, sub);
        this._subscribers.delete(wireId);
      }
    }
    const participant = this._participants.get(baseId);
    if (participant) {
      this._participants.delete(baseId);
      this.emit('participantLeft', { participant });
    }
  }

  _handleAudioLevel(msg) {
    const rawId = extractParticipantId(msg);
    if (!rawId) return;
    const baseId = normalizeParticipantId(rawId);
    const participant = this._participants.get(baseId);
    if (!participant) return;
    const level = typeof msg.level === 'number'
      ? msg.level
      : (typeof msg.audioLevel === 'number' ? msg.audioLevel : null);
    if (level == null) return;
    participant.audioLevel = level;
    this.emit('audioLevelChanged', { participant, audioLevel: level });
  }

  _teardownSubscriber(wireId, entry) {
    if (!entry) return;
    if (entry.audioLevelTimer) {
      clearInterval(entry.audioLevelTimer);
      entry.audioLevelTimer = null;
    }
    for (const track of entry.tracks) {
      entry.participant._removeTrack(track);
      this.emit('trackUnpublished', { participant: entry.participant, track });
    }
    entry.tracks = [];
    if (entry.whep) {
      entry.whep.stop().catch(() => {});
    }
  }

  _wrapLocalTrack(mediaStreamTrack, kind, participantId, pc, sourceParticipantId) {
    return new LvsTrack({
      mediaStreamTrack,
      kind,
      isLocal: true,
      participantId,
      sourceParticipantId: sourceParticipantId || null,
      pc,
    });
  }

  _setConnectionState(next) {
    if (next === this._connectionState) return;
    this._connectionState = next;
    this.emit('connectionStateChanged', next);
  }

  _emitError(err) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    } else {
      // eslint-disable-next-line no-console
      console.error('[lvs-client]', err);
    }
  }
}

function extractParticipantId(msg) {
  if (!msg || typeof msg !== 'object') return null;
  return msg.participantId
    || (msg.participant && msg.participant.id)
    || msg.id
    || null;
}
