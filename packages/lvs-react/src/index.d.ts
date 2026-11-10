/**
 * @connorhoehn/lvs-react — typed surface. Mirrors
 * `@connorhoehn/realtime-modules/client/video` as of v0.11.1 so consumer
 * imports can swap with a one-line change.
 */

import type { ReactNode } from 'react';
import type {
  LvsChatClient,
  LvsChatClientOptions,
  LvsChatCloseInfo,
  LvsChatConnectionState,
  LvsChatError,
  LvsChatMessage,
  LvsChatMessageDeletedEvent,
  LvsChatPinnedMessage,
  LvsChatSlowModeState,
  LvsChatUserDisconnectedEvent,
  LvsAuthTokenContext,
  LvsListParticipantsOptions,
  LvsListParticipantsResult,
  LvsParticipantRecord,
  LvsParticipantsClient,
  LvsPublishControlResult,
} from '@connorhoehn/lvs-client';

// -----------------------------------------------------------------------------
// LVSProvider
// -----------------------------------------------------------------------------

export type LogLevel = 'info' | 'warn' | 'err' | 'ok';
export type LVSLog = (msg: string, level?: LogLevel) => void;

export interface LVSConfig {
  baseUrl: string;
  getAuthToken: () => string | Promise<string>;
  log: LVSLog;
}

export interface LVSProviderProps {
  baseUrl?: string;
  getAuthToken: () => string | Promise<string>;
  log?: LVSLog;
  children: ReactNode;
}

export function LVSProvider(props: LVSProviderProps): JSX.Element;
export function useLVSContext(): LVSConfig;
export function useSafeLVSContext(): LVSConfig | null;
export function resolveLVSConfig(opts: {
  baseUrl?: string;
  getAuthToken?: () => string | Promise<string>;
  log?: LVSLog;
}): LVSConfig | null;

// -----------------------------------------------------------------------------
// useLVSHangout
// -----------------------------------------------------------------------------

export interface UseLVSHangoutOptions {
  stageToken: string | null;
  participantId: string | null;
  userId: string;
  media?: MediaStreamConstraints;
  baseUrl?: string;
  /**
   * Token provider for every SDK request (else LVSProvider's, else the
   * hook's own around `stageToken` / `refreshStageToken`). lvs-client calls
   * it with `{ forceRefresh: true, reason: 'publish-granted' }` for the
   * first WHIP after the local participant is granted publishing: return a
   * token minted after the grant — for a /api/sessions participant, from
   * `POST /api/sessions/:id/refresh-token`, which then mints the publisher
   * role — not a cached one. The same applies to LVSProvider's provider.
   */
  getAuthToken?: (context?: LvsAuthTokenContext) => string | Promise<string>;
  /**
   * Optional refresh hook for long-lived calls. When provided, useLVSHangout
   * lazily refreshes the stage token before each SDK request whose cached
   * token is <90s from expiry — the call survives the 1-hour stage-token
   * TTL without a full WHIP/WHEP re-handshake (hub#1249 consumer side).
   *
   * The hook should return a fresh stage token for the same (channel,
   * participant) — typically by POSTing to your platform's refresh-token
   * endpoint which proxies LVS `POST /api/sessions/:id/refresh-token`.
   *
   * Concurrent SDK requests share one in-flight refresh; the hook is
   * called at most once per refresh window. Failures are logged via
   * the LVSProvider's `log` and don't tear down the call; the stale token
   * keeps being served. An error whose `status` (or `statusCode` /
   * `response.status`) is 404, 409 or 410 — LVS's unknown-participant,
   * role-mismatch and session-ended answers — stops refreshing for that
   * token until a new `stageToken` arrives; any other failure is retried
   * with backoff (5 s doubling to 60 s), not on every request. Do not send
   * a `role` in the refresh body: LVS mints the joined role and 409s a
   * different one.
   *
   * After a publish grant the hook calls it once more, whatever the token's
   * remaining life, before the next publish (LVS records the grant against
   * the session participant, so the refresh then mints a publisher token).
   * That call's failure fails the publish (`startPublishing` rejects) and is
   * retried on the next one.
   */
  refreshStageToken?: () => Promise<string>;
  /**
   * Optional transform applied to the outgoing CAMERA video track right
   * before it is published or swapped in — the seam for filters /
   * background blur / any insertable-streams or canvas-capture effects
   * pipeline. Called at all three camera-acquisition sites: initial join
   * (`reason: 'join'`), `enableCamera()` (`'enable-camera'`), and the
   * `setCameraEnabled(true)` dead-track re-acquire (`'reacquire'`).
   * Screen share (getDisplayMedia) is NEVER transformed.
   *
   * Contract:
   *   - The RAW camera track stays owned by the hook (its gUM stream is
   *     what teardown stops, so the camera LED goes off). Return a new
   *     track and the hook publishes it AND stops it on the same
   *     teardown/replacement paths as the raw one.
   *   - If the transform throws, the hook logs a warning and publishes
   *     the RAW track — an effects failure never breaks a call.
   *   - A falsy or non-track return value also falls back to the raw
   *     track.
   *   - Identity changes to this option never re-join the call; the new
   *     function is picked up on the next acquisition (or use
   *     `replaceLocalVideoTrack` to swap mid-call).
   */
  transformVideoTrack?: (
    track: MediaStreamTrack,
    info: { reason: 'join' | 'enable-camera' | 'reacquire' },
  ) => MediaStreamTrack;
}

