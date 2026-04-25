// RTCPeerConnection helpers: fetch ICE config, wait for candidate gathering,
// attach state listeners, and a watchdog that surfaces stalled media.

import { state } from './state.js';
import { setConnUi, setIceUi } from './badges.js';
import { showError, clearError, notify } from '../shared/ui.js';

// ICE+DTLS over TURN can take a few seconds to settle. Surface a clear error
// if media still isn't flowing after this window.
const MEDIA_WATCHDOG_MS = 20000;

// Debug logging: on by default when developing against localhost / 127.x,
// opt-in via ?debug=1 everywhere else, and suppressible with ?debug=0.
const DEBUG = (() => {
  const flag = new URLSearchParams(location.search).get('debug');
  if (flag === '1') return true;
  if (flag === '0') return false;
  return ['localhost', '127.0.0.1', '::1'].includes(location.hostname);
})();
const dlog = (...args) => DEBUG && console.log('[studio]', ...args);

export async function fetchIceConfig() {
  const fallback = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  try {
    const r = await fetch('/api/ice-servers');
    if (!r.ok) return fallback;
    const cfg = await r.json();
    if (!cfg || !Array.isArray(cfg.iceServers)) return fallback;
    const out = { iceServers: cfg.iceServers };
    if (cfg.iceTransportPolicy) out.iceTransportPolicy = cfg.iceTransportPolicy;
    dlog('RTC config:', out);
    return out;
  } catch {
    return fallback;
  }
}

export function waitForIceGather(pc, timeoutMs = 3000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { pc.removeEventListener('icegatheringstatechange', onChange); resolve(); };
    const onChange = () => { if (pc.iceGatheringState === 'complete') done(); };
    pc.addEventListener('icegatheringstatechange', onChange);
    setTimeout(done, timeoutMs);
  });
}

// Wires state transitions to the UI badges and pops an error banner on
// terminal states. `onStop` is invoked when the user clicks Stop from the banner.
export function attachPeerConnectionUi(pc, { onStop }) {
  if (DEBUG) {
    pc.addEventListener('icecandidate', e => {
      if (e.candidate) dlog('local candidate:', e.candidate.type, e.candidate.protocol, `${e.candidate.address}:${e.candidate.port}`);
      else             dlog('local candidate gathering complete');
    });
    pc.addEventListener('icecandidateerror', e => {
      console.warn('[studio] ICE candidate error:', e.errorCode, e.errorText, 'url=' + e.url);
    });
  }
  pc.addEventListener('connectionstatechange', () => {
    const s = pc.connectionState;
    dlog('connectionState →', s);
    setConnUi(s);
    if (s === 'failed') {
      showError(
        'WebRTC connection failed — the media path could not be established.',
        [{ label: 'Dismiss', onClick: clearError },
         { label: 'Retry', primary: true, onClick: () => { clearError(); onStop(); } }]
      );
      notify('WebRTC failed', 'error', { title: 'Publish failed' });
    }
  });
  pc.addEventListener('iceconnectionstatechange', () => {
    const s = pc.iceConnectionState;
    dlog('iceConnectionState →', s);
    setIceUi(s);
    if (s === 'failed') {
      showError(
        'ICE failed — no network path found between the browser and the SFU. Usually means the TURN relay is unreachable.',
        [{ label: 'Dismiss', onClick: clearError },
         { label: 'Stop', primary: true, onClick: () => { clearError(); onStop(); } }]
      );
      notify('ICE failed', 'error', { title: 'No media path' });
    } else if (s === 'disconnected') {
      notify('ICE disconnected — attempting reconnect', 'warn');
    }
  });
}

export function startMediaWatchdog(pc, { onStop }) {
  return setTimeout(() => {
    if (!pc || pc !== state.pc) return;
    const iceOk = ['connected', 'completed'].includes(pc.iceConnectionState);
    const bytes = (state.lastStats && state.lastStats.bytes) || 0;
    if (iceOk && bytes > 0) return;
    showError(
      `Media stalled. ICE=${pc.iceConnectionState}, connection=${pc.connectionState}, bytes=${bytes}. ` +
      'Open chrome://webrtc-internals for deeper diagnostics.',
      [{ label: 'Dismiss', onClick: clearError },
       { label: 'Stop', primary: true, onClick: () => { clearError(); onStop(); } }]
    );
  }, MEDIA_WATCHDOG_MS);
}
