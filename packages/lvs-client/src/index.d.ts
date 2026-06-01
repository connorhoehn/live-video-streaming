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

export type LvsConnectionQuality = 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';

export type LvsConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'disconnecting';

export type LvsSubscribeKinds = 'audio' | 'video' | 'audio-video';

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

export interface LvsConnectionQualityEvent {
  participant: LvsParticipant;
  connectionQuality: LvsConnectionQuality;
}

export interface LvsRecordingStateEvent {
  state: 'starting' | 'recording' | 'stopping' | 'stopped' | 'failed' | string;
  recordingId?: string;
  channelArn?: string;
  [extra: string]: unknown;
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

  participants(): LvsParticipant[];

  connect(): Promise<void>;
  publishCamera(opts: PublishCameraOptions): Promise<LvsTrack[]>;
  publishScreenShare(opts: PublishScreenShareOptions): Promise<LvsTrack[]>;
  unpublishCamera(): Promise<void>;
  unpublishScreenShare(): Promise<void>;
  leave(): Promise<void>;
  destroy(): void;

  on<E extends keyof LvsClientEvents>(event: E, handler: LvsClientEvents[E]): this;
  off<E extends keyof LvsClientEvents>(event: E, handler: LvsClientEvents[E]): this;
  once<E extends keyof LvsClientEvents>(event: E, handler: LvsClientEvents[E]): this;
  removeAllListeners(event?: keyof LvsClientEvents): this;
  listenerCount(event: keyof LvsClientEvents): number;
}

// -----------------------------------------------------------------------------
// Lower-level building blocks (for embedders)
// -----------------------------------------------------------------------------

export interface WhipPublisherOptions {
  httpOrigin: string;
  channelArn: string;
  token: string;
  /** Async refresh hook invoked before each POST / DELETE. */
  getAuthToken?: () => string | Promise<string>;
  participantId: string;
  tracks: Iterable<MediaStreamTrack>;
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
  rtcConfig?: RTCConfiguration;
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
  fetchImpl?: typeof fetch;
}

export class WhepSubscriber {
  constructor(opts: WhepSubscriberOptions);
  readonly pc: RTCPeerConnection | null;
  readonly resourceUrl: string | null;
  readonly state: 'idle' | 'connecting' | 'open' | 'closed' | 'failed';
  start(): Promise<RTCPeerConnection>;
  stop(): Promise<void>;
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
