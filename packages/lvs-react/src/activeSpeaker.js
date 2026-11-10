// Speaker state for useLVSHangout, fed by lvs-client's server-side
// `activeSpeakerChanged` / `audioLevels` events (LVS computes both from
// mediasoup observers, so every client in the call agrees).
//
// Pure so it can be tested without rendering the hook. Returns the SAME
// state object when an event changes nothing, so React skips the render.

/** @typedef {{ dominantSpeakerId: string|null, audioLevels: Readonly<Record<string, number>> }} SpeakerState */

export const EMPTY_SPEAKER_STATE = Object.freeze({
  dominantSpeakerId: null,
  audioLevels: Object.freeze({}),
});

/**
 * @param {SpeakerState} state
 * @param {{ type: 'dominant', participantId: string|null }
 *   | { type: 'levels', levels: Array<{ participantId: string, audioLevel: number }> }
 *   | { type: 'reset' }} event
 * @returns {SpeakerState}
 */
export function reduceSpeakerState(state, event) {
  if (!event) return state;
  if (event.type === 'reset') return EMPTY_SPEAKER_STATE;
  if (event.type === 'dominant') {
    const id = event.participantId || null;
    return id === state.dominantSpeakerId ? state : { ...state, dominantSpeakerId: id };
  }
  if (event.type === 'levels') {
    const next = {};
    for (const l of event.levels || []) {
      if (!l || !l.participantId || typeof l.audioLevel !== 'number' || l.audioLevel <= 0) continue;
      next[l.participantId] = Math.max(next[l.participantId] || 0, l.audioLevel);
    }
    const prev = state.audioLevels;
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) return state;
    return { ...state, audioLevels: Object.freeze(next) };
  }
  return state;
}

/** Participant ids currently above the server's speaking threshold, loudest first. */
export function speakingParticipantIds(state) {
  return Object.entries(state.audioLevels)
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);
}