export interface HangoutParticipant {
  participantId: string;
  displayName: string;
  isLocal: boolean;
  streams: MediaStream[];
  screenStream?: MediaStream;
  userId: string;
  hasAudio: boolean;
  hasVideo: boolean;
  firstSeenAt?: number;
  subscriberMs?: number;
}

export type RemoteParticipant = HangoutParticipant;

export type HangoutConnectionState =
  | 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed';

// Wave 6: SessionMember / SessionTrack — the canonical seat + track shapes.
// Re-exported from `@connorhoehn/lvs-client`'s type surface for ergonomic
// consumer imports (so a consumer doesn't need to depend on both packages
// in TS contexts).
export type LvsTrackKind = 'audio' | 'video' | 'screen';
export type LvsConnectionQuality = 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';

export interface SessionTrack {
  trackId: string | null;
  kind: LvsTrackKind;
  memberId: string | null;
  mediaStreamTrack: MediaStreamTrack;
  muted: boolean;
}

export interface SessionMember {
  /** Deterministic per-(session, user) seat key. Same across tabs of
   *  the same user. Falls back to wire-level pid on pre-Wave-5 tokens. */
  memberId: string | null;
  /** Cognito sub / equivalent. Null on legacy tokens. */
  userId: string | null;
  /** Channel ARN. */
  sessionId: string | null;
  isSelf: boolean;
  /** Server-arbitrated owner flag (Wave 5). True until member.owner.changed
   *  tells us otherwise. */
  isOwner: boolean;
  displayName: string;
  tracks: SessionTrack[];
  /**
   * The participant token's attributes (CreateParticipantToken
   * `attributes`, string values). For a remote member also the
   * server-stamped `displayName` / `userId` once known.
   */
  attributes: Record<string, unknown>;
  /** LVS revoked this member's publishing (and has not granted it back). */
  publishRevoked: boolean;
  connectionQuality: LvsConnectionQuality;
  firstSeenAt?: number;
  /** Legacy alias retained until Wave 7. */
  participantId: string;
  /** Streams for camera + audio. Same array as HangoutParticipant.streams. */
  streams: MediaStream[];
  /** Active screen-share stream if any. */
  screenStream?: MediaStream;
}

