/**
 * @connorhoehn/lvs-client — first-class LVS-native client SDK.
 *
 * Public exports (typed in ./index.d.ts):
 *
 *   LvsClient        — top-level lifecycle (connect, publish, leave, destroy)
 *   LvsParticipant   — channel peer; carries tracks + audioLevel + connectionQuality
 *   LvsTrack         — typed audio | video | screen wrapper with native getStats()
 *
 * Lower-level building blocks (named exports) for embedders that need to
 * compose their own transport flow:
 *
 *   WhipPublisher    — direct WHIP signaling
 *   WhepSubscriber   — direct WHEP signaling
 *   StageDiscovery   — channel WebSocket bridge (producer.added/removed, etc.)
 *   TypedEmitter     — small event emitter the SDK uses internally
 *   ConnectionQualityMonitor / computeQualityTier / extractQualityStats
 *                    — the getStats()-driven quality tiers the client emits
 *
 * Chat (independent of LvsClient; one socket per channel):
 *
 *   LvsChatClient    — the IVS Chat-shaped chat socket (send, delete,
 *                      disconnect, pins, history, reconnect)
 *   LvsChatError / LvsChatLimitError, CHAT_LIMIT_DEFAULTS, CHAT_CLOSE_CODES,
 *   CHAT_EVENT_GOING_AWAY, CHAT_EVENT_VIEWER_COUNT,
 *   validateChatMessage, classifyChatClose, chatBackoffDelayMs,
 *   chatCodePointLength
 *
 * Participants and publish control:
 *
 *   LvsParticipantsClient — ListParticipants / GetParticipant, revokePublish /
 *                      grantPublish, createParticipantToken (owner credential
 *                      for the writes)
 *   LvsRequestError, LvsAttributesError, validateParticipantAttributes,
 *   PARTICIPANT_ATTRIBUTE_LIMITS, PARTICIPANTS_MAX_PAGE_SIZE,
 *   PUBLISH_REASON_MAX_LENGTH
 *
 * The package ships as ESM source only — no build step, no CJS entry.
 * Modern Node (>=20) and bundlers consume it directly via the exports map.
 */

export { LvsClient } from './client.js';
export { LvsParticipant, normalizeParticipantId, isScreenSuffix } from './participant.js';
export { LvsTrack } from './track.js';
export { WhipPublisher, DEFAULT_SIMULCAST_ENCODINGS, simulcastEncodingsFor } from './whip.js';
export { WhepSubscriber } from './whep.js';
export { StageDiscovery, goingAwayDelayMs, STAGE_CLOSE_CODES } from './discovery.js';
export { TypedEmitter } from './emitter.js';
export { decodeJwtClaims } from './jwt.js';
export { normalizeHttpOrigin, httpToWs, resolveResourceUrl, waitForIceGather } from './sdp.js';
export { ConnectionQualityMonitor, computeQualityTier, extractQualityStats } from './quality-monitor.js';
export {
  LvsChatClient,
  LvsChatError,
  LvsChatLimitError,
  CHAT_LIMIT_DEFAULTS,
  CHAT_CLOSE_CODES,
  CHAT_SUBPROTOCOL,
  CHAT_TOKEN_SUBPROTOCOL_PREFIX,
  CHAT_EVENT_GOING_AWAY,
  CHAT_EVENT_VIEWER_COUNT,
  validateChatMessage,
  classifyChatClose,
  chatBackoffDelayMs,
  chatCodePointLength,
} from './chat.js';
export {
  LvsParticipantsClient,
  LvsRequestError,
  PARTICIPANTS_MAX_PAGE_SIZE,
  PUBLISH_REASON_MAX_LENGTH,
} from './participants-api.js';
export {
  LvsAttributesError,
  validateParticipantAttributes,
  PARTICIPANT_ATTRIBUTE_LIMITS,
} from './attributes.js';
// VERSION must equal package.json "version" (test/exports-match-typings.test.js).
export { VERSION, SDK_VERSION, SDK_VERSION_HEADER } from './version.js';
