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

export interface LvsClientEvents {
  participantJoined: (e: LvsParticipantEvent) => void;
  participantLeft: (e: LvsParticipantEvent) => void;
  trackPublished: (e: LvsTrackEvent) => void;
  trackUnpublished: (e: LvsTrackEvent) => void;
  audioLevelChanged: (e: LvsAudioLevelEvent) => void;
  connectionQualityChanged: (e: LvsConnectionQualityEvent) => void;
  connectionStateChanged: (state: LvsConnectionState) => void;
  recordingStateChanged: (e: LvsRecordingStateEvent) => void;
  producerStateChanged: (e: LvsProducerStateChangedEvent) => void;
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
  /** Override the JWT-derived participant id. */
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
  participantId: string;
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
}

export class StageDiscovery {
  constructor(opts: StageDiscoveryOptions);
  start(): Promise<void>;
  stop(): void;
  on(event: string, handler: (...args: unknown[]) => void): this;
  off(event: string, handler: (...args: unknown[]) => void): this;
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
