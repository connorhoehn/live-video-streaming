// Studio entrypoint. Wires DOM listeners to the modules and kicks off the
// initial channel load. All UI state lives on the imported `state` object.

import { state } from './state.js';
import { setBadge } from './badges.js';
import { wireThemeToggle, notify } from '../shared/ui.js';
import { wireCombobox, loadChannels } from './channels.js';
import {
  captureAndStart, stop, togglePause, swapSource, validateForm,
} from './lifecycle.js';

// --- theme ---
wireThemeToggle();

// --- channel picker ---
wireCombobox({ onChange: () => validateForm() });

// --- source (cam ↔ screen) + audio toggle ---
document.querySelectorAll('#source-seg button').forEach(b => {
  b.addEventListener('click', async () => {
    if (state.source === b.dataset.source) return;
    state.source = b.dataset.source;
    document.querySelectorAll('#source-seg button').forEach(x => x.classList.toggle('active', x === b));

    if (state.pc && state.pc.connectionState === 'connected') {
      try { await swapSource(); notify('Source switched', 'success'); }
      catch (err) {
        notify('Source switch failed: ' + (err.message || String(err)), 'error');
        const prev = state.source === 'cam' ? 'screen' : 'cam';
        state.source = prev;
        document.querySelectorAll('#source-seg button').forEach(x => x.classList.toggle('active', x.dataset.source === prev));
      }
    }
  });
});

document.getElementById('audio-toggle').addEventListener('change', e => {
  state.audio = e.target.checked;
  if (state.localStream) {
    state.localStream.getAudioTracks().forEach(t => { t.enabled = state.audio && !state.paused; });
  }
});

// --- details panel toggle ---
document.getElementById('btn-details').addEventListener('click', () => {
  const d = document.getElementById('details');
  const open = d.classList.toggle('show');
  document.getElementById('btn-details').innerHTML = open ? 'Details ▴' : 'Details ▾';
});

// --- stats overlay tap-to-expand ---
document.getElementById('stats-overlay').addEventListener('click', () => {
  document.getElementById('stats-overlay').classList.toggle('expanded');
});

// --- primary + pause buttons ---
document.getElementById('btn-primary').addEventListener('click', () => {
  if (state.publishing || state.pc) stop();
  else captureAndStart();
});
document.getElementById('btn-pause').addEventListener('click', togglePause);

// --- page lifecycle ---
window.addEventListener('beforeunload', () => { try { stop({ silent: true }); } catch {} });
window.addEventListener('error', e => notify(e.message || 'Uncaught error', 'error'));
window.addEventListener('unhandledrejection', e => {
  notify(String((e.reason && e.reason.message) || e.reason || 'unhandled rejection'), 'error');
});

// --- keyboard: P to pause/resume (when publishing, not in an input) ---
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.getElementById('confirm-bg').classList.contains('show')) return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  if (e.key === 'p' && state.publishing) { e.preventDefault(); togglePause(); }
});

// --- kick off ---
loadChannels();
setBadge('idle', 'idle');
validateForm();
