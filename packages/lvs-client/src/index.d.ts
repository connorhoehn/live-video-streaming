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
  /**
   * The participant token's `attributes` (CreateParticipantToken): for the
   * local participant from the JWT, for a remote from its `producer.added`
   * frames and the `subscribed` snapshot. A remote's map also carries the
   * server-stamped `displayName` / `userId` once known.
   */
  readonly attributes: Record<string, unknown>;
  /** LVS revoked this participant's publishing and has not granted it back. */
  readonly publishRevoked: boolean;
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
 * The channel's cluster-wide viewer count changed (LVS stage frame
 * `viewer-count.changed`, chat EVENT `viewer-count:changed`). Sent at most
 * about once per two seconds per channel, only on change, and once on
 * connect when the server knows the count. `approximate` is true when the
 * server rounded it (large audiences) or it includes an HLS estimate.
 */
export interface LvsViewerCountEvent {
  viewerCount: number;
  approximate: boolean;
  channelArn: string | null;
  /** Server time of the update (ISO-8601), or null when the frame carried none. */
  occurredAt: string | null;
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

/**
 * LVS ended the stage socket for good; the client does not reconnect.
 * `kicked` (close 4410: the participant was kicked while connected),
 * `forbidden` (4403: token for another channel, or a kicked participant
 * subscribing again), `unauthorized` (4401 after the one retry with a token
 * from `getAuthToken`, or with no `getAuthToken`). Once connected, an
 * `error` follows with `code` `'LVS_KICKED'` / `'LVS_STAGE_FORBIDDEN'` /
 * `'LVS_AUTH_REJECTED'` (and `closeCode`, `status`, `outcome`), then
 * connectionState `'failed'`. During connect() the rejected connect()
 * carries that error instead.
 */
export interface LvsStageClosedEvent {
  outcome: 'kicked' | 'forbidden' | 'unauthorized';
  code: 4401 | 4403 | 4410;
  reason: string;
}

/** Close codes of the stage socket (src/ws/stageWsServer.js). */
export const STAGE_CLOSE_CODES: Readonly<{
  GOING_AWAY: 1001;
  UNAUTHORIZED: 4401;
  FORBIDDEN: 4403;
  KICKED: 4410;
}>;

/**
 * Publishing was revoked or granted (LVS stage frames
 * `participant.publish-revoked` / `participant.publish-granted`, from
 * `POST /:arn/participants/:participantId/revoke-publish | grant-publish`).
 *
 * `isLocal: true` is about this client's participant (matched on any of its
 * token identities, its user id included). On a local revoke the client has
 * already released its camera and screen publishers when this fires; it
 * keeps viewing and does not republish. `source: 'whip'` is a local
 * revocation learnt from a WHIP refused with `publish_revoked` rather than
 * from the stage frame.
 */
export interface LvsPublishControlEvent {
  /** The participant resource's id (the token's participantId claim). */
  participantId: string;
  userId: string | null;
  /** The moderator's reason, or null. */
  reason: string | null;
  /** The roster entry (the local participant when `isLocal`), or null when not in the roster. */
  participant: LvsParticipant | null;
  isLocal: boolean;
  source: 'stage' | 'whip';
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
  /** The channel's viewer count changed (see LvsViewerCountEvent). */
  viewerCountChanged: (e: LvsViewerCountEvent) => void;
  /** Timed metadata the broadcaster sent (LVS `timed.metadata`). */
  timedMetadata: (e: LvsTimedMetadataEvent) => void;
  connectionQualityChanged: (e: LvsConnectionQualityEvent) => void;
  connectionStateChanged: (state: LvsConnectionState) => void;
  recordingStateChanged: (e: LvsRecordingStateEvent) => void;
  producerStateChanged: (e: LvsProducerStateChangedEvent) => void;
  serverGoingAway: (e: LvsServerGoingAwayEvent) => void;
  stageClosed: (e: LvsStageClosedEvent) => void;
  /** A participant's publishing was revoked (the local one included; see LvsPublishControlEvent). */
  publishRevoked: (e: LvsPublishControlEvent) => void;
  /** A participant's publishing was granted (back). */
  publishGranted: (e: LvsPublishControlEvent) => void;
  /** Any stage-WS frame the SDK has no named event for (forward-compat path). */
  message: (msg: { type: string; [key: string]: unknown }) => void;
  error: (err: unknown) => void;
}

// -----------------------------------------------------------------------------
// LvsClient
// -----------------------------------------------------------------------------

/**
 * The argument `getAuthToken` receives. Absent on ordinary calls; on the
 * first WHIP after the local participant was granted publishing it is
 * `{ forceRefresh: true, reason: 'publish-granted' }` — return a token
 * minted after the grant (for a /api/sessions participant, one from
 * `POST /api/sessions/:id/refresh-token`, which now carries the publisher
 * role), not a cached one.
 */
export interface LvsAuthTokenContext {
  forceRefresh: true;
  reason: 'publish-granted';
}

/**
 * `code` values of the Errors LvsClient rejects with or emits as `error`.
 *   LVS_KICKED / LVS_STAGE_FORBIDDEN / LVS_AUTH_REJECTED — final stage socket closes
 *   LVS_UNREACHABLE — an outage longer than `outageGraceMs` (rejoinable)
 *   LVS_PUBLISH_REVOKED — a WHIP refused with 403 `publish_revoked`: final
 *     until a grant, never retried, and not emitted as `error` (the publish
 *     call rejects with it and `publishRevoked` fires)
 */
export type LvsClientErrorCode =
  | 'LVS_KICKED'
  | 'LVS_STAGE_FORBIDDEN'
  | 'LVS_AUTH_REJECTED'
  | 'LVS_UNREACHABLE'
  | 'LVS_PUBLISH_REVOKED';

/** The rejection of a WHIP that LVS refused. */
export interface LvsWhipError extends Error {
  /** `'LVS_PUBLISH_REVOKED'` for a 403 with reason `publish_revoked`; otherwise absent. */
  code?: 'LVS_PUBLISH_REVOKED';
  status: number;
  /** The server's `reason` (`'publish_revoked'`, `'denylist'`, …) when the body carried one. */
  reason: string | null;
  serverError: string | null;
  /** True for LVS_PUBLISH_REVOKED: retrying cannot succeed until a grant. */
  final?: true;
}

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
   * omitted, all transports reuse `token`. Receives LvsAuthTokenContext on
   * the first WHIP after a local publish grant.
   */
  getAuthToken?: (context?: LvsAuthTokenContext) => string | Promise<string>;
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
  /** The channel's last announced viewer count, or null before the first one. */
  readonly viewerCount: number | null;
  /** True when the last announced viewer count was rounded or estimated. */
  readonly viewerCountApproximate: boolean;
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
  /**
   * Whether the local participant may publish: false for a subscriber token
   * until a grant, and while publishing is revoked.
   */
  readonly canPublish: boolean;
  /** True while LVS has revoked the local participant's publishing. */
  readonly publishRevoked: boolean;

