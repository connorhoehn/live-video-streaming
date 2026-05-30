/**
 * Type declarations for @local-ivs/web-broadcast.
 *
 * Mirrors the subset of `amazon-ivs-web-broadcast` that we implement (see
 * README.md "API coverage matrix"). Anything stubbed (IVSBroadcastClient
 * RTMP ingest, simulcast layers, analytics) is typed but throws at runtime.
 */

// ── Enums ────────────────────────────────────────────────────────────────────

export const StageEvents: {
  readonly STAGE_PARTICIPANT_JOINED: 'stageParticipantJoined';
  readonly STAGE_PARTICIPANT_PUBLISHED: 'stageParticipantPublished';
  readonly STAGE_PARTICIPANT_UNPUBLISHED: 'stageParticipantUnpublished';
  readonly STAGE_PARTICIPANT_LEFT: 'stageParticipantLeft';
  readonly STAGE_CONNECTION_STATE_CHANGED: 'stageConnectionStateChanged';
  readonly STAGE_PARTICIPANT_STREAMS_ADDED: 'stageParticipantStreamsAdded';
  readonly STAGE_PARTICIPANT_STREAMS_REMOVED: 'stageParticipantStreamsRemoved';
  readonly STAGE_PARTICIPANT_AUDIO_LEVEL: 'stageParticipantAudioLevel';
};

export const StageConnectionState: {
  readonly DISCONNECTED: 'disconnected';
  readonly CONNECTING: 'connecting';
  readonly CONNECTED: 'connected';
  readonly DISCONNECTING: 'disconnecting';
};

export const SubscribeType: {
  readonly NONE: 'none';
  readonly AUDIO_ONLY: 'audio-only';
  readonly AUDIO_VIDEO: 'audio-video';
};

export const StageParticipantPublishState: {
  readonly NOT_PUBLISHED: 'not-published';
  readonly ATTEMPTING_PUBLISH: 'attempting-publish';
  readonly PUBLISHED: 'published';
  readonly PUBLISH_ERROR: 'publish-error';
};

export const StageParticipantSubscribeState: {
  readonly NOT_SUBSCRIBED: 'not-subscribed';
  readonly ATTEMPTING_SUBSCRIBE: 'attempting-subscribe';
  readonly SUBSCRIBED: 'subscribed';
  readonly SUBSCRIBE_ERROR: 'subscribe-error';
};

// ── Participant + strategy ───────────────────────────────────────────────────

export interface StageParticipantInfo {
  id: string;
  arn: string | null;
  attributes: Record<string, unknown>;
  isLocal: boolean;
  /**
   * True when this participant is a screen-share track (id has the
   * `${sourceParticipantId}:screen` shape per the SFU msid-colon
   * contract). Consumers render screen-share tiles separately from
   * the camera tile of the same human.
   */
  isScreenShare: boolean;
  /**
   * The "human" pid this track belongs to. Equal to `id` for camera
   * tracks; the base half for screen-share tracks. Lets consumers
   * group screen + camera under one Participant in their UI.
   */
  sourceParticipantId: string;
}

export interface StageStrategy {
  stageStreamsToPublish?: () => LocalStageStream[];
  shouldPublishParticipant: (participant: StageParticipantInfo) => boolean;
  shouldSubscribeToParticipant: (
    participant: StageParticipantInfo,
  ) => typeof SubscribeType[keyof typeof SubscribeType] | boolean;
}

// ── LocalStageStream ─────────────────────────────────────────────────────────

export class LocalStageStream {
  constructor(track: MediaStreamTrack, config?: Record<string, unknown>);
  /** Direct property access — matches AWS surface. */
  mediaStreamTrack: MediaStreamTrack;
  /** Method-form accessor — also matches AWS surface. */
  getMediaStreamTrack(): MediaStreamTrack;
  setMuted(muted: boolean): void;
  readonly isMuted: boolean;
}

// ── Stage ────────────────────────────────────────────────────────────────────

export class Stage {
  constructor(token: string, strategy: StageStrategy);

  /**
   * Join the stage. Endpoint defaults to `window.location.origin` if omitted.
   */
  join(opts?: { endpoint?: string }): Promise<void>;
  leave(): Promise<void>;
  publish(localStream: MediaStream): Promise<void>;
  unpublish(): Promise<void>;

  /** Re-evaluate `stageStreamsToPublish()` and swap publisher tracks. */
  refreshStrategy(): void;

  // EventTarget-style.
  addEventListener(type: string, handler: (...args: any[]) => void): void;
  removeEventListener(type: string, handler: (...args: any[]) => void): void;
  // EventEmitter-style (AWS sample code uses .on / .off).
  on(type: string, handler: (...args: any[]) => void): void;
  off(type: string, handler: (...args: any[]) => void): void;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

export function decodeJwt(token: string): Record<string, unknown> | null;

// ── IVSBroadcastClient (RTMP) — stubbed, throws at runtime ───────────────────

export interface BroadcastStreamConfig {
  maxResolution: { width: number; height: number };
  maxFramerate: number;
  maxBitrate: number;
  readonly __shim?: boolean;
}

export const STANDARD_LANDSCAPE: BroadcastStreamConfig;
export const STANDARD_PORTRAIT: BroadcastStreamConfig;
export const BASIC_LANDSCAPE: BroadcastStreamConfig;

export interface BroadcastClient {
  attachPreview(canvas: HTMLCanvasElement): void;
  detachPreview(): void;
  addVideoInputDevice(
    stream: MediaStream,
    name: string,
    opts?: { index?: number },
  ): void;
  removeVideoInputDevice(name: string): void;
  addAudioInputDevice(stream: MediaStream, name: string): void;
  removeAudioInputDevice(name: string): void;
  startBroadcast(streamKey: string): Promise<void>;
  stopBroadcast(): Promise<void> | void;
  getAudioContext(): AudioContext;
}

export const IVSBroadcastClient: {
  create(config: {
    streamConfig: BroadcastStreamConfig;
    ingestEndpoint: string;
  }): BroadcastClient;
  STANDARD_LANDSCAPE: BroadcastStreamConfig;
  STANDARD_PORTRAIT: BroadcastStreamConfig;
  BASIC_LANDSCAPE: BroadcastStreamConfig;
};

// AWS exports IVSBroadcastClient as the default. Mirror that with the Stage
// API surface attached as static properties for `import shim from ...` users.
declare const _default: typeof IVSBroadcastClient & {
  Stage: typeof Stage;
  LocalStageStream: typeof LocalStageStream;
  StageEvents: typeof StageEvents;
  StageConnectionState: typeof StageConnectionState;
  SubscribeType: typeof SubscribeType;
  StageParticipantPublishState: typeof StageParticipantPublishState;
  StageParticipantSubscribeState: typeof StageParticipantSubscribeState;
  decodeJwt: typeof decodeJwt;
};
export default _default;