export interface UseLVSHangoutResult {
  /**
   * Canonical SessionMember[] — memberId, userId, isSelf, isOwner,
   * tracks: SessionTrack[]. (Replaced the legacy v0.1 `participants`
   * field in v0.3.0.)
   */
  members: SessionMember[];
  isJoined: boolean;
  isScreenSharing: boolean;
  isCameraEnabled: boolean;
  error: string | null;
  connectionState: HangoutConnectionState;
  /**
   * The LOCAL publisher's transport quality, from lvs-client's
   * ConnectionQualityMonitor on the outbound leg.
   *
   * The first four values are quality tiers computed from rates.
   * `'stalled'` is not a tier — it means our own media has stopped leaving
   * the machine, which no rate can express (when packets stop, loss, jitter
   * and rtt freeze at their last healthy readings rather than worsening).
   * `'unknown'` before the first poll and after leaving.
   */
  connectionQuality: 'excellent' | 'good' | 'fair' | 'poor' | 'stalled' | 'unknown';
  /**
   * True when media has stopped flowing out while the session is otherwise
   * up. Use this — not `isJoined` — to decide whether the user is really
   * live: `isJoined` means SIGNALLING joined and stays true through a
   * completely dead uplink.
   */
  mediaStalled: boolean;
  /**
   * participantId (SessionMember.participantId) of the dominant speaker LVS
   * computed server-side — the tile to feature — or null. Can be the local
   * member. Always null against an LVS or lvs-client without the feature.
   */
  dominantSpeakerId: string | null;
  /** participantId -> 0..1 level (linear amplitude) for members speaking now; absent = silent. */
  audioLevels: Readonly<Record<string, number>>;
  /** participantIds speaking now, loudest first. */
  speakingParticipantIds: string[];
  /**
   * The channel's viewer count across the cluster (LVS
   * `viewer-count.changed`), or null before the server has announced one.
   * Always null against an LVS or lvs-client without the feature.
   */
  viewerCount: number | null;
  /** True when `viewerCount` was rounded (large audiences) or estimated. */
  viewerCountApproximate: boolean;
  /**
   * Whether the local participant may publish now: false while publishing
   * is revoked, and for a subscriber token until a grant.
   */
  canPublish: boolean;
  /**
   * True while LVS has revoked the local participant's publishing
   * (`POST /:arn/participants/:id/revoke-publish`). The call stays up as a
   * viewer: lvs-client has released the publishers, the hook has stopped
   * the camera and microphone it acquired, `isCameraEnabled` /
   * `isScreenSharing` are false, and nothing republishes —
   * enableCamera / disableCamera / setCameraEnabled / startScreenShare /
   * replaceLocalVideoTrack do nothing while it holds. A rejoin while
   * revoked joins as a viewer instead of failing.
   */
  publishRevoked: boolean;
  /** The moderator's reason for the revocation, or null. */
  publishRevokedReason: string | null;
  /**
   * Publish camera + microphone again — after a grant, or after joining
   * while revoked. Acquires the media (through `transformVideoTrack`); a
   * grant never publishes by itself. Resolves true when publishing (or
   * already publishing), false when there is no session or publishing is
   * still revoked; rejects for media or other WHIP failures.
   */
  startPublishing: (opts?: { media?: MediaStreamConstraints }) => Promise<boolean>;
  toggleMute: (muted: boolean) => void;
  toggleCamera: (off: boolean) => void;
  enableCamera: () => Promise<void>;
  disableCamera: () => Promise<void>;
  setCameraEnabled: (on: boolean) => Promise<void>;
  /**
   * Publish a second video alongside the camera.
   *
   * No argument → classic screen share via getDisplayMedia (picker + gesture).
   * With a track → that track is published in the screen slot instead, for
   * sources the page already legitimately holds, such as a
   * `canvas.captureStream()` of its own whiteboard. Both paths publish under
   * the `<pid>:screen` sub-identity and are indistinguishable downstream.
   */
  startScreenShare: (track?: MediaStreamTrack) => Promise<void>;
  stopScreenShare: () => void;
  leave: () => void;
  /**
   * Remove a remote member's tile immediately, keyed on APPLICATION user
   * id (not memberId). Intended to be driven from the app's own presence
   * / call signaling, which learns about a departure far sooner than the
   * SFU can. Remote-only, idempotent, and self-healing if the member
   * turns out to be rejoining. Returns the number of members removed.
   */
  evictMemberByUserId: (userId: string) => number;
  /**
   * Hot-swap the outgoing camera video track mid-call — toggle effects
   * (blur on/off, filter change) without renegotiating and without the
   * hook re-running getUserMedia. Uses the sender-level
   * `replaceCameraTrack` swap when available, falling back to
   * unpublish + publish reusing the PROVIDED track. Tracks you pass in
   * (other than the hook's own raw camera track) are adopted: the hook
   * stops them on teardown and on the next swap. Returns whether the
   * swap took effect; false when there is no client or the call isn't
   * joined. Screen share is unaffected.
   */
  replaceLocalVideoTrack: (track: MediaStreamTrack) => Promise<boolean>;
  /**
   * The simulcast layer remote camera video arrives in (lvs-client 0.5.0):
   * `{ spatialLayer: 0 }` for thumbnail tiles, `null` for the highest.
   * Applies live to every camera subscription and to later ones; never to
   * screen shares. Resolves to how many subscriptions LVS applied it to.
   */
  setPreferredVideoLayers: (layers: { spatialLayer?: number; temporalLayer?: number } | null) => Promise<number>;
}