  participants(): LvsParticipant[];

  /** ListParticipants with this client's credential (a participant token reads the reduced view). */
  listParticipants(opts?: LvsListParticipantsOptions): Promise<LvsListParticipantsResult>;
  /** GetParticipant with this client's credential; rejects with LVS_NOT_FOUND when unknown. */
  getParticipant(participantId: string): Promise<LvsParticipantRecord>;
  /**
   * Revoke a participant's publishing (no kick). Needs an owner-level
   * credential (stream key, admin or service token) as this client's token;
   * a participant token is refused with LvsRequestError LVS_FORBIDDEN.
   */
  revokePublish(participantId: string, opts?: { reason?: string }): Promise<LvsPublishControlResult>;
  /** Grant publishing back (owner-level credential, as revokePublish). */
  grantPublish(participantId: string, opts?: { reason?: string }): Promise<LvsPublishControlResult>;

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
  /** Sent as `X-LVS-SDK-Version` on the POST (default SDK_VERSION). */
  sdkVersion?: string;
}

export class WhipPublisher {
  constructor(opts: WhipPublisherOptions);
  readonly pc: RTCPeerConnection | null;
  readonly resourceUrl: string | null;
  readonly state: 'idle' | 'connecting' | 'open' | 'closed' | 'failed';
  /** Rejects with LvsWhipError when LVS refuses the POST. */
  start(): Promise<RTCPeerConnection>;
  replaceTrack(kind: 'audio' | 'video', nextTrack: MediaStreamTrack | null): boolean;
  /** `notifyServer: false` skips the DELETE (a session LVS already closed). */
  stop(opts?: { notifyServer?: boolean }): Promise<void>;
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
  /** Sent as the socket URL's `?sdkVersion=` (default SDK_VERSION). */
  sdkVersion?: string;
}

