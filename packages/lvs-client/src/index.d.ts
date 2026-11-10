/**
 * @connorhoehn/lvs-client — first-class LVS-native client SDK.
 *
 * Typed surface. All runtime exports below are JS; this file is the source
 * of truth for the TS types shipped with the package.
 */

// -----------------------------------------------------------------------------
// Track / participant types
// -----------------------------------------------------------------------------

export type LvsTrackKind = 'audio' | 'video' | 'screen';

/**
 * Connection-quality reading for one transport.
 *
 * The first four are quality TIERS, computed from rates (loss, jitter, rtt).
 * `stalled` is not a tier — it means media has stopped arriving/leaving
 * entirely, which no rate can express: when packets stop, the rates freeze
 * at their last healthy values rather than getting worse. It is decided by
 * whether the cumulative packet counters advance between polls.
 *
 * `lost` is legacy and is never emitted by the SDK; kept so existing
 * consumer switch statements still compile.
 */
export type LvsConnectionQuality =
  | 'excellent'
  | 'good'
  | 'fair'
  | 'poor'
  | 'stalled'
  | 'lost'
  | 'unknown';

export type LvsConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'recovering'
  /** A WHEP leg is running its ICE recovery ladder. */
  | 'reconnecting'
  /** LVS refused the participant token while a leg re-subscribed (401/403); rejoin to recover. */
  | 'failed'
  | 'disconnecting';

export type LvsSubscribeKinds = 'audio' | 'video' | 'audio-video';

/**
 * Events emitted by LvsTrack itself (v0.4.1+). All three are bridged
 * from the underlying W3C MediaStreamTrack:
 *   - 'mute'   — decoder starvation / producer paused; sets muted=true
 *   - 'unmute' — decoded frames resume flowing; sets muted=false
 *   - 'ended'  — underlying MediaStreamTrack ended (readyState=='ended')
 */
export interface LvsTrackEvents {
  mute: () => void;
  unmute: () => void;
  ended: () => void;
}

export class LvsTrack {
  readonly mediaStreamTrack: MediaStreamTrack;
  readonly kind: LvsTrackKind;
  readonly isLocal: boolean;
  readonly participantId: string;
  readonly sourceParticipantId: string | null;
  readonly id: string | null;
  readonly isScreenShare: boolean;
  readonly muted: boolean;
  /**
   * Server-declared mute only (producer-state envelope). Unlike `muted` it
   * ignores W3C decoder starvation, so camera-off UI should key on this.
   */
  readonly serverMuted: boolean;
  /** The receiver-grouped MediaStream the browser delivered with a remote track; null for local tracks. */
  readonly inboundStream: MediaStream | null;
  setMuted(muted: boolean): void;
  getStats(): Promise<RTCStatsReport>;
  stop(): void;

  // TypedEmitter surface (v0.4.1+). Inherited from `TypedEmitter` but
  // declared explicitly here so consumer TS doesn't need to chase the
  // class hierarchy.
  on<E extends keyof LvsTrackEvents>(event: E, handler: LvsTrackEvents[E]): this;
  off<E extends keyof LvsTrackEvents>(event: E, handler: LvsTrackEvents[E]): this;
  once<E extends keyof LvsTrackEvents>(event: E, handler: LvsTrackEvents[E]): this;
  removeAllListeners(event?: keyof LvsTrackEvents): this;
}

export class LvsParticipant {
  readonly id: string;
  readonly isLocal: boolean;
  readonly attributes: Record<string, unknown>;
  readonly channelArn: string | null;
  readonly tracks: ReadonlyArray<LvsTrack>;
  audioLevel: number;
  connectionQuality: LvsConnectionQuality;
  readonly hasScreenShare: boolean;
  getTrack(kind: LvsTrackKind): LvsTrack | null;
}