export function useLVSHangout(opts: UseLVSHangoutOptions): UseLVSHangoutResult;

/** Speaker state behind useLVSHangout's dominantSpeakerId / audioLevels. */
export interface SpeakerState {
  dominantSpeakerId: string | null;
  audioLevels: Readonly<Record<string, number>>;
}
export type SpeakerEvent =
  | { type: 'dominant'; participantId: string | null }
  | { type: 'levels'; levels: Array<{ participantId: string; audioLevel: number }> }
  | { type: 'reset' };
export const EMPTY_SPEAKER_STATE: SpeakerState;
/** Pure reducer; returns the same object when nothing changed. */
export function reduceSpeakerState(state: SpeakerState, event: SpeakerEvent): SpeakerState;
export function speakingParticipantIds(state: SpeakerState): string[];

// -----------------------------------------------------------------------------
// useLVSHangoutShared — context-shared session
// -----------------------------------------------------------------------------

/**
 * React context carrying the shared useLVSHangout session. Most callers
 * should not read this directly — use {@link useLVSHangoutShared}
 * instead. Exposed mostly for advanced consumers (custom providers,
 * tests).
 */
export const LVSHangoutSessionContext: import('react').Context<UseLVSHangoutResult | null>;

export interface LVSHangoutSessionProviderProps {
  /** Options forwarded to the underlying useLVSHangout call. */
  opts: UseLVSHangoutOptions;
  children?: ReactNode;
}

/**
 * Provider that mounts useLVSHangout ONCE at its boundary so multiple
 * downstream consumers share the same session — one stage-WS
 * subscription, one set of WHEP PCs, one camera stream.
 */
export function LVSHangoutSessionProvider(props: LVSHangoutSessionProviderProps): JSX.Element;

/**
 * Read the shared useLVSHangout session from context. Throws when called
 * outside {@link LVSHangoutSessionProvider}. The returned value is the
 * SAME object as the underlying useLVSHangout(opts) at the provider
 * boundary — no additional stage-WS subscription per consumer.
 */
export function useLVSHangoutShared(): UseLVSHangoutResult;

// -----------------------------------------------------------------------------
// useLVSPublisher / useLVSSubscriber
// -----------------------------------------------------------------------------

export type LVSPhase = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'error' | 'failed';

export interface LVSPublisherStats {
  bitrateBps: number | null;
  lossPct: number;
  fps: number | null;
  netq: 'good' | 'medium' | 'poor' | 'dead';
}

export interface UseLVSPublisherOptions {
  stageToken: string | null;
  participantId: string | null;
  stream: MediaStream | null;
  baseUrl?: string;
  getAuthToken?: () => string | Promise<string>;
}

export interface UseLVSPublisherResult {
  phase: LVSPhase;
  error: string | null;
  stats: LVSPublisherStats;
  republish: (stream: MediaStream) => Promise<void>;
  stop: () => void;
}

export function useLVSPublisher(opts: UseLVSPublisherOptions): UseLVSPublisherResult;

export type LVSSubscriberPhase =
  | 'idle' | 'connecting' | 'waiting-for-producer' | 'live' | 'reconnecting' | 'error';

export interface LVSSubscriberStats {
  bitrateBps: number | null;
  lossPct: number;
  fps: number | null;
}

export interface UseLVSSubscriberOptions {
  stageToken: string | null;
  targetParticipantId: string | null;
  excludeParticipantId?: string;
  kinds?: 'audio' | 'video' | 'audio-video';
  baseUrl?: string;
  getAuthToken?: () => string | Promise<string>;
}

export interface UseLVSSubscriberResult {
  phase: LVSSubscriberPhase;
  error: string | null;
  stream: MediaStream | null;
  stats: LVSSubscriberStats;
}

export function useLVSSubscriber(opts: UseLVSSubscriberOptions): UseLVSSubscriberResult;

// -----------------------------------------------------------------------------
// Recordings + DVR playback (same signatures as realtime-modules/client/video)
// -----------------------------------------------------------------------------

