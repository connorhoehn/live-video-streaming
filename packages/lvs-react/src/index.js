// Public barrel — drop-in replacement for the
// `@connorhoehn/realtime-modules/client/video` subpath exports as of
// `realtime-modules-v0.11.1`. Same symbols, same signatures.

export { LVSProvider, useLVSContext, useSafeLVSContext, resolveLVSConfig } from './LVSProvider.js';
export { useLVSHangout } from './useLVSHangout.js';
export { reduceSpeakerState, speakingParticipantIds, EMPTY_SPEAKER_STATE } from './activeSpeaker.js';
export {
  LVSHangoutSessionContext,
  LVSHangoutSessionProvider,
  useLVSHangoutShared,
} from './useLVSHangoutShared.js';
export { useLVSPublisher } from './useLVSPublisher.js';
export { useLVSSubscriber } from './useLVSSubscriber.js';
export { useLVSRecordings } from './useLVSRecordings.js';
export {
  useLVSParticipants,
  reduceParticipantsState,
  createParticipantsClient,
  EMPTY_PARTICIPANTS_STATE,
} from './useLVSParticipants.js';
export { reducePublishState, isPublishRevokedError, EMPTY_PUBLISH_STATE } from './publishPermission.js';
export { useLVSHlsPlayer } from './useLVSHlsPlayer.js';
export {
  useLVSChat,
  createChatSession,
  reduceChatState,
  EMPTY_CHAT_STATE,
  DEFAULT_MAX_MESSAGES,
  TOKEN_RECOVERABLE_OUTCOMES,
} from './useLVSChat.js';

// Transport / SDP / JWT helpers — proxy to lvs-client where possible.
export { whipPublish, whepPublish, whepTeardown, fetchIceServers, LVSApiError } from './transport.js';
export { decodeJwt, decodeArn, jwtSecondsRemaining } from './jwt.js';
export { waitForIceGather, formatBitrate, classifyNetQ } from './sdp.js';