// -----------------------------------------------------------------------------
// Wave 6: SessionMember / SessionTrack — the canonical seat + track types
// (introduced 2026-06-02). Structurally an additive layer over
// LvsParticipant / LvsTrack, with the LVS-native identifier shape exposed.
//
// Identifier story:
//   - `memberId` is the deterministic per-(channelArn, userId) seat key.
//     Same across tabs of the same user; different per session.
//   - `userId` is the Cognito sub (or equivalent identity).
//   - `isSelf` is server-truth: true iff the JWT `sub` matches.
//   - `isOwner` is set when this tab won the cross-tab ownership race
//     server-side (Wave 5 — SETNX session:<sid>:owner:<memberId>). When
//     the server can't arbitrate (no sessionStore), every tab is owner.
//
// Wave 7 will delete the legacy `HangoutParticipant` shape in favor of
// SessionMember. Both ship side-by-side in v0.2.x.
// -----------------------------------------------------------------------------

export interface SessionTrack {
  /** Server-minted opaque id. Stable across reconnects of the same producer. */
  trackId: string;
  kind: LvsTrackKind;
  /** memberId of the owning member — duplicated here for ergonomic routing. */
  memberId: string | null;
  /** The underlying browser MediaStreamTrack. */
  mediaStreamTrack: MediaStreamTrack;
  muted: boolean;
}

export interface SessionMember {
  /** Deterministic per-(session, user) seat key (uuidv5(arn#userId)). */
  memberId: string | null;
  /** Cognito sub or equivalent. Null on legacy tokens. */
  userId: string | null;
  /** Channel ARN. Always present. */
  sessionId: string;
  /** True iff this member is the local participant. */
  isSelf: boolean;
  /** True iff this tab claimed the server-side cross-tab owner lock. */
  isOwner: boolean;
  /** Display name from JWT or fallback to participantId. */
  displayName: string;
  /** Per-track records. Replaces the `${pid}:screen` suffix convention. */
  tracks: SessionTrack[];
  /** Aggregate connection health rollup across this member's transports. */
  connectionQuality: LvsConnectionQuality;
  /** Wall-clock first-seen for ghost-producer policy (Wave 1 carry-over). */
  firstSeenAt?: number;
  /** Legacy participantId alias — same as memberId when mid is present,
   *  else the wire-level transport id. Deletion gated on Wave 7. */
  participantId: string;
}

// -----------------------------------------------------------------------------
// Event payloads
// -----------------------------------------------------------------------------

export interface LvsParticipantEvent {
  participant: LvsParticipant;
}

export interface LvsTrackEvent {
  participant: LvsParticipant;
  track: LvsTrack;
}

export interface LvsAudioLevelEvent {
  participant: LvsParticipant;
  audioLevel: number;
}

/**
 * The server's dominant speaker changed (LVS `active-speaker.changed`).
 * `participantId` is the base id (the local participant's id when it is
 * us); null when nobody is dominant. `participant` is null when the id is
 * not (yet) in this client's roster.
 */
export interface LvsActiveSpeakerEvent {
  participant: LvsParticipant | null;
  participantId: string | null;
}

/**
 * One server-side level report (LVS `audio.level`): every participant
 * above the server's threshold, loudest first. Anyone absent is silent; an
 * empty array means nobody is speaking.
 */
export interface LvsAudioLevelsEvent {
  levels: Array<{
    participant: LvsParticipant;
    /** Linear amplitude 0..1, the scale of RTCInboundRtpStreamStats.audioLevel. */
    audioLevel: number;
    /** Averaged dBov (-127..0), or null when the frame carried none. */
    volume: number | null;
  }>;
}

/**
 * Timed metadata from the broadcaster (LVS `timed.metadata`, AWS IVS
 * PutMetadata). `payload` is the raw string, not percent-encoded (HLS
 * viewers receive the same entry percent-encoded in an EXT-X-DATERANGE with
 * the same `id`). `startDate` is the ISO-8601 time it applies to; it can be
 * a little ahead of now.
 */
export interface LvsTimedMetadataEvent {
  id: string;
  payload: string;
  startDate: string | null;
  channelArn: string | null;
}