/**
 * Events: `producer.added`, `producer.removed`, `participant.left`,
 * `producer.state-changed`, `recording.state.changed`, `audio.level`,
 * `active-speaker.changed`, `viewer-count.changed`, `participant.publish-revoked`,
 * `participant.publish-granted`, `subscribed`, `message` (any other frame), `transport` (`'down' | 'up'`),
 * `going-away` (LvsServerGoingAwayEvent), `terminated` (LvsStageClosedEvent:
 * a final 4401 / 4403 / 4410 close, after which it never reconnects), `error`.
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
// Chat (LVS chat socket, IVS Chat wire format)
// -----------------------------------------------------------------------------

/** The server's chat limits (src/chat/chatLimits.js). `Infinity` = no limit. */
export interface LvsChatLimits {
  /** CHAT_MAX_PAYLOAD_BYTES (8192): a larger frame closes the socket with 1009. */
  maxPayloadBytes: number;
  /** CHAT_MAX_MESSAGE_LENGTH (500), in Unicode code points. */
  maxMessageLength: number;
  /** CHAT_MAX_ATTRIBUTES (10). */
  maxAttributes: number;
  /** CHAT_MAX_ATTRIBUTES_BYTES (1024): UTF-8 bytes of keys plus values (non-strings as JSON). */
  maxAttributesBytes: number;
  /** CHAT_MAX_REASON_LENGTH (256), in code points. */
  maxReasonLength: number;
  /** RequestId, message Id and UserId (128, fixed on the server). */
  maxIdentifierLength: number;
}

export const CHAT_LIMIT_DEFAULTS: Readonly<LvsChatLimits>;

/** The subprotocol the chat server selects (`lvs.chat.v1`). */
export const CHAT_SUBPROTOCOL: 'lvs.chat.v1';
/** Prefix of the subprotocol entry carrying the chat token (`lvs.bearer.<token>`). */
export const CHAT_TOKEN_SUBPROTOCOL_PREFIX: 'lvs.bearer.';
/** EventName of the server's drain notice. */
export const CHAT_EVENT_GOING_AWAY: 'server:going-away';
/** EventName of the channel's viewer-count update. */
export const CHAT_EVENT_VIEWER_COUNT: 'viewer-count:changed';

export const CHAT_CLOSE_CODES: Readonly<{
  GOING_AWAY: 1001;
  DISCONNECTED_BY_MODERATOR: 4001;
  BANNED: 4003;
  CONNECTION_REPLACED: 4029;
  MESSAGE_TOO_BIG: 1009;
  SERVER_ERROR: 1011;
}>;

export type LvsChatCapability = 'SEND_MESSAGE' | 'DELETE_MESSAGE' | 'DISCONNECT_USER' | 'VIEW_MESSAGES';

export type LvsChatConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

/**
 * How a chat socket ended.
 *
 * Never retried by the client: `client` (disconnect()), `kicked` (4001, a
 * moderator's DISCONNECT_USER), `banned` (4003), `replaced` (4029, a newer
 * socket of the same user), `rejected` (another 4xxx), `unauthorized` /
 * `forbidden` (the upgrade answered 401 / 403 — only visible where the
 * WebSocket implementation reports it, e.g. the `ws` package),
 * `token_type_mismatch` / `channel_mismatch` / `token_expired` (refused
 * locally before connecting), `unreachable` (retries exhausted).
 *
 * Retried after the server's going-away hint plus jitter (no backoff):
 * `going_away` (the pod is draining: the `server:going-away` notice, or a
 * 1001 close).
 *
 * Retried with backoff: `connection_lost` (1005 / 1006 / ...),
 * `server_error` (1011), `frame_too_large` (1009), `handshake_failed` (the
 * upgrade failed with an unknown status), `token_unavailable` (getAuthToken
 * threw).
 */