export interface LVSRecordingSegment {
  key: string;
  url: string;
  size: number;
}
/** One RecordingManager record from `GET /api/channels/:arn/recordings`. */
export interface LVSRecording {
  recordingId: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  segments: LVSRecordingSegment[];
  destination: 'local' | 's3' | string;
  totalSize?: number;
  channelArn?: string;
  [extra: string]: unknown;
}
export interface UseLVSRecordingsOptions {
  /** Channel to list. Null = idle, no fetch. */
  channelArn: string | null;
  /** Override base URL (else LVSProvider's). */
  baseUrl?: string;
  /** Bearer credential for the arn: admin token, stream key, or a participant JWT for the channel. */
  authToken?: string;
}
export interface UseLVSRecordingsResult {
  recordings: LVSRecording[];
  isLoading: boolean;
  /** `HTTP <status>` or the network error's message. */
  error: string | null;
  refetch: () => void;
}
/** Lists a channel's recordings via LVS `GET /api/channels/:arn/recordings`. */
export function useLVSRecordings(opts: UseLVSRecordingsOptions): UseLVSRecordingsResult;

// -----------------------------------------------------------------------------
// Participants and publish control (lvs-client LvsParticipantsClient)
// -----------------------------------------------------------------------------

export interface UseLVSParticipantsOptions extends LvsListParticipantsOptions {
  /** Channel to list. Null = idle, no fetch. */
  channelArn: string | null;
  /** Override base URL (else LVSProvider's). */
  baseUrl?: string;
  /**
   * The credential. Stream key / admin / service token: owner-level view,
   * revoke and grant. A participant token: the reduced view only (revoke /
   * grant reject with LVS_FORBIDDEN). Keep owner credentials server-side.
   */
  authToken?: string | null;
  /** Called before every request when `authToken` is absent (else LVSProvider's). */
  getAuthToken?: () => string | Promise<string>;
  /** False = idle (default true). */
  enabled?: boolean;
}

export interface UseLVSParticipantsResult {
  /** The pages loaded so far, oldest join first. */
  participants: LvsParticipantRecord[];
  /** Non-null while there is another page (`loadMore`). */
  nextToken: string | null;
  /** The channel's participant store was full when someone joined. */
  storeTruncated: boolean;
  isLoading: boolean;
  /** The last failure's message (list, revoke or grant). */
  error: string | null;
  /** Reload the first page. */
  refetch: () => void;
  /** Append the next page; resolves false when there is none. */
  loadMore: () => Promise<boolean>;
  getParticipant: (participantId: string) => Promise<LvsParticipantRecord>;
  /** Revoke publishing; the list entry is replaced with the server's answer. */
  revokePublish: (participantId: string, opts?: { reason?: string }) => Promise<LvsPublishControlResult>;
  /** Grant publishing back; the list entry is replaced with the server's answer. */
  grantPublish: (participantId: string, opts?: { reason?: string }) => Promise<LvsPublishControlResult>;
}

/** A channel's participants and the moderator's publish control. Hooks only, no UI. */
export function useLVSParticipants(opts: UseLVSParticipantsOptions): UseLVSParticipantsResult;

export interface LVSParticipantsState {
  participants: readonly LvsParticipantRecord[];
  nextToken: string | null;
  storeTruncated: boolean;
}
export type LVSParticipantsAction =
  | { type: 'page'; page: LvsListParticipantsResult; append?: boolean }
  | { type: 'participant'; participant: LvsParticipantRecord | null }
  | { type: 'reset' };
export const EMPTY_PARTICIPANTS_STATE: LVSParticipantsState;
/** Pure reducer behind useLVSParticipants. */
export function reduceParticipantsState(state: LVSParticipantsState, action: LVSParticipantsAction): LVSParticipantsState;
/** The LvsParticipantsClient useLVSParticipants uses (throws when lvs-client lacks it). */
export function createParticipantsClient(opts: {
  baseUrl: string;
  channelArn: string;
  authToken?: string | null;
  getAuthToken?: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}): LvsParticipantsClient;

export interface LVSPublishState {
  canPublish: boolean;
  publishRevoked: boolean;
  reason: string | null;
}
export type LVSPublishAction =
  | { type: 'reset'; canPublish?: boolean; publishRevoked?: boolean }
  | { type: 'revoked'; reason?: string | null }
  | { type: 'granted' };