export interface LvsConnectionQualityStats {
  /** Fraction of packets lost (0–1). */
  packetLossRate: number;
  /** Jitter in milliseconds. */
  jitter: number;
  /** Round-trip time in milliseconds. */
  rtt: number;
  /**
   * Cumulative packet counter for the leg. Named for the inbound case for
   * back-compat; on an outbound leg it carries `packetsSent`. Only its
   * MOVEMENT between polls is meaningful — that is what separates `stalled`
   * from a healthy tier.
   */
  packetsReceived?: number;
  /** Cumulative byte counter; `bytesSent` on an outbound leg. */
  bytesReceived?: number;
  /** Which half of the PC this reading came from. */
  direction?: 'inbound' | 'outbound';
}

export interface LvsConnectionQualityEvent {
  /**
   * The transport's owner. `participant.isLocal === true` means this is the
   * OUTBOUND leg — your own upload — which is the reading a broadcaster
   * needs; a false value is one remote's inbound leg.
   */
  participant: LvsParticipant;
  connectionQuality: LvsConnectionQuality;
  /**
   * Raw stats snapshot used to compute the tier. Null when the monitor is
   * torn down (unpublish), which resets the reading to 'unknown'.
   */
  stats: LvsConnectionQualityStats | null;
}

export interface LvsRecordingStateEvent {
  state: 'starting' | 'recording' | 'stopping' | 'stopped' | 'failed' | string;
  recordingId?: string;
  channelArn?: string;
  [extra: string]: unknown;
}

/**
 * Producer-state envelope. Extensible — known v1 field is `muted`; future
 * fields (handRaised, spotlight, qualityHint, etc.) ride the same wire
 * shape and the same PATCH endpoint without an SDK bump.
 */
export interface LvsProducerState {
  muted?: boolean;
  [extra: string]: unknown;
}

export interface LvsProducerStateChangedEvent {
  producerId: string;
  participantId: string;
  kind: 'audio' | 'video' | 'screen' | null;
  state: LvsProducerState;
}

/**
 * The pod serving this session is draining (LVS `server.going-away`).
 * The client moves its stage socket to another pod by itself after
 * `reconnectInMs` (the server's `retryAfterMs` plus jitter) — no
 * `'reconnecting'` state and no `error`. Publish/subscribe transports on
 * the draining pod end when it finishes draining; apps that want to move
 * media early can leave() and rejoin on this event.
 */
export interface LvsServerGoingAwayEvent {
  /** Server-supplied reason, e.g. `'draining'`; `'unknown'` when absent. */
  reason: string;
  /** False only when the server said not to reconnect; the client then does not move. */
  reconnect: boolean;
  /** The server's hint, or null when the frame carried none. */
  retryAfterMs: number | null;
  /** When the client will re-open the stage socket (ms from now); null when `reconnect` is false. */
  reconnectInMs: number | null;
}

export interface LvsClientEvents {
  participantJoined: (e: LvsParticipantEvent) => void;
  participantLeft: (e: LvsParticipantEvent) => void;
  /** A remote participant's attributes changed (displayName / userId arrived later), or its screen share ended. */
  participantUpdated: (e: LvsParticipantEvent) => void;
  trackPublished: (e: LvsTrackEvent) => void;
  trackUnpublished: (e: LvsTrackEvent) => void;
  /**
   * A participant's `audioLevel` changed. From LVS's server-side levels when
   * the server sends them (then 0 for anyone not speaking), otherwise from
   * sampling each subscription's getStats() at `audioLevelHz`.
   */
  audioLevelChanged: (e: LvsAudioLevelEvent) => void;
  /** Server-side level report, ~2 per second while anyone speaks. */
  audioLevels: (e: LvsAudioLevelsEvent) => void;
  /** The server's dominant speaker changed (the local participant included). */
  activeSpeakerChanged: (e: LvsActiveSpeakerEvent) => void;
  /** Timed metadata the broadcaster sent (LVS `timed.metadata`). */
  timedMetadata: (e: LvsTimedMetadataEvent) => void;
  connectionQualityChanged: (e: LvsConnectionQualityEvent) => void;
  connectionStateChanged: (state: LvsConnectionState) => void;
  recordingStateChanged: (e: LvsRecordingStateEvent) => void;
  producerStateChanged: (e: LvsProducerStateChangedEvent) => void;
  serverGoingAway: (e: LvsServerGoingAwayEvent) => void;
  /** Any stage-WS frame the SDK has no named event for (forward-compat path). */
  message: (msg: { type: string; [key: string]: unknown }) => void;
  error: (err: unknown) => void;
}

