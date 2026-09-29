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
 *
 * The package ships as ESM source only — no build step, no CJS entry.
 * Modern Node (>=20) and bundlers consume it directly via the exports map.
 */

export { LvsClient } from './client.js';
export { LvsParticipant, normalizeParticipantId, isScreenSuffix } from './participant.js';
export { LvsTrack } from './track.js';
export { WhipPublisher, DEFAULT_SIMULCAST_ENCODINGS, simulcastEncodingsFor } from './whip.js';
export { WhepSubscriber } from './whep.js';
export { StageDiscovery } from './discovery.js';
export { TypedEmitter } from './emitter.js';
export { decodeJwtClaims } from './jwt.js';
export { normalizeHttpOrigin, httpToWs, resolveResourceUrl, waitForIceGather } from './sdp.js';
export { ConnectionQualityMonitor, computeQualityTier, extractQualityStats } from './quality-monitor.js';

export const VERSION = '0.5.0';
