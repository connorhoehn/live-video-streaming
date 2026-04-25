// getStats() polling → bitrate label + network-quality overlay + REC badge
// update. Swallows errors because stats can transiently fail during
// re-negotiation.

import { state } from './state.js';
import { setBadge } from './badges.js';

const POLL_MS = 1000;

export function startStatsPolling() {
  stopStatsPolling();
  document.getElementById('stats-overlay').classList.add('show');
  document.getElementById('netq-overlay').classList.add('show');
  state.lastStats = { bytes: 0, packets: 0, lost: 0, ts: 0 };
  state.statsTimer = setInterval(pollStats, POLL_MS);
}

export function stopStatsPolling() {
  if (state.statsTimer) { clearInterval(state.statsTimer); state.statsTimer = null; }
  document.getElementById('stats-overlay').classList.remove('show');
  document.getElementById('netq-overlay').classList.remove('show');
  state.lastBitrateLabel = '';
}

async function pollStats() {
  if (!state.pc) return;
  try {
    const stats = await state.pc.getStats();
    let bytes = 0, packets = 0, lost = 0, fps = null;
    stats.forEach(r => {
      if (r.type === 'outbound-rtp' && !r.isRemote) {
        bytes   += r.bytesSent   || 0;
        packets += r.packetsSent || 0;
        if (r.framesPerSecond != null && fps == null) fps = r.framesPerSecond;
      }
      if (r.type === 'remote-inbound-rtp') {
        lost += r.packetsLost || 0;
      }
    });

    const now  = performance.now();
    const last = state.lastStats;
    let bitrateBps = 0;
    let lossPct    = 0;
    if (last.ts > 0) {
      const dt = (now - last.ts) / 1000;
      bitrateBps = Math.max(0, ((bytes - last.bytes) * 8) / dt);
      const dPackets = Math.max(1, packets - last.packets);
      const dLost    = Math.max(0, lost - last.lost);
      lossPct = (dLost / (dPackets + dLost)) * 100;
    }
    state.lastStats = { bytes, packets, lost, ts: now };

    const bitrateLabel = bitrateBps >= 1_000_000
      ? `${(bitrateBps / 1_000_000).toFixed(2)} Mbps`
      : `${(bitrateBps / 1000).toFixed(0)} kbps`;
    const fpsLabel  = fps != null ? ` · ${Math.round(fps)} fps` : '';
    const lossLabel = ` · loss ${lossPct.toFixed(1)}%`;

    document.getElementById('stats-text').textContent = `${bitrateLabel}${fpsLabel}${lossLabel}`;
    document.getElementById('stats-extra').textContent =
      `bytes: ${bytes.toLocaleString()} · packets: ${packets.toLocaleString()} · lost: ${lost}`;

    state.lastBitrateLabel = bitrateLabel;
    if (state.uiPhase === 'live') setBadge('live', '● live', bitrateLabel);

    renderNetQuality(bitrateBps, lossPct);
  } catch (_) { /* transient getStats failure during renegotiate — ignore */ }
}

function renderNetQuality(bitrateBps, lossPct) {
  const overlay = document.getElementById('netq-overlay');
  const label   = document.getElementById('netq-label');
  overlay.className = 'netq-overlay show';
  if (bitrateBps === 0 && state.pc.connectionState === 'connected') {
    overlay.classList.add('netq', 'dead');   label.textContent = 'no data';
  } else if (lossPct < 2) {
    overlay.classList.add('netq', 'good');   label.textContent = 'good';
  } else if (lossPct < 5) {
    overlay.classList.add('netq', 'medium'); label.textContent = 'fair';
  } else {
    overlay.classList.add('netq', 'poor');   label.textContent = 'poor';
  }
}