// -----------------------------------------------------------------------------
// LvsClient
// -----------------------------------------------------------------------------

export interface LvsClientOptions {
  /** Cluster origin, e.g. `https://my-cluster.example`. */
  endpoint: string;
  /** Participant JWT minted by the cluster's `participant-tokens` endpoint. */
  token: string;
  /**
   * Optional async refresh hook. When provided, the SDK calls it immediately
   * before each WHIP/WHEP request and each StageDiscovery WS (re)connect, so
   * a long-lived session survives the 1-hour stage-token expiry. `token` is
   * still required (the SDK reads it once to decode JWT claims). When
   * omitted, all transports reuse `token`.
   */
  getAuthToken?: () => string | Promise<string>;
  /**
   * Override the JWT-derived local participant id. Publishing still uses
   * the token's own identity (`mid`, else `participantId` claim): LVS
   * refuses a WHIP under any other id for a participant token.
   */
  participantId?: string;
  /** Override the JWT-derived channel ARN. */
  channelArn?: string;
  /** RTCConfiguration applied to publisher + subscriber PCs. */
  rtcConfig?: RTCConfiguration;
  /** Auto-subscribe to producers reported via channel WS (default true). */
  autoSubscribe?: boolean;
  /** Kinds to subscribe to per remote producer (default 'audio-video'). */
  subscribeKinds?: LvsSubscribeKinds;
  /** Audio-level poll rate Hz; 0 disables (default 1). */
  audioLevelHz?: number;
  /**
   * Connection-quality poll rate Hz; 0 disables (default 0.5 = 2 s interval).
   * The SDK polls RTCPeerConnection.getStats() at this rate and emits
   * `connectionQualityChanged` only when the computed tier changes.
   */
  qualityHz?: number;
  /**
   * How long a mid-call outage may last before the session counts as lost
   * (default 10000 ms). An outage is the stage socket dropping after the
   * first `subscribed`, or the camera publisher's transport going
   * `disconnected`/`failed`: the client reads `'reconnecting'` meanwhile,
   * then `'failed'` with an `error` whose `code` is `'LVS_UNREACHABLE'` —
   * rejoinable, not fatal (a restarted SFU has forgotten the session).
   */
  outageGraceMs?: number;
  /**
   * Camera simulcast (default `true` → DEFAULT_SIMULCAST_ENCODINGS: ¼, ½ and
   * full resolution, lowest first). `false` publishes one encoding; an array
   * gives the encodings (each with a `rid`). Screen shares are never
   * simulcast.
   */
  simulcast?: boolean | RTCRtpEncodingParameters[];
  /** Initial layer preference for remote camera video (see setPreferredVideoLayers). */
  preferredVideoLayers?: LvsVideoLayers | null;
  /** Test injection: alternate RTCPeerConnection. */
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
  /** Test injection: alternate WebSocket. */
  WebSocketImpl?: typeof WebSocket;
  /** Test injection: alternate fetch. */
  fetchImpl?: typeof fetch;
}

export interface PublishCameraOptions {
  audio?: MediaStreamTrack;
  video?: MediaStreamTrack;
}

export interface PublishScreenShareOptions {
  video: MediaStreamTrack;
  audio?: MediaStreamTrack;
}

export class LvsClient {
  constructor(opts: LvsClientOptions);

  readonly participantId: string;
  readonly channelArn: string;
  readonly connectionState: LvsConnectionState;
  readonly localParticipant: LvsParticipant;
  /**
   * The participant LVS last named dominant speaker (possibly the local
   * participant), or null — also null while that id is not in the roster.
   */
  readonly activeSpeaker: LvsParticipant | null;
  /** Base participant id of LVS's dominant speaker, or null. */
  readonly activeSpeakerId: string | null;
  /**
   * Wave 6 (Track B of the lvs-react migration): deterministic
   * per-(channelArn, userId) seat key from the JWT `mid` claim. Same
   * across tabs of the same user, different per session. Null on
   * legacy tokens that don't carry a `mid` claim.
   */
  readonly memberId: string | null;
  /**
   * Wave 6: userId (Cognito sub) from the JWT `sub` claim. Null on
   * legacy tokens.
   */
  readonly userId: string | null;