export const EMPTY_PUBLISH_STATE: LVSPublishState;
/** Pure reducer behind useLVSHangout's canPublish / publishRevoked. */
export function reducePublishState(state: LVSPublishState, action: LVSPublishAction): LVSPublishState;
/** True for a publish LVS refused because publishing is revoked (code LVS_PUBLISH_REVOKED). */
export function isPublishRevokedError(err: unknown): boolean;

export interface UseLVSHlsPlayerOptions {
  /** Channel for DVR playback. Null = idle. */
  channelArn: string | null;
  /** Window start/end (ISO 8601). Both required. */
  fromIso: string | null;
  toIso: string | null;
  /** Channel credential sent as `?token=` (e.g. from `POST /api/channels/:arn/playback-tokens`). */
  playbackToken?: string | null;
  /** Override base URL (else LVSProvider's). */
  baseUrl?: string;
}
export interface UseLVSHlsPlayerResult {
  /** `…/api/channels/:arn/dvr/playlist.m3u8?from&to[&token]`, or null while inputs are incomplete. */
  playlistUrl: string | null;
  /** Seconds until `playbackToken` expires; null without a token or an `exp` claim. */
  tokenExpiresInSec: number | null;
  ready: boolean;
}
/** Composes the LVS DVR playlist URL for a time window. No network, no DOM. */
export function useLVSHlsPlayer(opts: UseLVSHlsPlayerOptions): UseLVSHlsPlayerResult;

// -----------------------------------------------------------------------------
// useLVSChat — LVS chat socket (lvs-client LvsChatClient)
// -----------------------------------------------------------------------------

export interface UseLVSChatOptions {
  /** Chat token (POST /api/channels/:arn/chat-tokens). A new value is used on the next reconnect, and reconnects a session a token can fix (unauthorized, expired, ...). */
  token?: string | null;
  /** Fresh chat token for every connect and reconnect; takes precedence over `token`. */
  getAuthToken?: () => string | Promise<string>;
  /** Defaults to the token's `arn` claim. */
  channelArn?: string;
  /** Defaults to <LVSProvider baseUrl>. */
  baseUrl?: string;
  /** Default true. False (or no baseUrl / token) closes the socket. */
  enabled?: boolean;
  /** Messages kept in `messages`, oldest dropped first (default 200). Read once per hook instance. */
  maxMessages?: number;
  /** Passed to LvsChatClient; endpoint / channelArn / getAuthToken are set by the hook. */
  clientOptions?: Omit<LvsChatClientOptions, 'endpoint' | 'channelArn' | 'token' | 'getAuthToken'>;
}

export interface LVSChatState {
  connectionState: LvsChatConnectionState;
  /** Oldest first, de-duplicated on id, deletes applied. */
  messages: readonly LvsChatMessage[];
  pinnedMessage: LvsChatPinnedMessage | null;
  /** The channel's viewer count (`viewer-count:changed` EVENT), or null before the first one. */
  viewerCount: number | null;
  /** True when `viewerCount` was rounded (large audiences) or estimated. */
  viewerCountApproximate: boolean;
  slowMode: LvsChatSlowModeState;
  /** Epoch ms before which a send will be refused (from the last RATE_LIMITED / SLOW_MODE error), or null. */
  cooldownUntil: number | null;
  /** The last failure: a refused action, an unsolicited server ERROR, or how the session ended. */
  error: LvsChatError | Error | null;
  /** How the socket last ended (null while connected). */
  closeInfo: LvsChatCloseInfo | null;
  userId: string | null;
  isModerator: boolean;
}

export interface UseLVSChatResult extends LVSChatState {
  /** Rejects (and sets `error`) on a local limit, a server refusal, a timeout or a closed socket. */
  sendMessage(content: string, options?: { attributes?: Record<string, unknown>; requestId?: string }): Promise<LvsChatMessage>;
  deleteMessage(id: string, options?: { reason?: string }): Promise<LvsChatMessageDeletedEvent>;
  disconnectUser(userId: string, options?: { reason?: string }): Promise<LvsChatUserDisconnectedEvent>;
  pinMessage(messageId: string): Promise<unknown>;
  unpinMessage(): Promise<void>;
  /** Needs clientOptions.readToken. */
  refreshSlowMode(): Promise<number>;
  /** Reconnect after the session ended (kicked, retries exhausted, ...). */
  reconnect(): Promise<void>;
  clearError(): void;
}

