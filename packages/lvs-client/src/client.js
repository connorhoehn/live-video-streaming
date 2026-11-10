import { TypedEmitter } from './emitter.js';
import { decodeJwtClaims } from './jwt.js';
import { normalizeHttpOrigin } from './sdp.js';
import { LvsParticipant, normalizeParticipantId, isScreenSuffix } from './participant.js';
import { LvsTrack } from './track.js';
import { WhipPublisher } from './whip.js';
import { WhepSubscriber } from './whep.js';
import { StageDiscovery, stageTerminationError } from './discovery.js';
import { ConnectionQualityMonitor } from './quality-monitor.js';
import { LvsParticipantsClient } from './participants-api.js';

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
 *
 * Publish control: LVS can revoke a participant's publishing without a kick
 * (stage frame `participant.publish-revoked`). For the local participant the
 * client then releases its camera and screen publishers (LVS has already
 * closed their transports, so no DELETE is sent), keeps viewing, and does
 * not republish; `publishRevoked` fires once that is done. A WHIP that LVS
 * refuses with `403 { reason: 'publish_revoked' }` rejects with code
 * `LVS_PUBLISH_REVOKED` and is not retried. After `publishGranted` the next
 * WHIP asks `getAuthToken({ forceRefresh: true, reason: 'publish-granted' })`
 * for a fresh token (a /api/sessions subscriber is promoted by a token
 * refresh), and the app publishes again when it chooses to.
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
   * @param {number} [opts.qualityHz=0.5]           Connection-quality poll rate Hz (default 0.5 = 2s interval). 0 disables.
   * @param {typeof RTCPeerConnection} [opts.RTCPeerConnectionImpl]
   * @param {typeof WebSocket} [opts.WebSocketImpl]
   * @param {typeof fetch} [opts.fetchImpl]
   *
   * `getAuthToken` is called with no argument, except for the first WHIP
   * after the local participant was granted publishing, which passes
   * `{ forceRefresh: true, reason: 'publish-granted' }`: return a token
   * minted after the grant (one that carries the publisher role).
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
    // The identity LVS will let this token publish under. A participant
    // JWT fixes the WHIP identity server-side: `?memberId=` /
    // `?participantId=` must name the token's `mid` or `participantId`
    // claim (optionally `:screen`), anything else is a 403. So publishes
    // key on the token's claims, never on an `opts.participantId` override
    // — the override still names the local participant in the SDK surface.
    // Null for a token that carries neither claim (a stream key, where the
    // caller chooses the id): publishes then use `_participantId`.
    this._tokenParticipantId = (typeof this._claims.participantId === 'string' && this._claims.participantId.trim())
      ? this._claims.participantId
      : null;
    this._publishIdentity = this._memberId || this._tokenParticipantId || null;

    this._rtcConfig = opts.rtcConfig;
    this._autoSubscribe = opts.autoSubscribe !== false;
    this._subscribeKinds = opts.subscribeKinds || 'audio-video';
    // Simulcast (0.5.0). The camera publishes DEFAULT_SIMULCAST_ENCODINGS
    // unless `simulcast: false` (or an explicit encodings array); screen
    // shares stay one full-resolution layer. `_preferredVideoLayers` is the
    // layer remote CAMERA subscriptions ask for (null → the SFU's default,
    // the highest); see setPreferredVideoLayers().
    this._simulcast = opts.simulcast === undefined ? true : opts.simulcast;
    this._preferredVideoLayers = opts.preferredVideoLayers && typeof opts.preferredVideoLayers === 'object'
      ? { ...opts.preferredVideoLayers } : null;
    this._audioLevelHz = Math.max(0, opts.audioLevelHz ?? 1);
    // qualityHz: default 0.5 Hz → 2 s interval. 0 disables quality polling.
    this._qualityHz = Math.max(0, opts.qualityHz ?? 0.5);

    this._RTCPC = opts.RTCPeerConnectionImpl
      || (typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null);
    this._WS = opts.WebSocketImpl
      || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    // Native fetch must be invoked with `this === globalThis` (or Window),
    // otherwise the browser throws "Failed to execute 'fetch' on 'Window':
    // Illegal invocation". Assigning to an instance field detaches `this`,
    // so bind explicitly.
    this._fetch = opts.fetchImpl || globalThis.fetch.bind(globalThis);

    this._connectionState = 'disconnected';
    this._cameraPublisher = null;   // WhipPublisher for camera+mic
    this._screenPublisher = null;   // WhipPublisher for screen share
    this._cameraOp = null;          // tail of the serialized camera lane (see _serialize)
    this._screenOp = null;          // tail of the serialized screen lane
    // Quality monitor for the OUTBOUND leg. Until this existed the SDK
    // watched every remote's transport and nothing at all on the one
    // transport the local user is judged by — so a broadcaster whose upload
    // had died was the last person in the room to find out.
    this._publishQualityMonitor = null;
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

    // Producer-state primitive: cache producerId → { participantId, kind }
    // learned from `producer.added` so PATCH calls (setProducerState) and
    // incoming `producer.state-changed` frames can hop to the right track.
    // Also tracks the latest state envelope per producerId for late-bound
    // LvsTrack creation (track event fires AFTER producer.added on some
    // browsers).
    this._producerIndex = new Map(); // producerId -> { participantId, kind, state }
    // F6 (2026-08-21) — participant liveness. When a remote participant's
    // LAST producer closes without a participant.left (tab crash, SFU
    // reap), the participant would otherwise linger in _participants
    // forever and render as a dead black tile. A grace timer per baseId
    // synthesizes participant-left if no new producer shows up in time.
    // Grace > camera-toggle churn (video producer close + reopen) and
    // > refresh re-publish, both of which cancel the timer via
    // _handleProducerAdded.
    this._orphanTimers = new Map(); // baseId -> timeout handle
    this._recoveringLegs = new Set(); // WhepSubscribers mid-ICE-recovery
    this._resubTimers = new Map();    // wireId -> pending re-subscribe timer
    this._orphanGraceMs = typeof opts.participantOrphanGraceMs === 'number'
      ? opts.participantOrphanGraceMs
      : 15000;
    // Session outage (0.4.6): the stage socket dropped after the session
    // was up, or the camera publisher's transport stopped connecting. The
    // client reads 'reconnecting' while it lasts; if it is not over within
    // this budget the session is treated as lost ('failed', error code
    // LVS_UNREACHABLE) so the app can offer Rejoin — a restarted SFU has
    // forgotten every producer and transport, so nothing short of a new
    // session brings the call back.
    this._outageGraceMs = typeof opts.outageGraceMs === 'number'
      ? opts.outageGraceMs
      : 10000;
    this._stageDown = false;
    this._outageTimer = null;
    this._publisherPcDown = false;
    this._localProducerIds = new Map(); // kind -> producerId (for local mute)
    this._localMuteIntent = new Map();  // kind -> boolean (explicit user intent)
    // Server-side speaker detection (LVS ActiveSpeakerManager). Once the
    // server has sent one batched `audio.level` frame it is the source of
    // `participant.audioLevel`; the per-subscriber getStats() sampling stops
    // writing it, so the two sources never fight over the same field.
    this._serverAudioLevels = false;
    this._activeSpeakerId = null;   // normalized wire id, or null
    // Cluster-wide audience of the channel (`viewer-count.changed`), or null
    // until the server has announced one.
    this._viewerCount = null;
    this._viewerCountApproximate = false;
    // Publish permission of the local participant. A subscriber token cannot
    // publish until a grant; a revocation (stage frame or a WHIP refused
    // with publish_revoked) holds until a grant.
    this._canPublish = this._claims.role !== 'subscriber';
    this._publishRevoked = false;
    // Set by a local grant: the next WHIP asks getAuthToken for a fresh token.
    this._forceTokenOnNextWhip = false;
    // 'revoked' | 'granted' from the last publish-control frame about us.
    this._lastLocalControl = null;
    // Last revoke (true) / grant (false) seen per remote participantId of a
    // publish-control frame, so a replayed frame is not announced twice.
    this._remotePublishState = new Map();
    this._participantsApi = null;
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
   * The participant the server last named dominant speaker (the local
   * participant included), or null. Null too when the server named someone
   * this client has no participant for yet — `activeSpeakerId` still has it.
   */
  get activeSpeaker() { return this._activeSpeakerId ? this._resolveParticipant(this._activeSpeakerId) : null; }
  /** Base participant id of the server's dominant speaker, or null. */
  get activeSpeakerId() { return this._activeSpeakerId; }
  /** The channel's last announced viewer count, or null before the first one. */
  get viewerCount() { return this._viewerCount; }
  /** True when the last announced viewer count was rounded or estimated. */
  get viewerCountApproximate() { return this._viewerCountApproximate; }
  /**
   * Whether the local participant may publish: false for a subscriber token
   * until a grant, and false while publishing is revoked.
   */
  get canPublish() { return this._canPublish && !this._publishRevoked; }
  /** True while LVS has revoked the local participant's publishing. */
  get publishRevoked() { return this._publishRevoked; }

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
  publishCamera(opts) {
    return this._serialize('_cameraOp', () => this._publishCameraNow(opts));
  }

  /**
   * Publish / unpublish run one at a time per lane (camera, screen).
   * `_cameraPublisher` / `_screenPublisher` are only assigned once WHIP
   * negotiation finishes, so without this an unpublish or a second publish
   * issued while a publish was still starting found nothing to stop and
   * started a second publisher: two producers, the first orphaned (never
   * closed, never swapped by replaceCameraTrack), and subscribers stuck on
   * whichever they picked. Seen from realtime-examples 2026-09-25:
   * setCameraEnabled(true) ~15 ms after join's publishCamera; effects then
   * reached only the new publisher.
   *
   * Each op runs after the previous one settles, success or failure; the
   * caller gets that op's own result or rejection, and a rejected op never
   * blocks the lane (the stored tail swallows it).
   *
   * @param {'_cameraOp'|'_screenOp'} lane
   * @param {() => Promise<any>} op
   */
  _serialize(lane, op) {
    const run = (this[lane] || Promise.resolve()).then(op, op);
    this[lane] = run.catch(() => {});
    return run;
  }

  /**
   * Resolves once every camera publish / unpublish issued so far has
   * settled (never rejects). Consumers that want to act on the CURRENT
   * camera publisher — `setCameraEnabled(true)` right after join, an
   * effects swap via replaceCameraTrack — await this first, so they see the
   * publisher join is still negotiating instead of finding nothing and
   * republishing on top of it.
   *
   * @returns {Promise<void>}
   */
  whenCameraIdle() {
    return this._cameraOp || Promise.resolve();
  }

  async _publishCameraNow(opts) {
    const tracks = [];
    if (opts && opts.audio) tracks.push(opts.audio);
    if (opts && opts.video) tracks.push(opts.video);
    if (this._cameraPublisher) {
      // The same tracks again — a second join-time caller that queued
      // behind the first publish, or a re-render replaying it — are
      // already on the wire: hand back the live LvsTracks, no second
      // publisher. Different tracks are still a caller error: unpublish
      // first, or replaceCameraTrack.
      const current = this._cameraTracks();
      const live = current.map((t) => t.mediaStreamTrack);
      if (tracks.length && tracks.length === live.length && tracks.every((t) => live.includes(t))) {
        return current;
      }
      throw new Error('camera/mic already published; call unpublishCamera() first');
    }
    if (!tracks.length) {
      throw new Error('publishCamera requires at least one of { audio, video }');
    }
    const publisher = new WhipPublisher({
      httpOrigin: this._httpOrigin,
      channelArn: this._channelArn,
      token: this._token,
      getAuthToken: this._whipAuthToken(),
      participantId: this._tokenParticipantId || this._publishIdentity || this._participantId,
      // Wave 6+ memberId — when present in the JWT, lets the SFU pin the
      // producer to the cross-tab seat identity. Null on legacy tokens;
      // the URL just omits the param and the SFU keys by participantId.
      memberId: this._memberId,
      tracks,
      simulcast: this._simulcast,
      rtcConfig: this._rtcConfig,
      RTCPeerConnectionImpl: this._RTCPC,
      fetchImpl: this._fetch,
    });
    try {
      await publisher.start();
    } catch (err) {
      // start() opens its RTCPeerConnection before it can fail (offer /
      // ICE / POST); nobody else holds the publisher, so close it here or
      // the pc leaks on every failed publish.
      await publisher.stop().catch(() => {});
      this._publishFailed(err);
      throw err;
    }
    this._cameraPublisher = publisher;
    this._publisherPcDown = false;
    this._watchPublisherPc(publisher.pc);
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
    this._startPublishQualityMonitor(publisher.pc);
    return wrapped;
  }

  /**
   * Watch the outbound leg and report its tier on `localParticipant`.
   *
   * Same monitor, same thresholds, same `connectionQualityChanged` event as
   * the subscriber legs — the only difference is that `participant.isLocal`
   * is true, which is how a consumer tells "my upload stopped" from "their
   * download stopped". Both matter; only the first one can be acted on by
   * the person seeing it.
   *
   * @param {RTCPeerConnection|null} pc
   */
  _startPublishQualityMonitor(pc) {
    if (this._publishQualityMonitor) return;
    if (!(this._qualityHz > 0) || !pc) return;
    const monitor = new ConnectionQualityMonitor({
      pc,
      intervalMs: Math.round(1000 / this._qualityHz),
      onChange: (quality, stats) => {
        this._localParticipant.connectionQuality = quality;
        this.emit('connectionQualityChanged', {
          participant: this._localParticipant,
          connectionQuality: quality,
          stats,
        });
      },
    });
    this._publishQualityMonitor = monitor;
    monitor.start();
  }

  /**
   * Tear the outbound monitor down and reset the reading.
   *
   * The reset is the load-bearing half: leaving the last tier on
   * `localParticipant` after unpublish means a consumer that renders a
   * "stalled" warning keeps rendering it for a session that no longer has a
   * publisher — the same class of stale-reading bug the stall state was
   * added to kill.
   */
  _stopPublishQualityMonitor() {
    if (!this._publishQualityMonitor) return;
    this._publishQualityMonitor.stop();
    this._publishQualityMonitor = null;
    if (this._localParticipant.connectionQuality !== 'unknown') {
      this._localParticipant.connectionQuality = 'unknown';
      this.emit('connectionQualityChanged', {
        participant: this._localParticipant,
        connectionQuality: 'unknown',
        stats: null,
      });
    }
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
  publishScreenShare(opts) {
    return this._serialize('_screenOp', () => this._publishScreenShareNow(opts));
  }

  async _publishScreenShareNow(opts) {
    if (this._screenPublisher) {
      throw new Error('screen share already published; call unpublishScreenShare() first');
    }
    if (!opts || !opts.video) {
      throw new Error('publishScreenShare requires options.video');
    }
    const tracks = [opts.video];
    if (opts.audio) tracks.push(opts.audio);
    // Suffix the MEMBER identity when we have one: the camera WHIP keys
    // its producers under memberId (`?memberId=<mid>`), so subscribers
    // index hank's camera participant by mid. Publishing the screen
    // under `${apiParticipantId}:screen` created a SECOND base identity
    // on every peer (`<apiPid>` vs `<mid>`) — a phantom avatar member
    // named like the sharer next to their real tile. `${mid}:screen`
    // collapses to the same base participant on subscribers while
    // keeping the `:screen` suffix every downstream check keys on.
    const screenPid = `${this._publishIdentity || this._participantId}:screen`;
    const publisher = new WhipPublisher({
      httpOrigin: this._httpOrigin,
      channelArn: this._channelArn,
      token: this._token,
      getAuthToken: this._whipAuthToken(),
      participantId: screenPid,
      // Intentionally omit `memberId` for the screen WHIP. The SFU
      // treats memberId as an alias for participantId
      // (`req.query.memberId || req.query.participantId` at
      // src/api/channels/index.js:218 — comment: "the two never need to
      // coexist on the same request — first non-empty wins"). If we
      // sent both, the SFU would key the screen producer under
      // `${memberId}` (the camera's pid) — stripping the `:screen`
      // suffix — so every downstream `endsWith(':screen')` check would
      // silently fail (multi-tab fan-out drops the screen producer at
      // dedup, recording leg-pairing collapses, first-media SLI loses
      // `kind=screen`). Sending participantId-only lets the SFU
      // register `${pid}:screen` as a distinct room participant.
      tracks,
      rtcConfig: this._rtcConfig,
      RTCPeerConnectionImpl: this._RTCPC,
      fetchImpl: this._fetch,
    });
    try {
      await publisher.start();
    } catch (err) {
      await publisher.stop().catch(() => {}); // see _publishCameraNow
      this._publishFailed(err);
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

  /**
   * Replace the live MediaStreamTrack for a camera/mic kind in place.
   * Called by consumers (e.g. useLVSHangout's `setCameraEnabled(true)`
   * recovery path) when the previous track ended (camera unplugged, OS
   * permission revoked) and a fresh getUserMedia track has been acquired.
   *
   * Swaps the WHIP sender's track via WhipPublisher.replaceTrack so the
   * server-side producer keeps its ID — avoids a full WHIP renegotiation
   * (which would issue a new producerId and force every WHEP subscriber
   * to tear down + reopen). Also swaps the wrapped LvsTrack's MediaStream
   * track so subsequent reads of `localParticipant.getTrack(kind)` see
   * the fresh one.
   *
   * @param {'audio'|'video'} kind
   * @param {MediaStreamTrack} nextTrack
   * @param {{ stopPrevious?: boolean }} [opts] stopPrevious defaults to
   *   true (re-acquire semantics: the old track is dead, release it).
   *   Pass false when the previous track must stay live — media-effects
   *   pipelines swap canvas ↔ raw on the same sender and swap the raw
   *   track back in later.
   * @returns {boolean} true if a publisher + matching local track existed
   *   and were swapped; false otherwise (caller should fall back to a
   *   full re-publish).
   */
  replaceCameraTrack(kind, nextTrack, opts = {}) {
    if (!this._cameraPublisher) return false;
    const local = this._publishedTracks.find(
      (t) => t.kind === kind && t.sourceParticipantId == null,
    );
    if (!local) return false;
    const swapped = this._cameraPublisher.replaceTrack(kind, nextTrack);
    if (!swapped) return false;
    local._swapMediaStreamTrack(nextTrack, opts.stopPrevious !== false);
    return true;
  }

  unpublishCamera() {
    return this._serialize('_cameraOp', () => this._unpublishCameraNow());
  }

  /** The local LvsTracks that belong to the camera/mic publisher. */
  _cameraTracks() {
    return this._publishedTracks.filter(
      (t) => t.kind !== 'screen' && t.sourceParticipantId == null,
    );
  }

  async _unpublishCameraNow(opts = {}) {
    if (!this._cameraPublisher) return;
    this._stopPublishQualityMonitor();
    const tracksFromCamera = this._cameraTracks();
    await this._cameraPublisher.stop({ notifyServer: opts.notifyServer !== false });
    this._cameraPublisher = null;
    if (this._publisherPcDown) {
      this._publisherPcDown = false;
      this._maybeRecovered();
    }
    for (const t of tracksFromCamera) {
      this._localParticipant._removeTrack(t);
      const i = this._publishedTracks.indexOf(t);
      if (i >= 0) this._publishedTracks.splice(i, 1);
      this.emit('trackUnpublished', { participant: this._localParticipant, track: t });
    }
  }

  unpublishScreenShare() {
    return this._serialize('_screenOp', () => this._unpublishScreenShareNow());
  }

  async _unpublishScreenShareNow(opts = {}) {
    if (!this._screenPublisher) return;
    const screenTracks = this._publishedTracks.filter(
      (t) => t.kind === 'screen' || (t.sourceParticipantId === this._participantId && t !== this._publishedTracks[0]),
    );
    await this._screenPublisher.stop({ notifyServer: opts.notifyServer !== false });
    this._screenPublisher = null;
    for (const t of screenTracks) {
      this._localParticipant._removeTrack(t);
      const i = this._publishedTracks.indexOf(t);
      if (i >= 0) this._publishedTracks.splice(i, 1);
      this.emit('trackUnpublished', { participant: this._localParticipant, track: t });
    }
  }

  /**
   * Which simulcast layer remote CAMERA video should arrive in (0.5.0):
   * `{ spatialLayer: 0 }` for thumbnail-sized tiles, a high layer (or
   * `null`, the SFU's default: the highest) for a large view. Applies to
   * every live camera subscription at once — LVS switches layers on the
   * live consumer, no re-subscribe — and to every subscription made after.
   * Screen shares are never downscaled. Resolves to how many subscriptions
   * LVS applied it to.
   * @param {{ spatialLayer?: number, temporalLayer?: number } | null} layers
   * @returns {Promise<number>}
   */
  async setPreferredVideoLayers(layers) {
    this._preferredVideoLayers = layers && typeof layers === 'object' ? { ...layers } : null;
    // `null` means "the highest": LVS clamps a layer above the publisher's
    // top one to its top one, so ask for a large one explicitly — a live
    // consumer keeps the last preference it was given otherwise.
    const target = this._preferredVideoLayers || { spatialLayer: 31 };
    const jobs = [];
    for (const [wireId, sub] of this._subscribers) {
      if (String(wireId).endsWith(':screen') || !sub || !sub.whep) continue;
      jobs.push(sub.whep.setPreferredLayers(target));
    }
    const results = await Promise.all(jobs);
    return results.filter(Boolean).length;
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
    for (const timer of this._orphanTimers.values()) clearTimeout(timer);
    this._orphanTimers.clear();
    for (const timer of this._resubTimers.values()) clearTimeout(timer);
    this._resubTimers.clear();
    if (this._outageTimer) { clearTimeout(this._outageTimer); this._outageTimer = null; }
    this._stageDown = false;
    this._publisherPcDown = false;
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
    // leave() → unpublishCamera() already stops it, but leave() is async and
    // destroy() is not; an interval left running past removeAllListeners()
    // polls a dead PC forever.
    if (this._publishQualityMonitor) {
      this._publishQualityMonitor.stop();
      this._publishQualityMonitor = null;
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
    d.on('active-speaker.changed', (msg) => this._handleActiveSpeaker(msg));
    d.on('viewer-count.changed', (msg) => this._handleViewerCount(msg));
    d.on('timed.metadata', (msg) => this._handleTimedMetadata(msg));
    d.on('participant.publish-revoked', (msg) => { this._handlePublishControl(msg, true).catch((err) => this._emitError(err)); });
    d.on('participant.publish-granted', (msg) => { this._handlePublishControl(msg, false).catch((err) => this._emitError(err)); });
    // Forward generic `message` events for any frame type the discovery
    // WS didn't promote to a named verb. Wave 6 of the lvs-react
    // migration relies on this for `member.owner.changed` propagation
    // (see useLVSHangout's `client.on('message', ...)` listener) and
    // it's the canonical forward-compat path for any new server-emitted
    // stage-WS frame types: clients can opt in to handle them without a
    // lvs-client version bump.
    d.on('message', (msg) => this.emit('message', msg));
    d.on('producer.state-changed', (msg) => this._handleProducerStateChanged(msg));
    d.on('error', (err) => this._emitError(err));
    d.on('transport', (state) => this._onStageTransport(state));
    // The pod is draining. Discovery moves the stage socket to another pod
    // on its own (no 'reconnecting', no error); this is the app's notice —
    // the WHIP/WHEP transports on that pod end when it finishes draining.
    d.on('going-away', (info) => this.emit('serverGoingAway', info));
    d.on('terminated', (info) => this._onStageTerminated(info));
  }

  /**
   * LVS ended the stage socket for good (4401 after any token refresh, 4403,
   * 4410); discovery will not reconnect. Always reported as `stageClosed`.
   * During connect() the rejected connect() carries the error; once
   * connected the session fails with it (LVS_KICKED / LVS_STAGE_FORBIDDEN /
   * LVS_AUTH_REJECTED).
   */
  _onStageTerminated(info) {
    this.emit('stageClosed', { ...info });
    if (this._connectionState !== 'connected' && this._connectionState !== 'reconnecting') return;
    const err = stageTerminationError(info);
    if (this._outageTimer) { clearTimeout(this._outageTimer); this._outageTimer = null; }
    this._emitError(err);
    this._setConnectionState('failed');
  }

  /**
   * The stage socket dropped ('down') or re-subscribed ('up') after the
   * session was established. See `_outageGraceMs`.
   */
  _onStageTransport(state) {
    if (state === 'down') {
      this._stageDown = true;
      this._enterOutage('stage socket closed');
      return;
    }
    this._stageDown = false;
    this._maybeRecovered();
  }

  /** Watch the camera publisher's transport for the same outage. */
  _watchPublisherPc(pc) {
    if (!pc || typeof pc.addEventListener !== 'function') return;
    const onState = () => {
      if (!this._cameraPublisher || this._cameraPublisher.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'disconnected' || st === 'failed') {
        this._publisherPcDown = true;
        this._enterOutage(`publisher transport ${st}`);
      } else if (st === 'connected') {
        this._publisherPcDown = false;
        this._maybeRecovered();
      }
    };
    pc.addEventListener('connectionstatechange', onState);
  }

  _enterOutage(reason) {
    if (this._connectionState !== 'connected' && this._connectionState !== 'reconnecting') return;
    if (this._connectionState === 'connected') this._setConnectionState('reconnecting');
    if (this._outageTimer) return;
    this._outageTimer = setTimeout(() => {
      this._outageTimer = null;
      if (!this._stageDown && !this._publisherPcDown) return;
      if (this._connectionState !== 'reconnecting' && this._connectionState !== 'connected') return;
      const err = new Error(`Lost the connection to LVS (${reason}) for ${Math.round(this._outageGraceMs / 1000)}s`);
      err.code = 'LVS_UNREACHABLE';
      this._emitError(err);
      this._setConnectionState('failed');
    }, this._outageGraceMs);
  }

  _maybeRecovered() {
    if (this._stageDown || this._publisherPcDown) return;
    if (this._outageTimer) {
      clearTimeout(this._outageTimer);
      this._outageTimer = null;
    }
    if (this._recoveringLegs.size === 0 && this._connectionState === 'reconnecting') {
      this._setConnectionState('connected');
    }
  }

  async _handleProducerAdded(msg) {
    const rawId = extractParticipantId(msg);
    if (!rawId) return;

    // Always index the producerId (even for our own) so setProducerState()
    // and incoming `producer.state-changed` frames can resolve back to a
    // participant + kind. The local-side cache also drives mute-from-this-tab.
    if (msg.producerId) {
      this._producerIndex.set(msg.producerId, {
        participantId: rawId,
        kind: msg.kind || null,
        state: msg.state || null,
        attributes: tokenAttributes(msg.attributes),
      });
    }

    // F6 — fresh producer means the participant is alive: cancel any
    // pending orphan eviction (camera toggled back on, refresh re-published).
    {
      const aliveId = normalizeParticipantId(rawId);
      const pending = this._orphanTimers.get(aliveId);
      if (pending) {
        clearTimeout(pending);
        this._orphanTimers.delete(aliveId);
      }
    }

    // Self-filter: skip producers that are OUR OWN echo. Match against
    // both the api participantId AND the memberId (JWT `mid`) — the SFU
    // keys producers under whichever the WHIP URL supplied
    // (`?memberId=` wins when present, see SFU api/channels/index.js).
    // Without the memberId arm here, the SDK creates a phantom remote
    // participant for every local-tab producer, doubling the member
    // count and inflating fanout consumers (skew=2).
    const baseId = normalizeParticipantId(rawId);
    const isSelfId = this._isSelfIdentity(rawId);
    if (isSelfId) {
      // Our own published producer surfaced back to us — capture the
      // producerId by kind so setProducerState({muted}) can PATCH it.
      if (msg.producerId && msg.kind) {
        this._localProducerIds.set(msg.kind, msg.producerId);
        // Flush a mute that raced ahead of this echo: the user toggled
        // camera/mic before we learned the producerId, so
        // setLocalTrackMuted returned {queued:true} without a PATCH.
        // Keyed on EXPLICIT intent — _muted also folds in W3C decoder
        // starvation, which would false-positive a mute on join.
        if (this._localMuteIntent.get(msg.kind) === true) {
          this.setProducerState(msg.producerId, { muted: true }).catch(() => {});
        }
      }
      return;
    }

    const isScreen = isScreenSuffix(rawId);
    // `baseId` already computed above for the self-filter check; reuse it.

    let participant = this._participants.get(baseId);
    const isNew = !participant;
    const attrs = tokenAttributes(msg.attributes);
    if (!participant) {
      participant = new LvsParticipant({
        id: baseId,
        isLocal: false,
        attributes: attrs ? { ...attrs } : {},
        channelArn: this._channelArn,
      });
      this._participants.set(baseId, participant);
    } else if (attrs && Object.keys(attrs).some((k) => participant.attributes[k] !== attrs[k])) {
      // The publisher's token attributes (CreateParticipantToken
      // `attributes`), carried on producer.added and the subscribed
      // snapshot. A later producer can bring them to a participant first
      // seen without (an older server, or a re-minted token).
      participant.attributes = { ...participant.attributes, ...attrs };
      this.emit('participantUpdated', { participant });
    }

    // F4 (2026-08-21): the SFU threads the JWT displayName claim onto
    // producer.added (live emits AND late-joiner replay). Fold it into
    // attributes so UIs label tiles by name instead of memberId UUIDs.
    // Applied to existing participants too — the name may arrive on a
    // later producer (e.g. audio-first join, video later).
    if (typeof msg.displayName === 'string' && msg.displayName
        && participant.attributes.displayName !== msg.displayName) {
      participant.attributes = { ...participant.attributes, displayName: msg.displayName };
      if (!isNew) this.emit('participantUpdated', { participant });
    }

    // 2026-08-24: the SFU also threads the JWT `sub` (the APPLICATION user
    // id, e.g. `dev-carol`) onto producer.added. Recording it here is what
    // makes `evictParticipantByUserId` possible — the roster is keyed on
    // memberId (uuidv5 of `${arn}#${userId}`), so without this claim an
    // app-level "carol left" signal cannot be matched to a tile at all.
    if (typeof msg.userId === 'string' && msg.userId
        && participant.attributes.userId !== msg.userId) {
      participant.attributes = { ...participant.attributes, userId: msg.userId };
      if (!isNew) this.emit('participantUpdated', { participant });
    }

    if (isNew) {
      this.emit('participantJoined', { participant });
    }

    if (!this._autoSubscribe) return;
    // v3.1 (Agent 2 audit) — the prior `_subscribers.has(rawId) return`
    // dedup caused permanent empty-tile bugs: a single 409/425/network
    // glitch on the first WHEP would leave a placeholder entry in
    // _subscribers, and every subsequent producer.added (gap-replay,
    // re-emit) was a no-op. Now we only dedup against subscribers
    // that are actually open or in-flight; failed-prior-attempt
    // entries are retried.
    const existing = this._subscribers.get(rawId);
    if (existing && (existing.state === 'open' || existing.state === 'connecting')) return;
    try {
      await this._subscribeTo(rawId, participant, isScreen);
    } catch (err) {
      // A subscribe to a peer who is no longer there is about that peer's
      // media, not our session: LVS answers 409 when the target has no
      // producers (it left while our POST waited on ICE gathering, up to
      // 4 s), and the producer.removed may already have landed. Apps treat
      // `error` as fatal and hang up — a three-person call ended for both
      // survivors when the third tab was killed. The leg stays 'failed', so
      // a later producer.added for the peer retries it.
      if (this._isDepartedPeerSubscribeFailure(rawId, err)) return;
      this._emitError(err);
    }
  }

  /** The WHEP to `rawId` failed because the peer has gone: LVS said so
   *  (409), or its producers were removed while the POST was in flight. */
  _isDepartedPeerSubscribeFailure(rawId, err) {
    if (err && err.status === 409) return true;
    return isScreenSuffix(rawId)
      ? !this._hasLiveProducersExact(rawId)
      : !this._hasLiveProducers(normalizeParticipantId(rawId));
  }

  async _subscribeTo(wireId, participant, isScreen) {
    // Exclude key: use memberId when present, falling back to the api
    // participantId. The SFU keys producers under whatever the WHIP URL
    // supplied (`?memberId=` wins per src/api/channels/index.js), so the
    // exclude check must match against the same key — otherwise WHEP
    // ends up subscribing to OUR OWN producer too, doubling consumers
    // (fanout skew=2) and adding a phantom self-remote tile.
    const excludeId = this._publishIdentity || this._participantId;
    const subscriber = new WhepSubscriber({
      httpOrigin: this._httpOrigin,
      channelArn: this._channelArn,
      token: this._token,
      getAuthToken: this._getAuthToken,
      targetParticipantId: wireId,
      excludeParticipantId: excludeId,
      kinds: this._subscribeKinds,
      // A screen share is always full resolution; cameras start on the
      // layer the app asked for.
      preferLayer: String(wireId).endsWith(':screen') ? null : this._preferredVideoLayers,
      rtcConfig: this._rtcConfig,
      RTCPeerConnectionImpl: this._RTCPC,
      fetchImpl: this._fetch,
    });
    // Aggregate per-leg ICE recovery into the client connectionState
    // (2026-08-22). WhepSubscriber has emitted 'recovering'/'open' since
    // the recovery-ladder work, but NOTHING consumed it — the documented
    // 'reconnecting' aggregate state never fired and consumers' banners
    // (ReconnectingBanner keyed on phase==='reconnecting') never showed
    // during a network drop; tiles just froze silently.
    subscriber.onConnectionStateChange((legState) => this._onLegState(subscriber, legState));
    const entry = {
      whep: subscriber,
      participant,
      isScreen,
      tracks: [],
      audioLevelTimer: null,
      qualityMonitor: null,
      // v3.1 — Agent 2 audit: the parent dedup check
      // (_handleProducerAdded) gates on `state === 'open'|'connecting'`.
      // Mark connecting now; flip to 'open' after `subscriber.start()`
      // resolves; flip to 'failed' on throw so a follow-up
      // producer.added retries instead of silently no-op'ing.
      state: 'connecting',
    };
    this._subscribers.set(wireId, entry);

    // Register the track handler BEFORE awaiting start(). WhepSubscriber
    // wires `pc.ontrack` ahead of `setRemoteDescription(answer)` so the
    // microtask-queued track events that fire when the answer applies
    // can't race ahead of this handler — the previous post-await
    // `pc.addEventListener('track', …)` pattern lost every remote track
    // event on production browsers (Chromium dispatches before the JS
    // continuation runs), leaving `LvsParticipant.tracks` empty and the
    // member-tile filter (m.tracks.length > 0) dropping every remote.
    subscriber.onTrack((ev) => {
      const t = ev.track;
      const baseKind = t.kind;
      const lvsKind = (baseKind === 'video' && isScreen) ? 'screen' : baseKind;
      // Capture the receiver-grouped stream the browser already associated
      // with this inbound RTP. Without this, downstream React layers build
      // their own `new MediaStream([t])` wrappers, and the browser's
      // `addtrack` / `mute` / `unmute` events never fire on those hand-
      // built wrappers — only on the original receiver stream. The
      // consumer-side "is media flowing right now" UI gate
      // (`MediaStreamTrack.muted` / `streamHasUsableVideo`) then sees
      // `muted:true` forever and renders the Avatar fallback.
      const inboundStream = (ev.streams && ev.streams[0]) || null;
      const track = new LvsTrack({
        mediaStreamTrack: t,
        kind: lvsKind,
        isLocal: false,
        participantId: participant.id,
        sourceParticipantId: isScreen ? participant.id : null,
        pc: subscriber.pc,
        inboundStream,
      });
      // Apply any producer-state envelope the index has buffered for
      // this (participant, kind) — covers the race where producer.added
      // (with state) arrives BEFORE the WHEP 'track' event.
      for (const [, idxEntry] of this._producerIndex) {
        if (idxEntry.participantId === participant.id && idxEntry.kind === lvsKind && idxEntry.state) {
          if (typeof idxEntry.state.muted === 'boolean') {
            track._muted = idxEntry.state.muted;
          }
          track._state = idxEntry.state;
          break;
        }
      }
      entry.tracks.push(track);
      participant._addTrack(track);
      this.emit('trackPublished', { participant, track });
    });
    try {
      await subscriber.start();
      entry.state = 'open';
    } catch (err) {
      // Mark failed so a follow-up producer.added (gap-replay or live
      // re-emit) retries via `_handleProducerAdded`'s open|connecting
      // gate. Previously a failure here left state:'connecting'
      // forever, which the new dedup treats as in-flight and skips.
      entry.state = 'failed';
      throw err;
    }

    if (this._audioLevelHz > 0 && this._subscribeKinds !== 'video') {
      entry.audioLevelTimer = setInterval(
        () => this._sampleAudioLevel(entry),
        Math.round(1000 / this._audioLevelHz),
      );
    }

    if (this._qualityHz > 0 && subscriber.pc) {
      const monitor = new ConnectionQualityMonitor({
        pc: subscriber.pc,
        intervalMs: Math.round(1000 / this._qualityHz),
        onChange: (quality, stats) => {
          entry.participant.connectionQuality = quality;
          this.emit('connectionQualityChanged', { participant: entry.participant, connectionQuality: quality, stats });
        },
      });
      entry.qualityMonitor = monitor;
      monitor.start();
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
    if (this._serverAudioLevels) return;
    entry.participant.audioLevel = level;
    this.emit('audioLevelChanged', { participant: entry.participant, audioLevel: level });
  }

  _handleProducerRemoved(msg) {
    const rawId = extractParticipantId(msg);
    if (!rawId) return;
    const sub = this._subscribers.get(rawId);
    if (sub) this._teardownSubscriber(rawId, sub);
    this._subscribers.delete(rawId);
    if (msg && msg.producerId) {
      this._producerIndex.delete(msg.producerId);
      // Local producerId cache may carry the same producerId.
      for (const [kind, pid] of this._localProducerIds) {
        if (pid === msg.producerId) this._localProducerIds.delete(kind);
      }
    }

    // 2026-08-22 — REPUBLISH RACE. A publisher that re-publishes (camera
    // off→on takes unpublish + publish, and any full re-WHIP does) emits
    // producer.added for the NEW producers and producer.removed for the
    // OLD ones, and they can arrive in either order. When `added` lands
    // first it is skipped (the subscriber is still 'open'), and then this
    // teardown deletes the subscriber — leaving the peer with no
    // subscriber and no further events to trigger one. The tile stays
    // black forever. If the participant still has live producers after
    // the teardown, re-subscribe immediately.
    {
      const baseForResub = normalizeParticipantId(rawId);
      const isSelfResub = this._isSelfIdentity(baseForResub);
      if (!isSelfResub && this._autoSubscribe) {
        // Coalesce: a participant's audio and video removals arrive
        // back-to-back, so deciding on the FIRST one re-subscribes while
        // the second producer is still mid-teardown — a wasted WHEP that
        // is immediately torn down again. Settle on a macrotask so the
        // whole removal burst (and any replacement producer.added) has
        // landed before we judge whether media still exists.
        if (this._resubTimers.has(rawId)) clearTimeout(this._resubTimers.get(rawId));
        const t = setTimeout(() => {
          this._resubTimers.delete(rawId);
          const stillOpen = this._subscribers.get(rawId);
          if (stillOpen && (stillOpen.state === 'open' || stillOpen.state === 'connecting')) return;
          // Liveness must be checked for the EXACT pid being re-subscribed.
          // The original base-normalized check let a live CAMERA producer
          // green-light a resub to the `:screen` pid whose producer had
          // just been removed (screen-share stop) — a guaranteed-409 WHEP
          // whose error escalated to session death on the subscriber side
          // (found 2026-08-25 by the media-effects audit; no effects
          // involved).
          const liveForRaw = isScreenSuffix(rawId)
            ? this._hasLiveProducersExact(rawId)
            : this._hasLiveProducers(baseForResub);
          if (!liveForRaw) return;
          const participant = this._participants.get(baseForResub);
          if (!participant) return;
          // An opportunistic resub that fails is NOT a session error —
          // the next producer.added retries (entry.state==='failed' path).
          // Emitting it tore down otherwise-healthy calls in consumers
          // that treat client errors as fatal.
          this._subscribeTo(rawId, participant, isScreenSuffix(rawId))
            .catch(() => { /* retried by the next producer.added */ });
        }, 250);
        if (typeof t.unref === 'function') t.unref();
        this._resubTimers.set(rawId, t);
      }
    }

    // F6 — was that the participant's LAST producer? If so, start the
    // orphan grace timer; expiry without a new producer synthesizes
    // participant-left so consumers drop the dead tile. Self is exempt
    // (local producers are managed by the publish path).
    const baseId = normalizeParticipantId(rawId);
    if (this._isSelfIdentity(baseId)) return;
    if (!this._participants.has(baseId)) return;
    if (this._hasLiveProducers(baseId)) return;
    if (this._orphanTimers.has(baseId)) return;
    const timer = setTimeout(() => {
      this._orphanTimers.delete(baseId);
      // Re-check on fire — a producer may have raced in between the
      // schedule and now without hitting the cancel path.
      if (this._hasLiveProducers(baseId)) return;
      this._handleParticipantLeft({ participantId: baseId });
    }, this._orphanGraceMs);
    // Don't hold the process open for a grace timer (Node consumers/tests).
    if (typeof timer.unref === 'function') timer.unref();
    this._orphanTimers.set(baseId, timer);
  }

  /**
   * Is this wire id (or its `:screen` base) one of OUR identities? LVS keys
   * our producers under whatever the WHIP named — memberId when the token
   * has one, else the token's participantId, else the local id — so all
   * three count as self.
   */
  _isSelfIdentity(rawId) {
    if (!rawId) return false;
    const baseId = normalizeParticipantId(rawId);
    for (const id of [this._participantId, this._memberId, this._tokenParticipantId]) {
      if (id && (rawId === id || baseId === id)) return true;
    }
    return false;
  }

  /** F6 — does the producer index still carry any producer for this baseId? */
  _hasLiveProducers(baseId) {
    for (const entry of this._producerIndex.values()) {
      if (entry.participantId && normalizeParticipantId(entry.participantId) === baseId) {
        return true;
      }
    }
    return false;
  }

  /** Exact-pid variant — no base normalization. A `:screen` sub-pid is
   *  live only if a producer is registered under that precise id; the
   *  base participant's camera must NOT satisfy a screen-pid check. */
  _hasLiveProducersExact(rawId) {
    for (const entry of this._producerIndex.values()) {
      if (entry.participantId === rawId) return true;
    }
    return false;
  }

  /**
   * Producer-state observer. Applies the patched state envelope to the
   * matching remote LvsTrack(s) and re-emits `producerStateChanged` so
   * consumer UI (mute icons, etc.) re-renders.
   *
   * The envelope is forward-compatible: unknown state keys are stored
   * untouched. v1 surfaces `state.muted` onto LvsTrack.muted.
   */
  _handleProducerStateChanged(msg) {
    if (!msg || !msg.producerId || !msg.state) return;
    const idx = this._producerIndex.get(msg.producerId) || {};
    const next = { ...(idx.state || {}), ...msg.state };
    this._producerIndex.set(msg.producerId, {
      participantId: idx.participantId || msg.participantId || null,
      kind: idx.kind || msg.kind || null,
      state: next,
    });

    // Locate the LvsTrack(s) for this producer and apply the state. We
    // walk the per-participant subscriber tracks because the producerId
    // isn't currently stamped onto LvsTrack itself (race: the WHEP
    // 'track' event can fire before producer.added arrives — keeping the
    // index as the source of truth keeps things consistent).
    const participantId = idx.participantId || msg.participantId;
    if (!participantId) return;
    const baseId = normalizeParticipantId(participantId);
    const isScreen = msg.kind === 'screen';
    const wireId = isScreen ? `${baseId}:screen` : baseId;
    const sub = this._subscribers.get(wireId) || this._subscribers.get(baseId);
    if (!sub) {
      // Track not yet attached — the index has the state, _subscribeTo
      // will fold it in when the track event fires.
      this.emit('producerStateChanged', { producerId: msg.producerId, participantId: baseId, kind: msg.kind, state: next });
      return;
    }
    for (const track of sub.tracks) {
      // Match by kind so an audio-state change doesn't flip the video track.
      if (msg.kind && track.kind !== msg.kind) continue;
      if (typeof next.muted === 'boolean') {
        track._muted = next.muted;
      }
      track._state = next;
    }
    this.emit('producerStateChanged', { producerId: msg.producerId, participantId: baseId, kind: msg.kind, state: next });
  }

  /**
   * PATCH a producer's state envelope. Owner-authz on the server: the
   * caller's JWT must own the producer (mid match), OR be an admin token.
   * Returns the server's full state envelope on success.
   *
   * Convenience: `setLocalTrackMuted(kind, muted)` for the common path
   * (mute audio / disable camera from this tab).
   */
  async setProducerState(producerId, patch) {
    if (!producerId) throw new Error('setProducerState: producerId required');
    if (!patch || typeof patch !== 'object') throw new Error('setProducerState: patch object required');
    const url = `${this._httpOrigin}/api/channels/${encodeURIComponent(this._channelArn)}/producers/${encodeURIComponent(producerId)}/state`;
    const token = this._getAuthToken
      ? await Promise.resolve(this._getAuthToken())
      : this._token;
    const res = await this._fetch(url, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`setProducerState failed: ${res.status} ${body}`);
      err.status = res.status;
      throw err;
    }
    // Use text+parse instead of res.json() so the SDK works against any
    // fetch implementation that returns a partial Response.
    const raw = await res.text();
    let result;
    try { result = JSON.parse(raw); }
    catch { result = { state: {} }; }
    // Mirror the new state into the local index so subsequent reads see
    // it without waiting for the stage-WS round-trip.
    if (result && result.state) {
      const idx = this._producerIndex.get(producerId) || {};
      this._producerIndex.set(producerId, {
        participantId: idx.participantId || result.participantId || null,
        kind: idx.kind || result.kind || null,
        state: result.state,
      });
    }
    return result;
  }

  /**
   * Mute / unmute one of THIS tab's local producer tracks by kind. Flips
   * the local MediaStreamTrack.enabled for instant UI feedback, then
   * PATCHes the server so other clients see the new state via
   * `producer.state-changed`. Idempotent.
   */
  async setLocalTrackMuted(kind, muted) {
    this._localMuteIntent.set(kind, !!muted);
    const localTrack = this._publishedTracks.find((t) => t.kind === kind);
    if (localTrack && localTrack.mediaStreamTrack) {
      localTrack.mediaStreamTrack.enabled = !muted;
      localTrack._muted = !!muted;
    }
    const producerId = this._localProducerIds.get(kind);
    if (!producerId) {
      // Race: PATCH lands once the producer.added arrives. The local
      // mediaStreamTrack.enabled flip already gives instant UX.
      return { producerId: null, queued: true };
    }
    return this.setProducerState(producerId, { muted: !!muted });
  }

  /**
   * Evict a remote participant NOW, by application user id.
   *
   * Why this exists: the SFU is the slowest thing in the system at
   * noticing a departure. A peer whose process dies keeps its WHIP
   * transport alive until ICE consent expires — measured at ~45s locally,
   * and only then does `participant.left` fan out. Meanwhile the
   * application's own signaling plane (the gateway's call service) sees
   * the socket close in ~10ms and already tells every peer WHO left, by
   * app user id. This method is the door that lets that fast signal
   * reach the roster.
   *
   * The `userId` here is the APP identity (`dev-carol`), never a
   * memberId. It matches against `attributes.userId`, which the SFU
   * stamps from the participant token's `sub` claim.
   *
   * Deliberately narrow:
   *  - Remote participants only. A signal about ourselves never removes
   *    our own local tile.
   *  - Full departures only. This is not a path for `:screen` sub-identity
   *    teardown — stopping a screen share must never remove the human, and
   *    the gateway does not emit a departure for it anyway.
   *  - Idempotent. Evicting someone already gone is a no-op, and the SFU's
   *    own late `participant.left` for the same person lands on an empty
   *    roster entry and does nothing.
   *
   * A peer who rejoins gets a fresh `producer.added`, which rebuilds the
   * participant from scratch — so an eviction that turns out to be
   * premature (a refresh) self-heals.
   *
   * @param {string} userId application user id
   * @returns {string[]} memberIds actually evicted (empty when no match)
   */
  evictParticipantByUserId(userId) {
    if (!userId || typeof userId !== 'string') return [];
    const evicted = [];
    for (const [id, p] of [...this._participants]) {
      if (p.isLocal) continue;
      if (!p.attributes || p.attributes.userId !== userId) continue;
      evicted.push(id);
    }
    for (const id of evicted) this._handleParticipantLeft({ participantId: id });
    return evicted;
  }

  _handleParticipantLeft(msg) {
    const rawId = extractParticipantId(msg);
    if (!rawId) return;
    const baseId = normalizeParticipantId(rawId);
    // J1 (2026-08-22) — a `:screen` departure is a SUB-IDENTITY leaving
    // (the sharer stopped sharing), NOT the human leaving the call.
    // normalizeParticipantId strips the suffix, so the old code deleted
    // the sharer's camera participant and they vanished from every
    // peer's grid. Tear down only the screen subscriber and return; the
    // base participant keeps its camera/audio tracks.
    if (String(rawId).endsWith(':screen')) {
      const wireId = `${baseId}:screen`;
      const sub = this._subscribers.get(wireId);
      if (sub) {
        this._teardownSubscriber(wireId, sub);
        this._subscribers.delete(wireId);
      }
      const owner = this._participants.get(baseId);
      if (owner) this.emit('participantUpdated', { participant: owner });
      return;
    }
    // F6 — a real (or synthesized) departure supersedes any pending
    // orphan-grace eviction.
    const pendingOrphan = this._orphanTimers.get(baseId);
    if (pendingOrphan) {
      clearTimeout(pendingOrphan);
      this._orphanTimers.delete(baseId);
    }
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

  // -------------------- publish control --------------------

  /**
   * The getAuthToken a new WhipPublisher uses. After a local grant its first
   * call asks for a fresh token (`{ forceRefresh: true, reason:
   * 'publish-granted' }`); a failed refresh leaves the request pending for
   * the next WHIP.
   */
  _whipAuthToken() {
    if (!this._getAuthToken) return null;
    let first = true;
    return async () => {
      if (first && this._forceTokenOnNextWhip) {
        first = false;
        this._forceTokenOnNextWhip = false;
        try {
          return await this._getAuthToken({ forceRefresh: true, reason: 'publish-granted' });
        } catch (err) {
          this._forceTokenOnNextWhip = true;
          throw err;
        }
      }
      first = false;
      return this._getAuthToken();
    };
  }

  /** A publish failed: a publish_revoked refusal is state, not an `error`. */
  _publishFailed(err) {
    if (err && err.code === 'LVS_PUBLISH_REVOKED') {
      // Called from inside a publish lane: record the revocation without
      // releasing (that would wait on this very lane). LVS closed whatever
      // else was published when it revoked, and its frame releases it.
      this._markLocalRevoked({
        participantId: this._tokenParticipantId || this._publishIdentity || this._participantId,
        userId: this._userId,
        reason: null,
        source: 'whip',
      });
      return;
    }
    this._emitError(err);
  }

  /** Is a publish-control frame about the local participant? */
  _isPublishControlForSelf(msg) {
    if (this._isSelfIdentity(msg.participantId)) return true;
    return Boolean(this._userId && typeof msg.userId === 'string' && msg.userId === this._userId);
  }

  /** The roster entry a publish-control frame names, if any. */
  _remoteForPublishControl(msg) {
    const base = normalizeParticipantId(msg.participantId);
    const byId = this._participants.get(base);
    if (byId && !byId.isLocal) return byId;
    if (typeof msg.userId !== 'string' || !msg.userId) return null;
    for (const p of this._participants.values()) {
      if (!p.isLocal && p.attributes && p.attributes.userId === msg.userId) return p;
    }
    return null;
  }

  /**
   * `participant.publish-revoked` / `participant.publish-granted`:
   * `{ participantId, userId?, reason? }`, where participantId is the
   * participant resource's id (the token's participantId claim). A revocation
   * covers every identity of the participant, its user id included, so a
   * frame naming our user id is about us too.
   */
  async _handlePublishControl(msg, revoked) {
    if (!msg || typeof msg.participantId !== 'string' || !msg.participantId) return;
    const info = {
      participantId: msg.participantId,
      userId: typeof msg.userId === 'string' && msg.userId ? msg.userId : null,
      reason: typeof msg.reason === 'string' && msg.reason ? msg.reason : null,
      source: 'stage',
    };
    if (this._isPublishControlForSelf(msg)) {
      if (revoked) {
        const changed = !this._publishRevoked;
        this._setLocalRevokedState(true);
        this._lastLocalControl = 'revoked';
        await this._releaseLocalPublish();
        if (changed) this.emit('publishRevoked', { ...info, participant: this._localParticipant, isLocal: true });
        return;
      }
      // LVS announces a grant only when the permission changed, so it is
      // news even when this client never saw the revocation (it was revoked
      // before connecting); a replay of the last frame is not.
      const changed = this._publishRevoked || !this._canPublish || this._lastLocalControl !== 'granted';
      this._setLocalRevokedState(false);
      this._lastLocalControl = 'granted';
      // Whatever the token says, the grant may have changed what LVS will
      // mint for it (a /api/sessions subscriber is promoted by refresh).
      this._forceTokenOnNextWhip = true;
      if (changed) this.emit('publishGranted', { ...info, participant: this._localParticipant, isLocal: true });
      return;
    }
    const participant = this._remoteForPublishControl(msg);
    if (this._remotePublishState.get(msg.participantId) === revoked
        && (!participant || participant.publishRevoked === revoked)) return;
    this._remotePublishState.set(msg.participantId, revoked);
    if (participant && participant.publishRevoked !== revoked) {
      participant.publishRevoked = revoked;
      this.emit('participantUpdated', { participant });
    }
    this.emit(revoked ? 'publishRevoked' : 'publishGranted', { ...info, participant, isLocal: false });
  }

  _setLocalRevokedState(revoked) {
    this._publishRevoked = revoked;
    this._localParticipant.publishRevoked = revoked;
    if (revoked) this._forceTokenOnNextWhip = false;
    else this._canPublish = true;
  }

  /** A WHIP was refused with publish_revoked. */
  _markLocalRevoked(info) {
    if (this._publishRevoked) return;
    this._setLocalRevokedState(true);
    this.emit('publishRevoked', { ...info, participant: this._localParticipant, isLocal: true });
  }

  /**
   * Stop and release the local camera and screen publishers after LVS
   * revoked publishing. Their transports are already closed server-side,
   * so no DELETE; runs in each publish lane so a publish still in flight
   * settles first. Media tracks stay the app's, as with unpublishCamera().
   */
  async _releaseLocalPublish() {
    await Promise.allSettled([
      this._serialize('_cameraOp', () => this._unpublishCameraNow({ notifyServer: false })),
      this._serialize('_screenOp', () => this._unpublishScreenShareNow({ notifyServer: false })),
    ]);
  }

  // -------------------- participant resource --------------------

  _participantsClient() {
    if (!this._participantsApi) {
      this._participantsApi = new LvsParticipantsClient({
        endpoint: this._httpOrigin,
        channelArn: this._channelArn,
        token: this._token,
        ...(this._getAuthToken ? { getAuthToken: () => this._getAuthToken() } : {}),
        fetchImpl: this._fetch,
      });
    }
    return this._participantsApi;
  }

  /**
   * ListParticipants with this client's credential. A participant token
   * reads the reduced view; the stream key, admin or service token the
   * owner-level one. See LvsParticipantsClient.
   */
  listParticipants(opts) { return this._participantsClient().listParticipants(opts); }

  /** GetParticipant with this client's credential. */
  getParticipant(participantId) { return this._participantsClient().getParticipant(participantId); }

  /**
   * Revoke a participant's publishing. Needs an owner-level credential (the
   * stream key, admin or service token) as this client's token; LVS answers
   * a participant token with 403 (`LvsRequestError`, code LVS_FORBIDDEN).
   */
  revokePublish(participantId, opts) { return this._participantsClient().revokePublish(participantId, opts); }

  /** Grant a participant's publishing back. Owner-level credential, as revokePublish. */
  grantPublish(participantId, opts) { return this._participantsClient().grantPublish(participantId, opts); }

  /** Local participant for any of our own identities, else the roster entry. */
  _resolveParticipant(rawId) {
    if (!rawId) return null;
    if (this._isSelfIdentity(rawId)) return this._localParticipant;
    return this._participants.get(normalizeParticipantId(rawId)) || null;
  }

  /**
   * `audio.level` from LVS's server-side observers: one frame per room
   * carrying every participant above the threshold (`levels: [{
   * participantId, producerId, volume, level }]`). Anyone not listed is
   * silent; an empty list is "nobody speaking".
   */
  _handleServerAudioLevels(msg) {
    this._serverAudioLevels = true;
    const byParticipant = new Map(); // LvsParticipant -> { level, volume }
    for (const l of msg.levels) {
      if (!l || typeof l.level !== 'number') continue;
      const participant = this._resolveParticipant(l.participantId);
      if (!participant) continue;
      const prev = byParticipant.get(participant);
      if (!prev || l.level > prev.level) {
        byParticipant.set(participant, { level: l.level, volume: typeof l.volume === 'number' ? l.volume : null });
      }
    }
    for (const participant of this._participants.values()) {
      const next = byParticipant.has(participant) ? byParticipant.get(participant).level : 0;
      if (participant.audioLevel === next) continue;
      participant.audioLevel = next;
      this.emit('audioLevelChanged', { participant, audioLevel: next });
    }
    const levels = [];
    for (const [participant, { level, volume }] of byParticipant) {
      levels.push({ participant, audioLevel: level, volume });
    }
    this.emit('audioLevels', { levels });
  }

  /**
   * LVS `viewer-count.changed`: the channel's cluster-wide audience. A
   * malformed frame is ignored; an unchanged value emits nothing.
   */
  _handleViewerCount(msg) {
    const n = msg ? msg.viewerCount : undefined;
    if (!Number.isSafeInteger(n) || n < 0) return;
    const approximate = msg.approximate === true;
    if (n === this._viewerCount && approximate === this._viewerCountApproximate) return;
    this._viewerCount = n;
    this._viewerCountApproximate = approximate;
    this.emit('viewerCountChanged', {
      viewerCount: n,
      approximate,
      channelArn: typeof msg.channelArn === 'string' ? msg.channelArn : this._channelArn,
      occurredAt: typeof msg.occurredAt === 'string' ? msg.occurredAt : null,
    });
  }

  _handleActiveSpeaker(msg) {
    const rawId = msg && typeof msg.participantId === 'string' && msg.participantId ? msg.participantId : null;
    const nextId = rawId ? normalizeParticipantId(rawId) : null;
    const selfNext = rawId && this._isSelfIdentity(rawId) ? this._localParticipant.id : nextId;
    if (selfNext === this._activeSpeakerId) return;
    this._activeSpeakerId = selfNext;
    this.emit('activeSpeakerChanged', {
      participant: rawId ? this._resolveParticipant(rawId) : null,
      participantId: selfNext,
    });
  }

  /**
   * LVS timed metadata (IVS PutMetadata) for WebRTC viewers: `payload` is
   * the raw string the broadcaster sent (HLS viewers get it percent-encoded
   * in an EXT-X-DATERANGE); `startDate` is when it applies, possibly a little
   * ahead of now.
   */
  _handleTimedMetadata(msg) {
    if (!msg || typeof msg.id !== 'string' || typeof msg.payload !== 'string') return;
    this.emit('timedMetadata', {
      id: msg.id,
      payload: msg.payload,
      startDate: typeof msg.startDate === 'string' ? msg.startDate : null,
      channelArn: typeof msg.channelArn === 'string' ? msg.channelArn : null,
    });
  }

  _handleAudioLevel(msg) {
    if (msg && Array.isArray(msg.levels)) {
      this._handleServerAudioLevels(msg);
      return;
    }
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
    if (entry.whep) this._recoveringLegs.delete(entry.whep);
    if (entry.audioLevelTimer) {
      clearInterval(entry.audioLevelTimer);
      entry.audioLevelTimer = null;
    }
    if (entry.qualityMonitor) {
      entry.qualityMonitor.stop();
      entry.qualityMonitor = null;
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

  /**
   * Fold one WHEP leg's recovery state into the client's connectionState.
   *
   * A leg whose recovery ended because LVS refused the participant token
   * (the re-POST answered 401/403) cannot come back on its own: the client
   * goes 'failed' and emits an error carrying the status, so the app can
   * offer Rejoin. Before this the failed leg was simply dropped from the
   * recovering set and the aggregate returned to 'connected' — a dark tile
   * with nothing on screen saying why.
   */
  _onLegState(subscriber, legState) {
    if (legState === 'recovering') {
      this._recoveringLegs.add(subscriber);
      if (this._connectionState === 'connected') {
        this._setConnectionState('reconnecting');
      }
      return;
    }
    this._recoveringLegs.delete(subscriber);
    const status = subscriber && subscriber.failureStatus;
    if (legState === 'failed' && (status === 401 || status === 403)) {
      if (this._connectionState === 'connected' || this._connectionState === 'reconnecting') {
        const err = new Error(`LVS rejected the participant token (${status}) while re-subscribing`);
        err.status = status;
        err.code = 'LVS_AUTH_REJECTED';
        this._emitError(err);
        this._setConnectionState('failed');
      }
      return;
    }
    this._maybeRecovered();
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

/** A frame's token attributes: a plain object of strings, else null. */
function tokenAttributes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

function extractParticipantId(msg) {
  if (!msg || typeof msg !== 'object') return null;
  return msg.participantId
    || (msg.participant && msg.participant.id)
    || msg.id
    || null;
}