export type LvsChatCloseOutcome =
  | 'client'
  | 'kicked'
  | 'banned'
  | 'replaced'
  | 'rejected'
  | 'unauthorized'
  | 'forbidden'
  | 'token_type_mismatch'
  | 'channel_mismatch'
  | 'token_expired'
  | 'unreachable'
  | 'connection_lost'
  | 'going_away'
  | 'server_error'
  | 'frame_too_large'
  | 'handshake_failed'
  | 'token_unavailable';

export interface LvsChatCloseInfo {
  outcome: LvsChatCloseOutcome;
  /** WebSocket close code, or null when no socket was opened. */
  code: number | null;
  /** Close reason; for `kicked`, the moderator's reason when the USER_DISCONNECTED frame carried one. */
  reason: string;
  /** HTTP status of a refused upgrade, when known. */
  status?: number;
  /** For `unreachable`: the outcome of the last failed attempt. */
  lastOutcome?: LvsChatCloseOutcome;
  willReconnect: boolean;
}

export type LvsChatErrorCode =
  // Refused locally before sending
  | 'CONTENT_TOO_LONG'
  | 'TOO_MANY_ATTRIBUTES'
  | 'ATTRIBUTES_TOO_LARGE'
  | 'REASON_TOO_LONG'
  | 'IDENTIFIER_TOO_LONG'
  | 'FRAME_TOO_LARGE'
  | 'INVALID_ARGUMENT'
  | 'CAPABILITY_MISSING'
  | 'NOT_CONNECTED'
  // ERROR frames from the server (also RATE_LIMITED / SLOW_MODE locally while a server wait is running)
  | 'INVALID_REQUEST'
  | 'CAPABILITY_DENIED'
  | 'REVIEW_DENIED'
  | 'RATE_LIMITED'
  | 'SLOW_MODE'
  | 'TOO_MANY_PENDING'
  | 'CONNECTION_LIMIT'
  | 'BANNED'
  | 'SERVER_ERROR'
  // Request / connection lifecycle
  | 'TIMEOUT'
  | 'CONNECTION_CLOSED'
  | 'DISCONNECTED'
  | 'KICKED'
  | 'CONNECTION_REPLACED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'TOKEN_TYPE_MISMATCH'
  | 'CHANNEL_MISMATCH'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_UNAVAILABLE'
  | 'UNREACHABLE'
  // HTTP control-plane calls (pin, slow mode)
  | 'HTTP_ERROR';

export class LvsChatError extends Error {
  constructor(code: LvsChatErrorCode, message: string, fields?: { local?: boolean; errorCode?: number; retryAfterMs?: number; requestId?: string; status?: number; cause?: unknown });
  readonly code: LvsChatErrorCode;
  /** True when the client refused before anything reached the server. */
  readonly local: boolean;
  /** The server's numeric ErrorCode (400, 403, 406, 429, 500). */
  readonly errorCode?: number;
  /** Wait at least this long before sending again (rate limit, slow mode). */
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  /** HTTP status (refused upgrade, HTTP control-plane call). */
  readonly status?: number;
}

/** A frame or field over one of the server's limits. */
export class LvsChatLimitError extends LvsChatError {
  constructor(code: LvsChatErrorCode, message: string, fields?: { field?: string; limit?: number; actual?: number });
  readonly field?: string;
  readonly limit?: number;
  readonly actual?: number;
}

export interface LvsChatSender {
  userId: string;
  /** The `attributes` in the sender's chat token. */
  attributes: Record<string, unknown>;
}

export interface LvsChatMessage {
  id: string;
  /** The sender's RequestId, when it gave one. */
  requestId: string | null;
  content: string;
  attributes: Record<string, unknown>;
  /** ISO-8601. */
  sendTime: string | null;
  sender: LvsChatSender;
}

export interface LvsChatPinnedMessage {
  eventId: string | null;
  messageId: string;
  /** ISO-8601. */
  pinTime: string | null;
  /** The pinned message (requestId is not carried by the pin frame). */
  message: LvsChatMessage;
}

export interface LvsChatMessageDeletedEvent {
  id: string;
  /** `''` when the moderator gave none. */
  reason: string;
  deleteTime: string | null;
}