  participants(): LvsParticipant[];

  connect(): Promise<void>;
  publishCamera(opts: PublishCameraOptions): Promise<LvsTrack[]>;
  publishScreenShare(opts: PublishScreenShareOptions): Promise<LvsTrack[]>;
  /**
   * The simulcast layer remote camera video arrives in: `{ spatialLayer: 0 }`
   * for small tiles, `null` for the highest. Applies to every live camera
   * subscription (no re-subscribe) and to later ones; never to screen
   * shares. Resolves to how many subscriptions LVS applied it to.
   */
  setPreferredVideoLayers(layers: LvsVideoLayers | null): Promise<number>;
  unpublishCamera(): Promise<void>;
  unpublishScreenShare(): Promise<void>;
  /**
   * Resolves once every camera publish / unpublish issued so far has
   * settled (never rejects). Await before acting on the current camera
   * publisher (replaceCameraTrack, a re-enable right after join).
   */
  whenCameraIdle(): Promise<void>;
  leave(): Promise<void>;
  destroy(): void;

  /**
   * Evict a remote participant NOW, addressed by APPLICATION user id
   * (`dev-carol`) — the value the SFU stamps from the participant token's
   * `sub` claim onto every `producer.added`, exposed as
   * `participant.attributes.userId`.
   *
   * Exists because the SFU cannot tell "left" from "silent" until ICE
   * consent expires (tens of seconds), while an application's own
   * signaling usually knows within milliseconds. Remote participants
   * only; idempotent; a rejoining peer is rebuilt from their next
   * `producer.added`.
   *
   * @returns the memberIds actually evicted (empty when nothing matched)
   */
  evictParticipantByUserId(userId: string): string[];

  /**
   * Producer-state primitive (extensible). PATCH the state envelope of a
   * specific producer. Owner-authz on the server: the caller's JWT must
   * own the producer (mid match), or be an admin token. Resolves to the
   * server's full state envelope. Emits `producerStateChanged` to all
   * other clients via stage-WS.
   */
  setProducerState(
    producerId: string,
    patch: LvsProducerState,
  ): Promise<{ producerId: string; participantId: string; kind: string | null; state: LvsProducerState; changed: boolean }>;

  /**
   * Mute / unmute one of this tab's local producer tracks by kind. Flips
   * the local `MediaStreamTrack.enabled` for instant UI feedback and
   * PATCHes the server so other clients re-render. Idempotent.
   */
  setLocalTrackMuted(
    kind: 'audio' | 'video' | 'screen',
    muted: boolean,
  ): Promise<{ producerId: string | null; queued?: boolean } | { producerId: string; state: LvsProducerState; changed: boolean }>;

  /**
   * Swap the live MediaStreamTrack of a camera/mic kind without a full
   * WHIP renegotiation. Returns true when both a camera publisher and a
   * local track of that kind existed; false when the caller should fall
   * back to a full re-publish. By default releases the prior
   * MediaStreamTrack so the camera/mic is returned to the OS; pass
   * `stopPrevious: false` when the previous track must stay live (media
   * effects swapping canvas ↔ raw on one sender).
   */
  replaceCameraTrack(
    kind: 'audio' | 'video',
    nextTrack: MediaStreamTrack,
    opts?: { stopPrevious?: boolean },
  ): boolean;

  on<E extends keyof LvsClientEvents>(event: E, handler: LvsClientEvents[E]): this;
  off<E extends keyof LvsClientEvents>(event: E, handler: LvsClientEvents[E]): this;
  once<E extends keyof LvsClientEvents>(event: E, handler: LvsClientEvents[E]): this;
  removeAllListeners(event?: keyof LvsClientEvents): this;
  listenerCount(event: keyof LvsClientEvents): number;
}

