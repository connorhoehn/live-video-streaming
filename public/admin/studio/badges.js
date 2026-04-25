// Status badges + chips for the studio header. Pure DOM manipulation; no
// network, no state mutation except `state.uiPhase` which drives updateRecChip.

import { state } from './state.js';

export function setBadge(phase, text, extra = '') {
  state.uiPhase = phase;
  const badge = document.getElementById('badge');
  const dot   = document.getElementById('badge-dot');
  const txt   = document.getElementById('badge-text');
  badge.className = 'badge ' + phase;
  dot.className = 'dot ' + (
    { idle: 'idle', connecting: 'checking', live: 'live', error: 'err' }[phase] || 'idle'
  );
  txt.textContent = text + (extra ? ' · ' + extra : '');
  updateRecChip();
}

export function setChips(stream) {
  const chips = document.getElementById('badge-chips');
  if (!stream) { chips.innerHTML = ''; return; }
  const parts = [];
  if (stream.getVideoTracks().length) parts.push('<span class="chip">📷 video</span>');
  if (stream.getAudioTracks().length) parts.push('<span class="chip">🎙 audio</span>');
  chips.innerHTML = parts.join('');
}

export function setIceUi(s) {
  document.getElementById('ice-state').textContent = s;
  const dot = document.getElementById('dot-ice');
  dot.className = 'dot';
  if (s === 'connected' || s === 'completed') dot.classList.add('live');
  else if (s === 'checking' || s === 'new')   dot.classList.add('checking');
  else if (s === 'failed' || s === 'disconnected' || s === 'closed') dot.classList.add('err');
}

export function setConnUi(s) {
  document.getElementById('conn-state').textContent = s;
  const dot = document.getElementById('dot-conn');
  dot.className = 'dot';
  if (s === 'connected') dot.classList.add('live');
  else if (s === 'connecting' || s === 'new') dot.classList.add('checking');
  else if (s === 'failed' || s === 'disconnected' || s === 'closed') dot.classList.add('err');
}

// Shows the REC chip in the badge area when the selected channel has recording
// configured. Goes solid-red while we're actually publishing.
export function updateRecChip() {
  const ch = state.channels.find(c => c.arn === state.selectedArn);
  const chip  = document.getElementById('rec-chip');
  const label = document.getElementById('rec-chip-label');
  if (!ch || !ch.recEnabled) {
    chip.style.display = 'none';
    chip.classList.remove('recording');
    return;
  }
  chip.style.display = '';
  if (state.uiPhase === 'live') {
    chip.classList.add('recording');
    label.textContent = 'REC';
  } else {
    chip.classList.remove('recording');
    label.textContent = 'REC configured';
  }
}