export interface LvsChatUserDisconnectedEvent {
  userId: string;
  reason: string;
  disconnectTime: string | null;
  /** True when it is this client's user; the socket is closed with 4001 next. */
  self: boolean;
}

export interface LvsChatUnpinnedEvent {
  messageId: string;
  /** `UNPINNED` (a moderator) or `MESSAGE_DELETED` (the pinned message was deleted). */
  reason: 'UNPINNED' | 'MESSAGE_DELETED' | string;
}

/** Any EVENT frame, including `chat:pinned` / `chat:unpinned`. */
export interface LvsChatEvent {
  id: string | null;
  eventName: string;
  attributes: Record<string, string>;
  sendTime: string | null;
}

/**
 * Slow mode as far as this client knows. The server does not announce
 * changes: `intervalSeconds` is known after refreshSlowMode() (null =
 * unknown); `cooldownUntil` (epoch ms) is set by a slow-mode refusal and
 * sends before it are refused locally with `SLOW_MODE`.
 */
export interface LvsChatSlowModeState {
  intervalSeconds: number | null;
  cooldownUntil: number | null;
  /** This token has DELETE_MESSAGE or DISCONNECT_USER, which the server exempts from slow mode. */
  exempt: boolean;
}

export interface LvsChatReconnectOptions {
  /** Default true. */
  enabled?: boolean;
  /** First delay, doubled per attempt (default 500). */
  baseDelayMs?: number;
  /** Delay cap (default 30000). */
  maxDelayMs?: number;
  /** Consecutive failed attempts before giving up with `unreachable` (default 12). */
  maxAttempts?: number;
  /** A socket open this long resets the attempt count (default 10000). */
  stableAfterMs?: number;
}

export interface LvsChatClientOptions {
  /** Cluster origin, http(s):// or ws(s)://. */
  endpoint: string;
  /** Chat token (POST /api/channels/:arn/chat-tokens). Required unless getAuthToken is given. */
  token?: string;
  /** Called before every connect and reconnect; return a fresh chat token. */
  getAuthToken?: () => string | Promise<string>;
  /** Defaults to the token's `arn` claim. */
  channelArn?: string;
  /**
   * How the token reaches the server. `subprotocol` (the default; `auto`
   * means the same) offers `lvs.chat.v1` and `lvs.bearer.<token>` as
   * WebSocket subprotocols, which every WebSocket can do, browsers
   * included. `header` (Authorization: Bearer) needs a WebSocket that takes
   * `{ headers }` (Node's global WebSocket, the `ws` package). `query`
   * (`?token=`) is accepted by the server only with
   * LVS_LEGACY_QUERY_TOKEN_ENABLED=true, and puts the token in URLs that
   * proxies log.
   */
  tokenTransport?: 'auto' | 'subprotocol' | 'header' | 'query';
  WebSocketImpl?: typeof WebSocket | (new (url: string, protocolsOrOpts?: unknown) => WebSocket);
  fetchImpl?: typeof fetch;
  /** Stage token, playback token or stream key for GET /chat/slow-mode (refreshSlowMode). */
  readToken?: string | (() => string | Promise<string>);
  /** Override when the server's CHAT_* env differs from the defaults. `Infinity` / null = no limit. */
  limits?: Partial<{ [K in keyof LvsChatLimits]: number | null }>;
  /** `false` disables reconnecting. */
  reconnect?: LvsChatReconnectOptions | false;
  /** How long a send / delete / disconnect waits for the server (default 15000). */
  requestTimeoutMs?: number;
  /** How many message Ids are remembered for de-duplication (default 1000). */
  dedupeWindow?: number;
  /** Jitter source (default Math.random). */
  random?: () => number;
  /** Clock (default Date.now). */
  now?: () => number;
}