// -----------------------------------------------------------------------------
// Lower-level building blocks (for embedders)
// -----------------------------------------------------------------------------

export interface LvsVideoLayers {
  spatialLayer?: number;
  temporalLayer?: number;
}

/** The camera's default simulcast ladder (rids q / h / f, lowest first). */
export const DEFAULT_SIMULCAST_ENCODINGS: readonly RTCRtpEncodingParameters[];
/** The top layers of `ladder` a width×height capture carries (3 ≥ 960×540, 2 ≥ 480×270, else null → one encoding). */
export function simulcastEncodingsFor(width: number, height: number, ladder?: readonly RTCRtpEncodingParameters[]): RTCRtpEncodingParameters[] | null;

export interface WhipPublisherOptions {
  httpOrigin: string;
  channelArn: string;
  token: string;
  /** Async refresh hook invoked before each POST / DELETE. */
  getAuthToken?: () => string | Promise<string>;
  /** Wire identity (may carry the `:screen` suffix). Must match the participant token's `mid`/`participantId`. */
  participantId: string;
  /** JWT `mid` claim; sent as `?memberId=`, which LVS prefers over `participantId`. */
  memberId?: string | null;
  tracks: Iterable<MediaStreamTrack>;
  /** Send the video track as simulcast layers (`true` → the default ladder). */
  simulcast?: boolean | RTCRtpEncodingParameters[];
  rtcConfig?: RTCConfiguration;
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
  fetchImpl?: typeof fetch;
}

export class WhipPublisher {
  constructor(opts: WhipPublisherOptions);
  readonly pc: RTCPeerConnection | null;
  readonly resourceUrl: string | null;
  readonly state: 'idle' | 'connecting' | 'open' | 'closed' | 'failed';
  start(): Promise<RTCPeerConnection>;
  replaceTrack(kind: 'audio' | 'video', nextTrack: MediaStreamTrack | null): boolean;
  stop(): Promise<void>;
}

export interface WhepSubscriberOptions {
  httpOrigin: string;
  channelArn: string;
  token: string;
  /** Async refresh hook invoked before each POST / DELETE. */
  getAuthToken?: () => string | Promise<string>;
  targetParticipantId: string;
  excludeParticipantId?: string;
  kinds?: LvsSubscribeKinds;
  /** Simulcast layer to start on (sent as `Prefer-Layer`); omit for the highest. */
  preferLayer?: LvsVideoLayers | null;
  rtcConfig?: RTCConfiguration;
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
  fetchImpl?: typeof fetch;
}

export class WhepSubscriber {
  constructor(opts: WhepSubscriberOptions);
  readonly pc: RTCPeerConnection | null;
  readonly resourceUrl: string | null;
  /**
   * 'idle'       — not yet started.
   * 'connecting' — WHEP POST in flight.
   * 'open'       — session live.
   * 'recovering' — ICE failure detected; PATCH or re-POST in progress.
   * 'closed'     — stop() called.
   * 'failed'     — unrecoverable.
   */
  state: 'idle' | 'connecting' | 'open' | 'recovering' | 'closed' | 'failed';
  /** HTTP status of the re-POST that ended recovery in 'failed' (401/403 → token refused), else null. */
  readonly failureStatus?: number | null;
  /** Register the remote-track handler; events that fired before registration are flushed to it. */
  onTrack(handler: (ev: RTCTrackEvent) => void): void;
  /** Change the simulcast layer this live subscription receives (LVS `POST <resource>/layers`). */
  setPreferredLayers(layers: LvsVideoLayers | null): Promise<boolean>;
  start(): Promise<RTCPeerConnection>;
  stop(): Promise<void>;
  /**
   * Register a handler invoked when the effective connection state changes
   * due to ICE events: 'recovering' | 'open' | 'failed'.
   * @param handler
   */
  onConnectionStateChange(handler: (state: 'recovering' | 'open' | 'failed') => void): void;
  /**
   * Execute the ICE recovery ladder immediately:
   *   1. PATCH the WHEP resource URL with an ICE-restart SDP fragment.
   *   2. On failure / timeout → DELETE + re-POST.
   * Exposed for direct invocation in tests or custom recovery flows.
   */
  recover(): Promise<void>;
}