export function useLVSChat(opts: UseLVSChatOptions): UseLVSChatResult;

export const DEFAULT_MAX_MESSAGES: number;
export const TOKEN_RECOVERABLE_OUTCOMES: readonly string[];
export const EMPTY_CHAT_STATE: Readonly<LVSChatState>;

export type LVSChatAction =
  | { type: 'state'; state: LvsChatConnectionState }
  | { type: 'connected'; userId?: string | null; isModerator?: boolean }
  | { type: 'message'; message: LvsChatMessage }
  | { type: 'deleted'; id: string }
  | { type: 'pinned'; pin: LvsChatPinnedMessage }
  | { type: 'unpinned'; messageId?: string }
  | { type: 'slowMode'; slowMode: LvsChatSlowModeState }
  | { type: 'error'; error: Error; now?: number }
  | { type: 'closed'; info: LvsChatCloseInfo; error?: Error }
  | { type: 'clearError' }
  | { type: 'reset' };

export function reduceChatState(state: LVSChatState, action: LVSChatAction, opts?: { maxMessages?: number }): LVSChatState;

/** The framework-free store behind useLVSChat (reference-counted start, microtask-settled). */
export interface LVSChatSession {
  getSnapshot(): LVSChatState;
  subscribe(listener: () => void): () => void;
  /** Want a client for `config`, identified by `key`; returns its release function. */
  start(key: string, config: LvsChatClientOptions): () => void;
  readonly client: LvsChatClient | null;
  sendMessage: UseLVSChatResult['sendMessage'];
  deleteMessage: UseLVSChatResult['deleteMessage'];
  disconnectUser: UseLVSChatResult['disconnectUser'];
  pinMessage: UseLVSChatResult['pinMessage'];
  unpinMessage: UseLVSChatResult['unpinMessage'];
  refreshSlowMode: UseLVSChatResult['refreshSlowMode'];
  reconnect(): Promise<void>;
  tokenChanged(): void;
  clearError(): void;
  dispose(): void;
}

export function createChatSession(opts?: {
  createClient?: (config: LvsChatClientOptions) => LvsChatClient;
  maxMessages?: number;
  now?: () => number;
}): LVSChatSession;

// -----------------------------------------------------------------------------
// Transport / SDP / JWT helpers
// -----------------------------------------------------------------------------

export class LVSApiError extends Error {
  status: number;
  body: string | null;
}

export interface WhipPublishOptions {
  baseUrl: string;
  channelArn: string;
  participantId: string;
  offerSdp: string;
  getAuthToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}
export function whipPublish(opts: WhipPublishOptions): Promise<{ answerSdp: string; resourceUrl: string | null }>;

export interface WhepPublishOptions {
  baseUrl: string;
  channelArn: string;
  targetParticipantId: string;
  excludeParticipantId?: string;
  kinds?: 'audio' | 'video' | 'audio-video';
  offerSdp: string;
  getAuthToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}
export function whepPublish(opts: WhepPublishOptions): Promise<{ answerSdp: string; resourceUrl: string | null }>;
export function whepTeardown(resourceUrl: string | null, getAuthToken: () => string | Promise<string>, fetchImpl?: typeof fetch): Promise<void>;

export function fetchIceServers(opts: {
  baseUrl: string;
  getAuthToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}): Promise<RTCIceServer[]>;

export interface DecodedToken {
  sub?: string;
  arn?: string;
  channelArn?: string;
  role?: string;
  participantId?: string;
  exp?: number;
  [key: string]: unknown;
}
export function decodeJwt(token: string | null | undefined): DecodedToken | null;
export function decodeArn(token: string | null | undefined): string | null;
export function jwtSecondsRemaining(token: string | null | undefined, now?: Date): number | null;

export function waitForIceGather(pc: RTCPeerConnection, timeoutMs?: number): Promise<void>;
export function formatBitrate(bps: number | null | undefined): string;
export type NetQuality = 'good' | 'medium' | 'poor' | 'dead';
export function classifyNetQ(lossPct: number, hasRecentPackets: boolean): NetQuality;