export interface LvsChatClientEvents {
  stateChanged: (state: LvsChatConnectionState) => void;
  connected: (ev: { reconnected: boolean }) => void;
  /** New messages only: history replays are de-duplicated on `id`. */
  message: (message: LvsChatMessage) => void;
  messageDeleted: (ev: LvsChatMessageDeletedEvent) => void;
  userDisconnected: (ev: LvsChatUserDisconnectedEvent) => void;
  pinned: (pin: LvsChatPinnedMessage) => void;
  unpinned: (ev: LvsChatUnpinnedEvent) => void;
  /** The channel's viewer count changed (`viewer-count:changed`). */
  viewerCountChanged: (ev: LvsViewerCountEvent) => void;
  event: (ev: LvsChatEvent) => void;
  slowModeChanged: (state: LvsChatSlowModeState) => void;
  /** An ERROR frame that answers no pending request (e.g. the connection-limit notice before 4029). */
  serverError: (err: LvsChatError) => void;
  reconnecting: (ev: { attempt: number; delayMs: number; close: LvsChatCloseInfo }) => void;
  /**
   * The pod is draining (`server:going-away`). With `reconnect` the client
   * leaves it after `reconnectInMs` (the hint plus jitter): `reconnecting`
   * with outcome `going_away`, then `connected`.
   */
  goingAway: (ev: { reason: string; reconnect: boolean; retryAfterMs: number | null; reconnectInMs: number | null }) => void;
  /** The session ended and will not reconnect by itself. */
  closed: (info: LvsChatCloseInfo) => void;
  error: (err: Error) => void;
}

export class LvsChatClient {
  constructor(opts: LvsChatClientOptions);
  readonly state: LvsChatConnectionState;
  readonly channelArn: string | null;
  /** The token's `sub`. */
  readonly userId: string | null;
  readonly capabilities: LvsChatCapability[];
  /** The token has DELETE_MESSAGE or DISCONNECT_USER. */
  readonly isModerator: boolean;
  readonly limits: Readonly<LvsChatLimits>;
  readonly pinnedMessage: LvsChatPinnedMessage | null;
  /** The channel's last announced viewer count, or null before the first one. */
  readonly viewerCount: number | null;
  /** True when the last announced viewer count was rounded or estimated. */
  readonly viewerCountApproximate: boolean;
  readonly slowMode: LvsChatSlowModeState;
  readonly lastClose: LvsChatCloseInfo | null;
  can(capability: LvsChatCapability): boolean;
  /** Resolves when the socket opens; rejects (LvsChatError) when the session cannot be established. */
  connect(): Promise<void>;
  /** Close and stop reconnecting; pending requests reject with DISCONNECTED. Idempotent. */
  disconnect(): void;
  /** Resolves with the delivered message (matched by RequestId). */
  sendMessage(content: string, options?: { attributes?: Record<string, unknown>; requestId?: string }): Promise<LvsChatMessage>;
  /** Needs DELETE_MESSAGE. Resolves on the server's MESSAGE_DELETED. */
  deleteMessage(id: string, options?: { reason?: string }): Promise<LvsChatMessageDeletedEvent>;
  /** Needs DISCONNECT_USER. Resolves on the server's USER_DISCONNECTED. */
  disconnectUser(userId: string, options?: { reason?: string }): Promise<LvsChatUserDisconnectedEvent>;
  /** PUT /chat/pin with this (moderator) chat token. */
  pinMessage(messageId: string): Promise<{ messageId: string; message: unknown; pinnedBy: unknown; pinTime: string } | null>;
  /** DELETE /chat/pin with this (moderator) chat token. */
  unpinMessage(): Promise<void>;
  /** GET /chat/slow-mode with `readToken`; resolves the interval in seconds (0 = off). */
  refreshSlowMode(): Promise<number>;
  on<E extends keyof LvsChatClientEvents>(event: E, handler: LvsChatClientEvents[E]): this;
  off<E extends keyof LvsChatClientEvents>(event: E, handler: LvsChatClientEvents[E]): this;
  once<E extends keyof LvsChatClientEvents>(event: E, handler: LvsChatClientEvents[E]): this;
  removeAllListeners(event?: keyof LvsChatClientEvents): this;
  listenerCount(event: keyof LvsChatClientEvents): number;
}

/** Throws LvsChatLimitError when the message breaks the server's content / attribute limits. */
export function validateChatMessage(message: { content: string; attributes?: Record<string, unknown> | null }, limits?: Partial<LvsChatLimits>): void;

/** What a close code means: the outcome and whether the client reconnects by itself. */
export function classifyChatClose(code: number): { outcome: LvsChatCloseOutcome; reconnect: boolean };

