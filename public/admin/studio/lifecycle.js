// Publish lifecycle: capture → create PC → WHIP POST → setRemoteDescription →
// stats on. Also handles Stop (WHIP DELETE + teardown) and Pause (track
// .enabled flips without re-negotiating).

import { state, selectedSourceKind } from './state.js';
import { captureMedia, isPermissionDenied } from './media.js';
import {
  setBadge, setChips, setIceUi, setConnUi,
} from './badges.js';
import { startStatsPolling, stopStatsPolling } from './stats.js';
import {
  fetchIceConfig, waitForIceGather,
  attachPeerConnectionUi, startMediaWatchdog,
} from './peer.js';
import { arnEnc } from '../shared/util.js';
import { whipUrl } from '../shared/endpoints.js';
import {
  notify, showError, clearError, setLoading, confirmAction,
} from '../shared/ui.js';
import { pushRecent, getKey, getToken } from '../shared/storage.js';

function authToken() {
  const cached = state.selectedArn ? getKey(state.selectedArn) : null;
  return cached || getToken();
}

function validateForm() {
  const ok = !!state.selectedArn;
  if (!state.publishing) document.getElementById('btn-primary').disabled = !ok;
  return ok;
}

// Called directly from the click handler so getDisplayMedia is the first
// `await` — Chrome requires display capture to originate from a direct user
// gesture without any intervening async calls before it.
export async function captureAndStart() {
  clearError();
  if (!validateForm()) {
    if (!state.selectedArn) notify('Select a channel first.', 'error');
    return;
  }
  let captured;
  try {
    captured = await captureMedia(selectedSourceKind());
  } catch (e) {
    if (isPermissionDenied(e)) {
      showError(
        'Permission denied. Grant access in your browser settings, or try screen sharing instead.',
        [
          { label: 'Try Again', primary: true, onClick: () => { clearError(); captureAndStart(); } },
          { label: 'Use Screen Share Instead', onClick: () => {
              clearError();
              state.source = 'screen';
              document.querySelectorAll('#source-seg button').forEach(x => x.classList.toggle('active', x.dataset.source === 'screen'));
              captureAndStart();
            } },
        ]
      );
      notify('Permission denied', 'error');
    } else {
      notify(e.message || String(e), 'error', { title: 'Capture failed' });
    }
    return;
  }
  await start(captured);
}

async function start(capturedStream) {
  const arn = state.selectedArn;
  const streamKey = authToken();
  pushRecent(arn);

  const primary = document.getElementById('btn-primary');
  setLoading(primary, true);
  state.publishing = true;
  setBadge('connecting', 'connecting…');

  try {
    state.localStream = capturedStream;
    document.getElementById('preview').srcObject = state.localStream;
    document.getElementById('tracks-info').textContent =
      state.localStream.getTracks().map(t => `${t.kind}:${t.label || '(unlabeled)'}`).join(', ') || '(none)';
    setChips(state.localStream);

    const rtcConfig = await fetchIceConfig();
    state.pc = new RTCPeerConnection(rtcConfig);
    attachPeerConnectionUi(state.pc, { onStop: () => stop() });
    state.mediaWatchdog = startMediaWatchdog(state.pc, { onStop: () => stop() });

    for (const t of state.localStream.getTracks()) state.pc.addTrack(t, state.localStream);

    const offer = await state.pc.createOffer();
    await state.pc.setLocalDescription(offer);
    await waitForIceGather(state.pc);

    const sdp = state.pc.localDescription && state.pc.localDescription.sdp;
    if (!sdp) throw new Error('failed to generate local SDP');

    // Phase 3: pick the least-loaded healthy endpoint via /api/endpoints.
    // Falls back to same-origin if discovery fails, preserving single-pod dev.
    const whipEndpoint = await whipUrl(arn);
    const res = await fetch(whipEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/sdp',
        'Authorization': 'Bearer ' + streamKey,
      },
      body: sdp,
    });
    if (!res.ok) throw new Error(`WHIP ${res.status}: ${(await res.text()).slice(0, 240)}`);

    const answerSdp = await res.text();
    state.whipResource = res.headers.get('Location') || null;
    document.getElementById('whip-resource').textContent = state.whipResource || '(none)';

    await state.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

    document.getElementById('pub-state').textContent = 'published';
    document.getElementById('dot-pub').className = 'dot live';

    // Switch primary button to Stop
    setLoading(primary, false);
    primary.textContent = 'Stop';
    primary.className = 'btn stop primary-go';
    primary.disabled = false;

    document.getElementById('toolbar').classList.add('show');
    setBadge('live', '● live');
    notify('Stream published', 'success');
    startStatsPolling();
  } catch (e) {
    document.getElementById('pub-state').textContent = 'publish-error';
    document.getElementById('dot-pub').className = 'dot err';
    setBadge('error', 'error: ' + (e.message || String(e)).slice(0, 60));
    showError(e.message || String(e), [{ label: 'Dismiss', onClick: clearError }]);
    notify(e.message || String(e), 'error', { title: 'Publish failed' });
    await stop({ silent: true }).catch(() => {});
  } finally {
    state.publishing = state.pc != null;
    validateForm();
  }
}

