// Shared mutable state for the Studio. Single source of truth; imported by
// every studio module so we don't duplicate it. Plain object — no getters /
// signals / reactivity here; UI modules read + write directly.

export const state = {
  pc: null,
  localStream: null,
  whipResource: null,
  source: 'cam',     // 'cam' | 'screen'
  audio: true,
  publishing: false,
  paused: false,
  statsTimer: null,
  mediaWatchdog: null,
  lastStats: null,
  channels: [],      // [{ arn, name, recEnabled }]
  selectedArn: '',
  uiPhase: 'idle',   // 'idle' | 'connecting' | 'live' | 'error'
  lastBitrateLabel: '',
};

// Map (source, audio) → legacy capture-kind string used by captureMedia().
export function selectedSourceKind() {
  if (state.source === 'cam')    return state.audio ? 'cam-mic'    : 'cam';
  if (state.source === 'screen') return state.audio ? 'screen-mic' : 'screen';
  return 'cam-mic';
}