/** Exponential backoff with equal jitter for reconnect `attempt` (1-based). */
export function chatBackoffDelayMs(attempt: number, opts?: { baseDelayMs?: number; maxDelayMs?: number }, random?: () => number): number;

/** Length in Unicode code points (the unit the server counts). */
export function chatCodePointLength(s: string): number;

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
/** `lvs-client/<VERSION>`: the `X-LVS-SDK-Version` header on WHIP and the stage socket's `?sdkVersion=`. */
export const SDK_VERSION: string;
export const SDK_VERSION_HEADER: 'X-LVS-SDK-Version';

// -----------------------------------------------------------------------------
// Participants and publish control
// -----------------------------------------------------------------------------

export type LvsParticipantState = 'CONNECTED' | 'DISCONNECTED';

/**
 * A participant (GET /api/channels/:arn/participants). The fields after
 * `disconnectTime` are present only for an owner-level caller (stream key,
 * admin or service token); a participant token reads the reduced view.
 */
export interface LvsParticipantRecord {
  participantId: string;
  channelArn: string;
  userId: string | null;
  memberId: string | null;
  displayName: string | null;
  attributes: Record<string, string>;
  state: LvsParticipantState;
  /** Published at some point. */
  published: boolean;
  /** What it publishes now. */
  publishing: Array<{ producerId: string; kind: 'audio' | 'video' | null; source: 'camera' | 'screen' | null; muted: boolean | null }>;
  role: 'publisher' | 'subscriber' | null;
  /** Drops PUBLISH while publishing is revoked; gains it after a grant. */
  capabilities: Array<'PUBLISH' | 'SUBSCRIBE'>;
  firstJoinTime: string | null;
  disconnectTime: string | null;
  publishRevoked?: boolean;
  publishPermission?: LvsPublishPermission | null;
  credential?: 'participantToken' | 'streamKey' | 'admin' | null;
  identities?: string[];
  connections?: { stageSocket: number; whip: number; whep: number };
  sdkVersion?: string | null;
  browserName?: string | null;
  browserVersion?: string | null;
  osName?: string | null;
  osVersion?: string | null;
  userAgent?: string | null;
}

export interface LvsPublishPermission {
  state: 'revoked' | 'granted';
  reason: string | null;
  /** Who changed it: 'admin' | 'service' | 'streamKey'. */
  by: string | null;
  /** ISO-8601. */
  at: string | null;
}

export interface LvsListParticipantsOptions {
  filterByState?: LvsParticipantState;
  filterByUserId?: string;
  filterByPublished?: boolean;
  /** 1..100 (default 100: the SDK always asks for a page). */
  maxResults?: number;
  nextToken?: string;
}

export interface LvsListParticipantsResult {
  /** Oldest join first. */
  participants: LvsParticipantRecord[];
  /** Pass back for the next page; null on the last one. */
  nextToken: string | null;
  /**
   * A join could not be stored because the channel's participant store was
   * full (X-LVS-Participants-Truncated). Readable only same-origin or
   * outside a browser: LVS does not expose the header to CORS.
   */
  storeTruncated: boolean;
}

export interface LvsPublishControlResult {
  participantId: string;
  channelArn: string;
  /** False when the participant was already in that state (no frame or webhook then). */
  changed: boolean;
  publishRevoked: boolean;
  publishPermission: LvsPublishPermission | null;
  /** Owner-level view; null for a /api/sessions participant that never connected. */
  participant: LvsParticipantRecord | null;
}

export interface LvsCreateParticipantTokenOptions {
  role?: 'publisher' | 'subscriber';
  participantId?: string;
  displayName?: string;
  /** Checked against PARTICIPANT_ATTRIBUTE_LIMITS before sending (LvsAttributesError). */
  attributes?: Record<string, string>;
  /** Positive integer; the server clamps it to its maximum (14 days by default). */
  ttlSeconds?: number;
}

export interface LvsParticipantTokenResponse {
  participantToken: {
    token: string;
    participantId: string;
    expirationTime: string;
    capabilities: Array<'PUBLISH' | 'SUBSCRIBE'>;
    /** Minutes. */
    duration: number;
    attributes: Record<string, string>;
    /** @deprecated use expirationTime */
    expiresAt: string;
  };
  /** @deprecated read participantToken.token */
  token: string;
  /** @deprecated */
  participantId: string;
  /** @deprecated */
  expiresAt: string;
  role: 'publisher' | 'subscriber';
  arn: string;
}