function resetPrimary() {
  const primary = document.getElementById('btn-primary');
  setLoading(primary, false);
  primary.textContent = 'Go Live';
  primary.className = 'btn primary go primary-go';
  primary.disabled = false;
}

export async function stop({ silent = false } = {}) {
  if (state.publishing && !silent) {
    const ok = await confirmAction({
      title: 'Stop streaming?',
      body: 'This ends the live publish and disconnects all viewers.',
      confirmText: 'Stop Stream',
      destructive: true,
    });
    if (!ok) return;
  }
  stopStatsPolling();
  if (state.mediaWatchdog) { clearTimeout(state.mediaWatchdog); state.mediaWatchdog = null; }
  if (state.whipResource) {
    try {
      await fetch(state.whipResource, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + authToken() },
      });
    } catch { /* best-effort */ }
  }
  if (state.pc) { try { state.pc.close(); } catch {} state.pc = null; }
  if (state.localStream) {
    for (const t of state.localStream.getTracks()) { try { t.stop(); } catch {} }
    state.localStream = null;
  }
  document.getElementById('preview').srcObject = null;
  state.whipResource = null;
  state.paused = false;
  state.publishing = false;
  document.getElementById('pause-badge').style.display = 'none';
  document.getElementById('btn-pause').textContent = 'Pause';
  document.getElementById('btn-pause').classList.remove('primary');
  document.getElementById('whip-resource').textContent = '–';
  document.getElementById('pub-state').textContent = 'not-published';
  document.getElementById('dot-pub').className = 'dot';
  setIceUi('new');
  setConnUi('new');
  document.getElementById('toolbar').classList.remove('show');
  setChips(null);
  resetPrimary();
  setBadge('idle', 'idle');
  validateForm();

  if (!silent) {
    notify('Stream stopped', 'info');
    const stoppedArn = state.selectedArn;
    const ch = state.channels.find(c => c.arn === stoppedArn);
    if (ch && ch.recEnabled) {
      setTimeout(
        () => notify('Recording is being finalized. Check the Channels tab to retrieve it.', 'info', { duration: 7000 }),
        800,
      );
    }
  }
}

export function togglePause() {
  if (!state.localStream) return;
  state.paused = !state.paused;
  state.localStream.getTracks().forEach(t => {
    if (t.kind === 'audio') t.enabled = state.audio && !state.paused;
    else t.enabled = !state.paused;
  });
  document.getElementById('btn-pause').textContent = state.paused ? 'Resume' : 'Pause';
  document.getElementById('btn-pause').classList.toggle('primary', state.paused);
  document.getElementById('pause-badge').style.display = state.paused ? '' : 'none';
  notify(state.paused ? 'Stream paused' : 'Stream resumed', 'info');
}

// Live-swap video+audio tracks without re-negotiating. Called when the user
// flips camera↔screen while already streaming.
export async function swapSource() {
  const newStream = await captureMedia(selectedSourceKind());
  const newVideo = newStream.getVideoTracks()[0] || null;
  const newAudio = newStream.getAudioTracks()[0] || null;

  const vs = state.pc.getSenders().find(s => s.track && s.track.kind === 'video');
  if (vs && newVideo) {
    if (state.localStream) state.localStream.getVideoTracks().forEach(t => t.stop());
    await vs.replaceTrack(newVideo);
  }
  const as = state.pc.getSenders().find(s => s.track && s.track.kind === 'audio');
  if (as && newAudio) {
    if (state.localStream) state.localStream.getAudioTracks().forEach(t => t.stop());
    await as.replaceTrack(newAudio);
  }
  state.localStream = newStream;
  document.getElementById('preview').srcObject = newStream;
  document.getElementById('tracks-info').textContent =
    newStream.getTracks().map(t => `${t.kind}:${t.label || '(unlabeled)'}`).join(', ') || '(none)';
  setChips(newStream);
}

export { validateForm };