export interface StageDiscoveryOptions {
  httpOrigin: string;
  channelArn: string;
  token: string;
  /** Async refresh hook invoked before each subscribe-channel handshake. */
  getAuthToken?: () => string | Promise<string>;
  participantId: string;
  WebSocketImpl?: typeof WebSocket;
  reconnectMs?: number;
  /** Jitter source for the going-away move (default Math.random). */
  random?: () => number;
}

/**
 * Events: `producer.added`, `producer.removed`, `participant.left`,
 * `producer.state-changed`, `recording.state.changed`, `audio.level`,
 * `subscribed`, `message` (any other frame), `transport` (`'down' | 'up'`),
 * `going-away` (LvsServerGoingAwayEvent), `error`.
 */
export class StageDiscovery {
  constructor(opts: StageDiscoveryOptions);
  start(): Promise<void>;
  stop(): void;
  on(event: string, handler: (...args: unknown[]) => void): this;
  off(event: string, handler: (...args: unknown[]) => void): this;
}

/**
 * Delay before moving off a draining pod: `retryAfterMs` (default 1000,
 * capped at 30000) plus up to half of it again — at least 250 ms — of jitter.
 */
export function goingAwayDelayMs(retryAfterMs: unknown, random?: () => number): number;

// -----------------------------------------------------------------------------
// Connection quality
// -----------------------------------------------------------------------------

/** A quality tier as computed by the monitor (`unknown`/`lost` are never produced here). */
export type LvsQualityTier = 'excellent' | 'good' | 'fair' | 'poor' | 'stalled';

/**
 * Tier from rates: excellent < 1% loss, < 30 ms jitter, < 150 ms rtt;
 * good < 3% / 60 / 300; fair < 8% / 100 / 500; else poor. Never `stalled`
 * — that comes from counters not advancing, which only the monitor sees.
 */
export function computeQualityTier(stats: { packetLossRate: number; jitter: number; rtt: number }): 'excellent' | 'good' | 'fair' | 'poor';

/**
 * Reduce an RTCStatsReport to the quality inputs for one leg: inbound-rtp
 * (video preferred) when present, else outbound-rtp with the receiver's
 * remote-inbound-rtp report. Null when the report has neither.
 */
export function extractQualityStats(statsReport: RTCStatsReport | null | undefined): LvsConnectionQualityStats | null;

export interface ConnectionQualityMonitorOptions {
  pc: RTCPeerConnection;
  /** Called only when the tier changes. `stats` is the reading that produced it. */
  onChange: (quality: LvsQualityTier, stats: LvsConnectionQualityStats) => void;
  /** Poll interval (default 2000 ms). */
  intervalMs?: number;
}

/** Polls `pc.getStats()` and reports tier transitions, including `stalled`. */
export class ConnectionQualityMonitor {
  constructor(opts: ConnectionQualityMonitorOptions);
  /** Idempotent. */
  start(): void;
  /** Safe before start() and after a previous stop(). */
  stop(): void;
  /** The last computed tier, or null before the first poll. */
  readonly currentTier: LvsQualityTier | null;
}

// -----------------------------------------------------------------------------
// Small utilities
// -----------------------------------------------------------------------------

export class TypedEmitter {
  on(event: string, handler: (...args: unknown[]) => void): this;
  off(event: string, handler: (...args: unknown[]) => void): this;
  once(event: string, handler: (...args: unknown[]) => void): this;
  removeAllListeners(event?: string): this;
  listenerCount(event: string): number;
  emit(event: string, ...args: unknown[]): boolean;
}

export function normalizeParticipantId(rawId: string): string;
export function isScreenSuffix(rawId: string): boolean;
export function decodeJwtClaims(token: string): Record<string, unknown> | null;
export function normalizeHttpOrigin(endpoint: string): string;
export function httpToWs(httpOrigin: string): string;
export function resolveResourceUrl(location: string | null, base: string): string | null;
export function waitForIceGather(pc: RTCPeerConnection, timeoutMs?: number): Promise<void>;

export const VERSION: string;