export interface LvsParticipantsClientOptions {
  endpoint: string;
  /** Defaults to the token's `arn` claim (required for a stream key or admin token). */
  channelArn?: string;
  /** Admin / service token, the channel's stream key, or a participant JWT. */
  token?: string;
  /** Called before every request; one of `token` / `getAuthToken` is required. */
  getAuthToken?: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}

/**
 * The channel's participant resource and publish control. Which calls the
 * credential may make is the server's rule: stream key / admin / service
 * token for everything (owner-level view); a participant token may list and
 * read (reduced view) and is refused revoke, grant and minting (403).
 */
export class LvsParticipantsClient {
  constructor(opts: LvsParticipantsClientOptions);
  readonly channelArn: string;
  listParticipants(opts?: LvsListParticipantsOptions): Promise<LvsListParticipantsResult>;
  getParticipant(participantId: string): Promise<LvsParticipantRecord>;
  revokePublish(participantId: string, opts?: { reason?: string }): Promise<LvsPublishControlResult>;
  grantPublish(participantId: string, opts?: { reason?: string }): Promise<LvsPublishControlResult>;
  /** POST /:arn/participant-tokens (stream key). */
  createParticipantToken(opts?: LvsCreateParticipantTokenOptions): Promise<LvsParticipantTokenResponse>;
}

/** Largest ListParticipants page (100). */
export const PARTICIPANTS_MAX_PAGE_SIZE: number;
/** Longest revoke / grant reason the server accepts (256 characters). */
export const PUBLISH_REASON_MAX_LENGTH: number;

export type LvsRequestErrorCode =
  | 'LVS_INVALID_ARGUMENT'
  | 'LVS_BAD_REQUEST'
  | 'LVS_UNAUTHORIZED'
  | 'LVS_FORBIDDEN'
  | 'LVS_NOT_FOUND'
  | 'LVS_CONFLICT'
  | 'LVS_RATE_LIMITED'
  | 'LVS_UNAVAILABLE'
  | 'LVS_HTTP_ERROR';

/** A control-plane request refused by LVS (`status`) or locally (`local`, LVS_INVALID_ARGUMENT). */
export class LvsRequestError extends Error {
  constructor(code: LvsRequestErrorCode, message: string, fields?: { status?: number | null; serverError?: string | null; body?: unknown; local?: boolean });
  readonly code: LvsRequestErrorCode;
  readonly status: number | null;
  /** The server's `error` text. */
  readonly serverError: string | null;
  readonly body: unknown;
  readonly local: boolean;
}

/** The server's participant-attribute bounds (src/auth/participantAttributes.js). */
export const PARTICIPANT_ATTRIBUTE_LIMITS: Readonly<{
  /** UTF-8 bytes of every key plus every value (1024, the IVS limit). */
  maxTotalBytes: number;
  /** UTF-8 bytes of one key (128). */
  maxKeyBytes: number;
  /** Entries (64). */
  maxEntries: number;
}>;

export type LvsAttributesErrorReason =
  | 'NOT_AN_OBJECT'
  | 'TOO_MANY_ENTRIES'
  | 'INVALID_KEY'
  | 'KEY_TOO_LONG'
  | 'VALUE_NOT_STRING'
  | 'TOO_LARGE';

/** Attributes the server would refuse with 400, refused before sending. */
export class LvsAttributesError extends Error {
  constructor(reason: LvsAttributesErrorReason, message: string, fields?: { key?: string; limit?: number; actual?: number });
  readonly code: 'LVS_INVALID_ATTRIBUTES';
  readonly reason: LvsAttributesErrorReason;
  readonly local: true;
  readonly key?: string;
  readonly limit?: number;
  readonly actual?: number;
}

/**
 * Check participant token attributes against the server's bounds. Returns a
 * fresh copy (undefined for none / empty); throws LvsAttributesError.
 */
export function validateParticipantAttributes(attributes: unknown): Record<string, string> | undefined;
