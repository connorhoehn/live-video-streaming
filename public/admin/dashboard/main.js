// Dashboard (index.html) entrypoint — Channels, Recordings, Mesh, Metrics.
// Most primitives come from ../shared/; this file holds dashboard-specific
// state, rendering, and event wiring.

import { esc, arnEnc, shortArn, copy as copyToClipboard } from '../shared/util.js';
import {
  getToken, clearToken, getKey, saveKey, deleteKey,
} from '../shared/storage.js';
import {
  wireThemeToggle, notify, setLoading, confirmAction,
} from '../shared/ui.js';
import { api, streamKeyApi, ApiError } from '../shared/api.js';

// --- page-local helpers (depend on dashboard state) ---
function reportError(prefix, err) {
  const msg = err instanceof ApiError ? err.message : (err.message || String(err));
  notify(`${prefix}: ${msg}`, 'error');
  state.errors.push({ at: Date.now(), prefix, msg });
  if (state.errors.length > 50) state.errors.shift();
}
function setStatus(s) { document.getElementById('status-line').textContent = s; }

// copy() shows a toast — util.copy() is silent; wrap it.
async function copy(text) {
  const ok = await copyToClipboard(text);
  notify(ok ? 'Copied to clipboard' : 'Copy failed — clipboard API unavailable', ok ? 'success' : 'error');
}

// Initialize theme toggle (was inline at top before).
wireThemeToggle();


/* ============================================================================
   State (single source of truth)
   ============================================================================ */
const state = {
  channels: new Map(),     // arn -> channel
  producers: [],
  selectedArn: null,
  polling: false,
  errors: [],
  search: '',
  statusFilter: 'all',
};

function dispatchChannels(list) {
  const seen = new Set();
  list.forEach(ch => { state.channels.set(ch.arn, Object.assign(state.channels.get(ch.arn) || {}, ch, { _optimistic: false })); seen.add(ch.arn); });
  // Drop channels that the server no longer reports (unless they're optimistic)
  for (const arn of [...state.channels.keys()]) {
    if (!seen.has(arn) && !state.channels.get(arn)._optimistic) state.channels.delete(arn);
  }
}

/* ============================================================================
   Tabs
   ============================================================================ */
let currentTab = 'channels';
document.querySelectorAll('nav button').forEach(b => {
  b.addEventListener('click', () => switchTab(b.dataset.tab));
});
function switchTab(name) {
  currentTab = name;
  document.querySelectorAll('nav button').forEach(x => x.classList.toggle('active', x.dataset.tab === name));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + name));
  if (name === 'mesh') refreshMesh();
  if (name === 'recordings') { initRecordingsTab(); refreshRecordings(); }
}

/* ============================================================================
   Channels
   ============================================================================ */
function producersForArn(arn) {
  return state.producers.filter(p => p.roomId === arn);
}
function channelStatus(ch) {
  if (ch._error) return 'error';
  if (ch._optimistic) return 'pending';
  return producersForArn(ch.arn).length > 0 ? 'live' : 'idle';
}

function filteredChannels() {
  const q = state.search.trim().toLowerCase();
  const f = state.statusFilter;
  return [...state.channels.values()].filter(ch => {
    if (q) {
      const hay = `${ch.name || ''} ${ch.arn || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (f !== 'all') {
      const s = channelStatus(ch);
      if (f === 'live' && s !== 'live') return false;
      if (f === 'idle' && (s === 'live' || s === 'pending')) return false;
    }
    return true;
  });
}

async function refreshChannels(showSkeleton = false) {
  if (showSkeleton && state.channels.size === 0) renderSkeletonRows();
  state.polling = true;
  try {
    const [chs, prods] = await Promise.all([
      api('/api/channels'),
      api('/api/producers').catch(() => [])
    ]);
    dispatchChannels(chs || []);
    state.producers = prods || [];
    setStatus(`${state.channels.size} channel(s) — last poll ${new Date().toLocaleTimeString()}`);
    renderChannels();
  } catch (e) {
    setStatus('error: ' + e.message);
    if (e.status === 401) {
      clearToken(); getToken(); return refreshChannels();
    }
    reportError('Refresh failed', e);
  } finally {
    state.polling = false;
  }
}

function renderSkeletonRows() {
  const area = document.getElementById('channels-area');
  const rows = Array.from({ length: 3 }, () => `
    <tr>
      <td><div class="skeleton" style="width:80px;height:45px"></div></td>
      <td><div class="skeleton" style="width:160px;height:14px"></div><div class="skeleton" style="width:200px;height:11px;margin-top:4px"></div></td>
      <td><div class="skeleton" style="width:60px;height:14px"></div></td>
      <td><div class="skeleton" style="width:90px;height:14px"></div></td>
      <td><div class="skeleton" style="width:80px;height:14px"></div></td>
      <td><div class="skeleton" style="width:80px;height:14px"></div></td>
      <td><div class="skeleton" style="width:160px;height:22px"></div></td>
    </tr>`).join('');
  area.innerHTML = `<table class="channels-table"><thead><tr>
    <th>Preview</th><th>Name / ARN</th><th>Status</th><th>Stream Key</th>
    <th>Ingest</th><th>Playback</th><th>Actions</th>
  </tr></thead><tbody>${rows}</tbody></table>`;
}

function statusBadge(s, count) {
  if (s === 'live')    return `<span class="dot live"></span>live${count != null ? ` <span class="muted">(${count})</span>` : ''}`;
  if (s === 'error')   return `<span class="dot error"></span>error`;
  if (s === 'pending') return `<span class="dot warn"></span><span class="spinner"></span> pending`;
  return `<span class="dot idle"></span>idle`;
}

function renderChannelRow(ch, ts) {
  const prods = producersForArn(ch.arn);
  const haveKey = !!getKey(ch.arn);
  const s = channelStatus(ch);
  const optClass = ch._optimistic ? ' class="optimistic"' : '';
  return `
    <tr data-arn="${esc(ch.arn)}"${optClass}>
      <td>
        ${ch._optimistic
          ? '<div class="thumb empty">pending</div>'
          : `<img class="thumb" src="/api/channels/${arnEnc(ch.arn)}/thumbnail.jpg?t=${ts}"
                 onerror="this.style.display='none'; this.nextElementSibling.style.display='inline-block'">
             <span class="thumb empty" style="display:none">no preview</span>`}
      </td>
      <td><strong>${esc(ch.name)}</strong><br><span class="muted mono">${esc(shortArn(ch.arn))}</span></td>
      <td>${statusBadge(s, s === 'live' ? prods.length : null)}</td>
      <td>${haveKey ? `<code class="copy" data-copy="${esc(getKey(ch.arn))}">sk_&bull;&bull;&bull;${esc(getKey(ch.arn).slice(-6))}</code>` : '<span class="muted">unknown</span>'}</td>
      <td>${ch.ingestEndpoint ? `<span class="muted mono copy" data-copy="${esc(ch.ingestEndpoint)}" title="${esc(ch.ingestEndpoint)}">ingest URL</span>` : '<span class="muted">&mdash;</span>'}</td>
      <td>${ch.playbackUrl ? `<span class="muted mono copy" data-copy="${esc(ch.playbackUrl)}" title="${esc(ch.playbackUrl)}">playback URL</span>` : '<span class="muted">&mdash;</span>'}</td>
      <td>
        <div class="btn-row">
          <button class="btn" data-act="open" ${ch._optimistic ? 'disabled' : ''}>Configure</button>
          <button class="btn" data-act="rotate" ${ch._optimistic ? 'disabled' : ''}>Rotate Key</button>
          <button class="btn danger" data-act="delete">Delete</button>
        </div>
      </td>
    </tr>`;
}

function renderChannelCard(ch) {
  const prods = producersForArn(ch.arn);
  const s = channelStatus(ch);
  return `
    <div class="mobile-card" data-arn="${esc(ch.arn)}">
      <div class="row"><strong>${esc(ch.name)}</strong>${statusBadge(s, s === 'live' ? prods.length : null)}</div>
      <div class="row"><span class="label mono">${esc(shortArn(ch.arn))}</span></div>
      <div class="btn-row">
        <button class="btn" data-act="open" ${ch._optimistic ? 'disabled' : ''}>Configure</button>
        <button class="btn" data-act="rotate" ${ch._optimistic ? 'disabled' : ''}>Rotate</button>
        <button class="btn danger" data-act="delete">Delete</button>
      </div>
    </div>`;
}

function renderChannels() {
  const area = document.getElementById('channels-area');
  const total = state.channels.size;
  const list = filteredChannels();
  document.getElementById('channel-count').textContent = total === list.length
    ? `${total} channel(s)`
    : `${list.length} of ${total} channel(s)`;

  if (total === 0) {
    area.innerHTML = `
      <div class="empty-state">
        <h3>No channels yet</h3>
        <p>Click "+ New Channel" to create one and get an ingest URL + stream key.</p>
        <button class="btn primary" id="empty-cta">+ New Channel</button>
      </div>`;
    document.getElementById('empty-cta').addEventListener('click', () => {
      document.getElementById('new-channel-name').focus();
    });
    return;
  }

  if (list.length === 0) {
    area.innerHTML = `
      <div class="empty-state">
        <h3>No matches</h3>
        <p>No channels match the current search/filter.</p>
        <button class="btn" id="clear-filters">Clear filters</button>
      </div>`;
    document.getElementById('clear-filters').addEventListener('click', () => {
      state.search = ''; state.statusFilter = 'all';
      document.getElementById('search-box').value = '';
      document.getElementById('status-filter').value = 'all';
      renderChannels();
    });
    return;
  }

  const ts = Date.now();
  const rows = list.map(ch => renderChannelRow(ch, ts)).join('');
  const cards = list.map(renderChannelCard).join('');
  area.innerHTML = `
    <table class="channels-table">
      <thead><tr>
        <th>Preview</th><th>Name / ARN</th><th>Status</th><th>Stream Key</th>
        <th>Ingest</th><th>Playback</th><th>Actions</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="mobile-cards">${cards}</div>`;

  area.querySelectorAll('[data-copy]').forEach(el => el.addEventListener('click', () => copy(el.dataset.copy)));
  area.querySelectorAll('[data-arn]').forEach(container => {
    const arn = container.dataset.arn;
    container.querySelectorAll('button[data-act]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const act = btn.dataset.act;
        if (act === 'open') openChannelModal(arn);
        else if (act === 'rotate') rotateKey(arn, btn);
        else if (act === 'delete') deleteChannel(arn, btn);
      });
    });
  });
}

/* ----- New channel form validation ----- */
const newNameInput = document.getElementById('new-channel-name');
const newBtn = document.getElementById('new-channel-btn');
const newErr = document.getElementById('new-channel-error');
function validateNewChannel() {
  const v = newNameInput.value.trim();
  // Empty name is allowed (server generates one), but if non-empty enforce limits.
  if (v.length > 0 && v.length < 1) { newErr.textContent = 'Name too short'; newBtn.disabled = true; return false; }
  if (/[\s/\\]/.test(v) && v.length > 0) {
    // Don't actually block — names can contain spaces — just warn on slashes.
  }
  newErr.textContent = ''; newBtn.disabled = false; return true;
}
newNameInput.addEventListener('input', validateNewChannel);

async function createChannel() {
  if (!validateNewChannel()) return;
  const name = newNameInput.value.trim();
  const tempArn = `__pending__/${Date.now()}`;
  // Optimistic insert
  state.channels.set(tempArn, { arn: tempArn, name: name || 'new channel…', _optimistic: true });
  renderChannels();
  setLoading(newBtn, true);
  try {
    const ch = await api('/api/channels', { method: 'POST', body: { name: name || undefined } });
    state.channels.delete(tempArn);
    if (ch.streamKey) saveKey(ch.arn, ch.streamKey);
    state.channels.set(ch.arn, Object.assign({}, ch, { _optimistic: false }));
    newNameInput.value = '';
    notify(`Channel "${ch.name}" created`, 'success');
    renderChannels();
    // Refresh in background to pull fresh producer list
    refreshChannels();
  } catch (e) {
    state.channels.delete(tempArn);
    renderChannels();
    reportError('Create channel failed', e);
  } finally {
    setLoading(newBtn, false);
  }
}

async function rotateKey(arn, btn) {
  const ok = await confirmAction({
    title: 'Rotate stream key?',
    body: `Existing publishers using the old key for "${state.channels.get(arn)?.name || shortArn(arn)}" will be disconnected immediately.`,
    confirmText: 'Rotate Key',
    destructive: true,
  });
  if (!ok) return;
  setLoading(btn, true);
  try {
    const ch = await api(`/api/channels/${arnEnc(arn)}/keys/rotate`, { method: 'POST' });
    if (ch.streamKey) saveKey(arn, ch.streamKey);
    notify('Stream key rotated', 'success');
    renderChannels();
    refreshChannels();
  } catch (e) {
    reportError('Rotate failed', e);
  } finally {
    setLoading(btn, false);
  }
}

async function deleteChannel(arn, btn) {
  const ch = state.channels.get(arn);
  const ok = await confirmAction({
    title: 'Delete channel?',
    body: `"${ch?.name || shortArn(arn)}" and any active publishers will be terminated. This cannot be undone.`,
    confirmText: 'Delete',
    destructive: true,
  });
  if (!ok) return;
  // Optimistic remove
  const snapshot = ch;
  state.channels.delete(arn);
  renderChannels();
  setLoading(btn, true);
  try {
    await api(`/api/channels/${arnEnc(arn)}`, { method: 'DELETE' });
    deleteKey(arn);
    notify('Channel deleted', 'success');
  } catch (e) {
    // Rollback
    if (snapshot) state.channels.set(arn, snapshot);
    renderChannels();
    reportError('Delete failed', e);
  } finally {
    setLoading(btn, false);
  }
}

/* ============================================================================
   Channel detail modal
   ============================================================================ */
let modalArn = null;
let modalPoll = null;

async function openChannelModal(arn) {
  modalArn = arn;
  state.selectedArn = arn;
  document.getElementById('modal-bg').classList.add('show');
  document.getElementById('modal').innerHTML = `
    <button class="close" id="m-close">&times;</button>
    <h2>Loading&hellip;</h2>
    <div class="skeleton" style="width:60%;height:14px;margin-top:6px"></div>
    <div class="skeleton" style="width:80%;height:14px;margin-top:8px"></div>
    <div class="skeleton" style="width:40%;height:14px;margin-top:8px"></div>`;
  document.getElementById('m-close').addEventListener('click', closeModal);
  await renderModal();
  if (modalPoll) clearInterval(modalPoll);
  modalPoll = setInterval(renderModalLive, 2500);
}
function closeModal() {
  modalArn = null;
  state.selectedArn = null;
  if (modalPoll) { clearInterval(modalPoll); modalPoll = null; }
  document.getElementById('modal-bg').classList.remove('show');
}

function isHttpUrl(u) {
  return /^https?:\/\/\S+/i.test((u || '').trim());
}

async function renderModal() {
  if (!modalArn) return;
  const arn = modalArn;
  let ch, taps = [], recs = [];
  try {
    [ch, taps, recs] = await Promise.all([
      api(`/api/channels/${arnEnc(arn)}`),
      api(`/api/channels/${arnEnc(arn)}/taps`).catch(() => []),
      api(`/api/channels/${arnEnc(arn)}/recordings`).catch(() => [])
    ]);
  } catch (e) {
    document.getElementById('modal').innerHTML =
      `<button class="close" id="m-close">&times;</button>
       <h2>Channel</h2><p class="error-text">Failed to load: ${esc(e.message)}</p>`;
    document.getElementById('m-close').addEventListener('click', closeModal);
    return;
  }
  const prods = producersForArn(arn);
  const haveKey = !!getKey(arn);
  const rec = ch.recordingConfiguration || { enabled: false, destination: 'local' };
  const thumb = ch.thumbnailConfig || { enabled: true, intervalSeconds: 10 };
  const s3 = rec.s3 || { bucket: '', region: '' };

  document.getElementById('modal').innerHTML = `
    <button class="close" id="m-close">&times;</button>
    <h2 id="m-status-h2" data-name="${esc(ch.name)}">${esc(ch.name)} ${prods.length ? '<span class="tag green">live</span>' : '<span class="tag">idle</span>'}</h2>
    <div class="muted mono" style="margin-bottom: 8px">${esc(ch.arn)}</div>

    <h3>Stream Keys</h3>
    <div class="kv">
      <label>Current key</label>
      <div class="field-row">
        <input id="m-key" readonly value="${haveKey ? esc(getKey(arn)) : '(not cached locally — rotate to reveal)'}" />
        ${haveKey ? '<button class="btn" id="m-copy-key">Copy</button>' : ''}
        <button class="btn" id="m-rotate">Rotate</button>
      </div>
    </div>

    <h3>Webhook</h3>
    <div class="kv">
      <label>URL</label>
      <div>
        <div class="field-row">
          <input id="m-webhook" value="${esc(ch.webhookUrl || '')}" placeholder="https://example.com/hook" />
          <button class="btn primary" id="m-save-webhook" disabled>Save</button>
        </div>
        <div class="error-text" id="m-webhook-err"></div>
      </div>
    </div>

    <h3>Recording Config</h3>
    <div class="kv">
      <label>Enabled</label>
      <div><input type="checkbox" id="m-rec-enabled" ${rec.enabled ? 'checked' : ''}></div>
      <label>Destination</label>
      <select id="m-rec-dest">
        <option value="local" ${rec.destination === 'local' ? 'selected' : ''}>local</option>
        <option value="s3" ${rec.destination === 's3' ? 'selected' : ''}>s3</option>
      </select>
      <label>S3 bucket</label>
      <input id="m-rec-bucket" value="${esc(s3.bucket)}" placeholder="my-bucket" />
      <label>S3 region</label>
      <input id="m-rec-region" value="${esc(s3.region)}" placeholder="us-east-1" />
      <label></label>
      <div>
        <button class="btn primary" id="m-save-rec">Save Recording Config</button>
        <div class="error-text" id="m-rec-err"></div>
      </div>
    </div>

    <h3>Thumbnail Config</h3>
    <div class="kv">
      <label>Enabled</label>
      <div><input type="checkbox" id="m-thumb-enabled" ${thumb.enabled !== false ? 'checked' : ''}></div>
      <label>Interval (seconds)</label>
      <div class="field-row">
        <input id="m-thumb-interval" type="number" min="1" max="3600" value="${esc(thumb.intervalSeconds || 10)}" />
        <button class="btn primary" id="m-save-thumb">Save</button>
      </div>
    </div>

    <div id="m-prods-wrap">
    <h3>Live Producers (${prods.length})</h3>
    <div class="list">
      ${prods.length === 0
        ? '<div class="list-empty">No active producers on this pod yet — start publishing from the Studio page or your encoder.</div>'
        : prods.map(p => `<div class="list-item">
            <div><span class="tag green">${esc(p.kind)}</span> <code>${esc(p.id)}</code></div>
            <div class="muted">participant: ${esc(p.participantId)} · node: ${esc(p.nodeId)}</div>
          </div>`).join('')}
    </div>
    </div>

    <div id="m-taps-wrap">
    <h3>Active Taps (${taps.length})</h3>
    <div class="list">
      ${taps.length === 0
        ? '<div class="list-empty">No active taps. Add one below to forward this channel to RTP / WHIP / a webhook.</div>'
        : taps.map(t => `<div class="list-item">
            <div>
              <code>${esc(t.id || t.tapId || '')}</code>
              <span class="tag">${esc((t.destination && t.destination.type) || '?')}</span>
              <span class="muted mono">${esc((t.destination && (t.destination.target || t.destination.url)) || '')}</span>
            </div>
            <button class="btn danger" data-tap-del="${esc(t.id || t.tapId)}">Delete</button>
          </div>`).join('')}
    </div>
    </div>

    <h3>Add Tap</h3>
    <div class="kv">
      <label>Destination type</label>
      <select id="m-tap-type">
        <option value="rtp">rtp</option>
        <option value="webhook-pcm">webhook-pcm</option>
        <option value="whip">whip</option>
      </select>
      <label>Target / URL</label>
      <div>
        <div class="field-row">
          <input id="m-tap-target" placeholder="host:port  or  https://..." />
          <button class="btn primary" id="m-add-tap" disabled>Add Tap</button>
        </div>
        <div class="error-text" id="m-tap-err"></div>
      </div>
    </div>

    <div id="m-recs-wrap">
    <h3>Recordings (${recs.length})</h3>
    <div class="list">
      ${recs.length === 0
        ? '<div class="list-empty">No past recordings. Enable recording above to start capturing.</div>'
        : recs.map(r => {
            const url = r.url || r.path || r.location || '';
            const id = r.id || r.recordingId || (url.split('/').pop() || '');
            return `<div class="list-item">
              <div><code>${esc(id)}</code> <span class="muted">${esc(r.startedAt || r.createdAt || '')}</span></div>
              <div class="btn-row">
                ${url ? `<a class="btn" href="${esc(url)}" target="_blank">Open</a>` : ''}
                ${url ? `<a class="btn" href="${esc(url)}" download>Download</a>` : ''}
              </div>
            </div>`;
          }).join('')}
    </div>
    </div>
  `;

  document.getElementById('m-close').addEventListener('click', closeModal);
  if (haveKey) document.getElementById('m-copy-key').addEventListener('click', () => copy(getKey(arn)));

  document.getElementById('m-rotate').addEventListener('click', e => rotateKey(arn, e.currentTarget).then(() => renderModal()));

  /* webhook validation */
  const webhookInput = document.getElementById('m-webhook');
  const webhookBtn = document.getElementById('m-save-webhook');
  const webhookErr = document.getElementById('m-webhook-err');
  function validateWebhook() {
    const v = webhookInput.value.trim();
    if (v.length === 0) { webhookErr.textContent = ''; webhookInput.classList.remove('invalid'); webhookBtn.disabled = false; return true; }
    if (!isHttpUrl(v)) { webhookErr.textContent = 'Must be http(s):// URL'; webhookInput.classList.add('invalid'); webhookBtn.disabled = true; return false; }
    webhookErr.textContent = ''; webhookInput.classList.remove('invalid'); webhookBtn.disabled = false; return true;
  }
  webhookInput.addEventListener('input', validateWebhook);
  validateWebhook();

  webhookBtn.addEventListener('click', async (e) => {
    if (!validateWebhook()) return;
    const btn = e.currentTarget;
    setLoading(btn, true);
    try {
      await streamKeyApi(arn, `/api/channels/${arnEnc(arn)}/webhook`, {
        method: 'PUT', body: { url: webhookInput.value.trim() }
      });
      notify('Webhook saved', 'success');
    } catch (err) { reportError('Save webhook', err); }
    finally { setLoading(btn, false); }
  });

  document.getElementById('m-save-rec').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const dest = document.getElementById('m-rec-dest').value;
    const recErr = document.getElementById('m-rec-err');
    recErr.textContent = '';
    const body = {
      enabled: document.getElementById('m-rec-enabled').checked,
      destination: dest
    };
    if (dest === 's3') {
      const bucket = document.getElementById('m-rec-bucket').value.trim();
      const region = document.getElementById('m-rec-region').value.trim();
      if (!bucket || !region) { recErr.textContent = 'S3 destination requires bucket and region'; return; }
      body.s3 = { bucket, region };
    }
    setLoading(btn, true);
    try {
      await streamKeyApi(arn, `/api/channels/${arnEnc(arn)}/recording-config`, {
        method: 'PUT', body
      });
      notify('Recording config saved', 'success');
    } catch (err) { reportError('Save recording config', err); }
    finally { setLoading(btn, false); }
  });

  document.getElementById('m-save-thumb').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const interval = parseInt(document.getElementById('m-thumb-interval').value, 10) || 10;
    setLoading(btn, true);
    try {
      await streamKeyApi(arn, `/api/channels/${arnEnc(arn)}/thumbnail-config`, {
        method: 'PUT',
        body: { enabled: document.getElementById('m-thumb-enabled').checked, intervalSeconds: interval }
      });
      notify('Thumbnail config saved', 'success');
    } catch (err) { reportError('Save thumbnail', err); }
    finally { setLoading(btn, false); }
  });

  /* tap form validation */
  const tapInput = document.getElementById('m-tap-target');
  const tapBtn = document.getElementById('m-add-tap');
  const tapType = document.getElementById('m-tap-type');
  const tapErr = document.getElementById('m-tap-err');
  function validateTap() {
    const v = tapInput.value.trim();
    if (!v) { tapErr.textContent = ''; tapInput.classList.remove('invalid'); tapBtn.disabled = true; return false; }
    if ((tapType.value === 'webhook-pcm' || tapType.value === 'whip') && !isHttpUrl(v)) {
      tapErr.textContent = 'webhook-pcm / whip require http(s):// URL';
      tapInput.classList.add('invalid'); tapBtn.disabled = true; return false;
    }
    if (tapType.value === 'rtp' && !/^[\w.-]+:\d+$/.test(v)) {
      tapErr.textContent = 'rtp requires host:port';
      tapInput.classList.add('invalid'); tapBtn.disabled = true; return false;
    }
    tapErr.textContent = ''; tapInput.classList.remove('invalid'); tapBtn.disabled = false; return true;
  }
  tapInput.addEventListener('input', validateTap);
  tapType.addEventListener('change', validateTap);

  tapBtn.addEventListener('click', async () => {
    if (!validateTap()) return;
    const type = tapType.value;
    const target = tapInput.value.trim();
    const dest = (type === 'webhook-pcm' || type === 'whip') ? { type, url: target } : { type, target };
    setLoading(tapBtn, true);
    try {
      await streamKeyApi(arn, `/api/channels/${arnEnc(arn)}/taps`, {
        method: 'POST', body: { destination: dest }
      });
      tapInput.value = '';
      tapBtn.disabled = true;
      notify('Tap created', 'success');
      renderModal();
    } catch (err) { reportError('Add tap', err); }
    finally { setLoading(tapBtn, false); }
  });

  bindTapDeleteButtons(arn);
}

function bindTapDeleteButtons(arn) {
  document.querySelectorAll('[data-tap-del]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const ok = await confirmAction({
        title: 'Delete tap?',
        body: 'This stops forwarding to the destination immediately.',
        confirmText: 'Delete Tap',
        destructive: true,
      });
      if (!ok) return;
      setLoading(btn, true);
      try {
        await streamKeyApi(arn, `/api/channels/${arnEnc(arn)}/taps/${encodeURIComponent(btn.dataset.tapDel)}`, {
          method: 'DELETE'
        });
        notify('Tap deleted', 'success');
        renderModal();
      } catch (err) { reportError('Delete tap', err); }
      finally { setLoading(btn, false); }
    });
  });
}

async function renderModalLive() {
  if (!modalArn) return;
  if (!document.getElementById('m-prods-wrap')) return;
  const arn = modalArn;
  const prods = producersForArn(arn);

  const h2 = document.getElementById('m-status-h2');
  if (h2) h2.innerHTML = `${esc(h2.dataset.name)} ${prods.length ? '<span class="tag green">live</span>' : '<span class="tag">idle</span>'}`;

  document.getElementById('m-prods-wrap').innerHTML = `
    <h3>Live Producers (${prods.length})</h3>
    <div class="list">
      ${prods.length === 0
        ? '<div class="list-empty">No active producers on this pod yet — start publishing from the Studio page or your encoder.</div>'
        : prods.map(p => `<div class="list-item">
            <div><span class="tag green">${esc(p.kind)}</span> <code>${esc(p.id)}</code></div>
            <div class="muted">participant: ${esc(p.participantId)} · node: ${esc(p.nodeId)}</div>
          </div>`).join('')}
    </div>`;

  let taps = [], recs = [];
  try {
    [taps, recs] = await Promise.all([
      api(`/api/channels/${arnEnc(arn)}/taps`).catch(() => []),
      api(`/api/channels/${arnEnc(arn)}/recordings`).catch(() => [])
    ]);
  } catch (_) { return; }

  const tapsWrap = document.getElementById('m-taps-wrap');
  if (tapsWrap) {
    tapsWrap.innerHTML = `
      <h3>Active Taps (${taps.length})</h3>
      <div class="list">
        ${taps.length === 0
          ? '<div class="list-empty">No active taps. Add one below to forward this channel to RTP / WHIP / a webhook.</div>'
          : taps.map(t => `<div class="list-item">
              <div>
                <code>${esc(t.id || t.tapId || '')}</code>
                <span class="tag">${esc((t.destination && t.destination.type) || '?')}</span>
                <span class="muted mono">${esc((t.destination && (t.destination.target || t.destination.url)) || '')}</span>
              </div>
              <button class="btn danger" data-tap-del="${esc(t.id || t.tapId)}">Delete</button>
            </div>`).join('')}
      </div>`;
    bindTapDeleteButtons(arn);
  }

  const recsWrap = document.getElementById('m-recs-wrap');
  if (recsWrap) {
    recsWrap.innerHTML = `
      <h3>Recordings (${recs.length})</h3>
      <div class="list">
        ${recs.length === 0
          ? '<div class="list-empty">No past recordings. Enable recording above to start capturing.</div>'
          : recs.map(r => {
              const url = r.url || r.path || r.location || '';
              const id = r.id || r.recordingId || (url.split('/').pop() || '');
              return `<div class="list-item">
                <div><code>${esc(id)}</code> <span class="muted">${esc(r.startedAt || r.createdAt || '')}</span></div>
                <div class="btn-row">
                  ${url ? `<a class="btn" href="${esc(url)}" target="_blank">Open</a>` : ''}
                  ${url ? `<a class="btn" href="${esc(url)}" download>Download</a>` : ''}
                </div>
              </div>`;
            }).join('')}
      </div>`;
  }
}

document.getElementById('modal-bg').addEventListener('click', e => {
  if (e.target.id === 'modal-bg') closeModal();
});

/* ============================================================================
   Mesh tab
   ============================================================================ */
async function refreshMesh() {
  const area = document.getElementById('mesh-area');
  let nodes = [];
  try { nodes = await api('/api/nodes'); }
  catch (e) {
    area.innerHTML = `<div class="empty-state"><h3>Discovery failed</h3><p>${esc(e.message)}</p></div>`;
    return;
  }
  if (!nodes.length) {
    area.innerHTML = '<div class="empty-state"><h3>No SFU nodes discovered</h3><p>Cluster may still be starting up.</p></div>';
    return;
  }
  const cards = await Promise.all(nodes.map(async n => {
    const id = n.id || n.nodeId || 'unknown';
    const host = n.host || n.address || 'unknown';
    const port = n.port || 3001;
    // Pod IPs aren't browser-reachable. Always proxy via the SFU we're
    // already connected to (which has Redis + can reach all peer pods).
    const base = `/api/proxy/${encodeURIComponent(id)}`;
    let health = null, pipes = null;
    try {
      const [h, p] = await Promise.all([
        fetch(base + '/api/health').then(r => r.ok ? r.json() : null).catch(() => null),
        fetch(base + '/api/mesh/pipe/producers').then(r => r.ok ? r.json() : null).catch(() => null)
      ]);
      health = h; pipes = p;
    } catch (_) {}
    const t = (health && health.transports) || {};
    const pipeCount = Array.isArray(pipes) ? pipes.length : (pipes && pipes.producers ? pipes.producers.length : 0);
    return `<div class="card">
      <h4>${esc(id)} <span class="tag ${health ? 'green' : 'yellow'}">${health ? 'up' : 'unreachable'}</span></h4>
      <div class="muted mono" style="margin-bottom:6px">${esc(host)}:${esc(port)}</div>
      <div class="stat"><span>producers</span><span>${esc(t.producers ?? '\u2013')}</span></div>
      <div class="stat"><span>consumers</span><span>${esc(t.consumers ?? '\u2013')}</span></div>
      <div class="stat"><span>transports</span><span>${esc(t.transports ?? '\u2013')}</span></div>
      <div class="stat"><span>pipe producers</span><span>${esc(pipeCount)}</span></div>
      <div class="stat"><span>cpu</span><span>${esc(health ? health.cpu : '\u2013')}</span></div>
      <div class="stat"><span>memory</span><span>${esc(health ? health.memory : '\u2013')}</span></div>
    </div>`;
  }));
  area.innerHTML = cards.join('');
}

/* ============================================================================
   Cleanup (Nodes tab)
   ============================================================================ */
function formatCleanupReport(data) {
  const lines = [];
  if (data.stale_nodes) {
    lines.push(`Stale nodes  → ${data.stale_nodes.removed.length} removable`);
    for (const n of data.stale_nodes.removed) lines.push(`  - ${n.nodeId}  (${Math.round(n.ageSec)}s old)`);
    lines.push(`Kept          → ${data.stale_nodes.kept.length}`);
  }
  if (data.nodes) {
    lines.push(`Nodes pruned → ${data.nodes.removed.length}`);
    for (const n of data.nodes.removed) lines.push(`  - ${n.nodeId}`);
  }
  if (data.orphan_recordings || data.recordings) {
    const r = data.orphan_recordings || data.recordings.removed;
    lines.push(`Orphaned recordings → ${r.length}`);
    for (const o of r) lines.push(`  - ${o.arn || ''} / ${o.recordingId || ''}`);
  }
  return lines.join('\n') || '(nothing to clean up)';
}
async function showCleanupReport(data) {
  const el = document.getElementById('cleanup-report');
  el.textContent = formatCleanupReport(data);
  el.style.display = '';
}
document.getElementById('cleanup-dry-btn')?.addEventListener('click', async (e) => {
  setLoading(e.target, true);
  try {
    const data = await api('/api/admin/cleanup/dry-run');
    showCleanupReport(data);
    notify('Preview done — nothing changed.', 'info');
  } catch (err) { reportError('Cleanup preview', err); }
  finally { setLoading(e.target, false); }
});
document.getElementById('cleanup-prune-btn')?.addEventListener('click', async (e) => {
  const ok = await confirmAction({
    title: 'Prune stale state?',
    body: 'Removes stale node entries + recording metadata whose MP4 files no longer exist on disk. Safe to run repeatedly.',
    confirmText: 'Prune',
    destructive: true,
  });
  if (!ok) return;
  setLoading(e.target, true);
  try {
    const data = await api('/api/admin/cleanup/all', { method: 'POST' });
    showCleanupReport(data);
    notify('Cleanup complete.', 'success');
    refreshMesh();
  } catch (err) { reportError('Cleanup', err); }
  finally { setLoading(e.target, false); }
});

/* ============================================================================
   Search & filter
   ============================================================================ */
const searchBox = document.getElementById('search-box');
searchBox.addEventListener('input', () => { state.search = searchBox.value; renderChannels(); });
const statusFilter = document.getElementById('status-filter');
statusFilter.addEventListener('change', () => { state.statusFilter = statusFilter.value; renderChannels(); });

/* ============================================================================
   Keyboard shortcuts
   ============================================================================ */
let chord = null;
function isTyping(e) {
  const tag = (e.target.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
}
document.addEventListener('keydown', e => {
  // Esc closes any open modal
  if (e.key === 'Escape') {
    if (document.getElementById('modal-bg').classList.contains('show')) { closeModal(); return; }
    if (document.getElementById('shortcuts-bg').classList.contains('show')) { document.getElementById('shortcuts-bg').classList.remove('show'); return; }
    if (document.activeElement === searchBox) { searchBox.value = ''; state.search = ''; searchBox.blur(); renderChannels(); return; }
  }
  if (isTyping(e)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (chord === 'g') {
    chord = null;
    if (e.key === 'c') { switchTab('channels'); return; }
    if (e.key === 'r') { switchTab('recordings'); return; }
    if (e.key === 'n') { switchTab('mesh'); return; }
    return;
  }
  switch (e.key) {
    case '?': document.getElementById('shortcuts-bg').classList.add('show'); break;
    case '/': e.preventDefault(); searchBox.focus(); searchBox.select(); break;
    case 'n': e.preventDefault(); switchTab('channels'); newNameInput.focus(); break;
    case 't': document.getElementById('theme-toggle').click(); break;
    case 'g': chord = 'g'; setTimeout(() => { chord = null; }, 1200); break;
  }
});

document.getElementById('help-btn').addEventListener('click', () => document.getElementById('shortcuts-bg').classList.add('show'));
document.getElementById('shortcuts-close').addEventListener('click', () => document.getElementById('shortcuts-bg').classList.remove('show'));
document.getElementById('shortcuts-bg').addEventListener('click', e => { if (e.target.id === 'shortcuts-bg') e.currentTarget.classList.remove('show'); });

/* ============================================================================
   Recordings tab
   ============================================================================ */
function initRecordingsTab() {
  const sel = document.getElementById('rec-channel-sel');
  const current = sel.value;
  sel.innerHTML = '<option value="">— select a channel —</option>' +
    [...state.channels.values()].map(ch =>
      `<option value="${esc(ch.arn)}"${ch.arn === current ? ' selected' : ''}>${esc(ch.name || shortArn(ch.arn))}</option>`
    ).join('');
}

async function refreshRecordings() {
  const sel = document.getElementById('rec-channel-sel');
  const arn = sel.value;
  const area = document.getElementById('rec-area');
  const status = document.getElementById('rec-status');
  if (!arn) {
    area.innerHTML = '<div class="empty-state"><h3>Select a channel</h3><p>Choose a channel above to view its recordings.</p></div>';
    status.textContent = '';
    return;
  }
  status.textContent = 'loading…';
  try {
    const recs = await api(`/api/channels/${arnEnc(arn)}/recordings`);
    if (!recs || recs.length === 0) {
      area.innerHTML = '<div class="empty-state"><h3>No recordings</h3><p>Enable recording in the channel\'s configuration and start publishing to create recordings.</p></div>';
      status.textContent = '0 recordings';
      return;
    }
    status.textContent = `${recs.length} recording(s)`;
    const rows = recs.slice().reverse().map(r => {
      const dur = r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '–';
      const size = r.sizeBytes != null ? fmtBytes(r.sizeBytes) : '–';
      const segs = r.segments || [];
      const segLinks = segs.map((s, i) =>
        `<a class="btn" href="${esc(s.url)}" target="_blank" download>Seg ${i + 1}${s.size != null ? ' (' + fmtBytes(s.size) + ')' : ''}</a>`
      ).join('');
      return `<tr>
        <td><code class="mono">${esc((r.recordingId || '').slice(0, 28))}</code></td>
        <td class="muted">${esc(r.startedAt ? new Date(r.startedAt).toLocaleString() : '–')}</td>
        <td>${esc(dur)}</td>
        <td>${esc(size)}</td>
        <td><span class="tag">${esc(r.destination || 'local')}</span></td>
        <td><div class="btn-row" style="flex-wrap:wrap;gap:4px">${segLinks || '<span class="muted">–</span>'}</div></td>
      </tr>`;
    }).join('');
    area.innerHTML = `<table>
      <thead><tr>
        <th>Recording ID</th><th>Started</th><th>Duration</th><th>Size</th><th>Destination</th><th>Segments</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  } catch (e) {
    area.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${esc(e.message)}</p></div>`;
    status.textContent = 'error';
    reportError('Load recordings', e);
  }
}

function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / (1024 * 1024)).toFixed(1) + ' MB';
}

/* ============================================================================
   Nodes / Mesh — management panel
   ============================================================================ */
function initNodeManagement() {
  const replicasInput = document.getElementById('scale-replicas');
  const scaleCmd = document.getElementById('scale-cmd');
  const scaleCopyBtn = document.getElementById('scale-copy-btn');
  function updateScaleCmd() {
    const n = Math.max(1, parseInt(replicasInput.value, 10) || 1);
    scaleCmd.textContent = `kubectl -n live-streaming scale statefulset/sfu --replicas=${n}`;
  }
  replicasInput.addEventListener('input', updateScaleCmd);
  scaleCopyBtn.addEventListener('click', () => copy(scaleCmd.textContent));
  updateScaleCmd();

  const regBtn = document.getElementById('node-reg-btn');
  const detectBtn = document.getElementById('node-detect-btn');
  const regIdInput = document.getElementById('node-reg-id');
  const portInput = document.getElementById('node-reg-port');
  const regErr = document.getElementById('node-reg-err');

  async function detectPort() {
    const nodeId = regIdInput.value.trim();
    regErr.textContent = '';
    if (!nodeId) { regErr.textContent = 'Enter a node ID first'; return; }
    setLoading(detectBtn, true);
    try {
      // First check if the node is already in the active list
      const nodes = await api('/api/nodes').catch(() => []);
      const existing = nodes.find(n => (n.id || n.nodeId) === nodeId);
      if (existing && existing.port) {
        portInput.value = existing.port;
        notify(`Port ${existing.port} found in registry`, 'success');
        return;
      }
      // Fall back to backend probe
      const result = await api(`/api/nodes/probe?nodeId=${encodeURIComponent(nodeId)}`);
      portInput.value = result.port;
      notify(`Port ${result.port} detected (${result.source})`, 'success');
    } catch (e) {
      if (e.status === 404) {
        regErr.textContent = 'No port detected — enter manually';
        portInput.removeAttribute('readonly');
        portInput.focus();
      } else {
        reportError('Port detection', e);
      }
    } finally {
      setLoading(detectBtn, false);
    }
  }

  detectBtn.addEventListener('click', detectPort);

  // Auto-detect when node ID field loses focus
  regIdInput.addEventListener('blur', () => {
    if (regIdInput.value.trim() && !portInput.value) detectPort();
  });

  regBtn.addEventListener('click', async () => {
    const nodeId = regIdInput.value.trim();
    const port = parseInt(portInput.value, 10);
    regErr.textContent = '';
    if (!nodeId) { regErr.textContent = 'Node ID required'; return; }
    if (!port) { regErr.textContent = 'Click Detect to find the port first'; return; }
    setLoading(regBtn, true);
    try {
      await api('/api/register-sfu', { method: 'POST', body: { nodeId, port, capabilities: {} } });
      notify(`Node "${nodeId}" registered on port ${port}`, 'success');
      regIdInput.value = '';
      portInput.value = '';
      portInput.setAttribute('readonly', '');
      setTimeout(refreshMesh, 500);
    } catch (e) {
      reportError('Register node', e);
    } finally {
      setLoading(regBtn, false);
    }
  });
}

/* ============================================================================
   Bootstrap
   ============================================================================ */
document.getElementById('new-channel-btn').addEventListener('click', createChannel);
newNameInput.addEventListener('keydown', e => { if (e.key === 'Enter') createChannel(); });

window.addEventListener('error', e => reportError('Uncaught error', e.error || new Error(e.message)));
window.addEventListener('unhandledrejection', e => reportError('Unhandled promise rejection', e.reason || new Error(String(e.reason))));

document.getElementById('rec-channel-sel').addEventListener('change', refreshRecordings);
document.getElementById('rec-refresh-btn').addEventListener('click', refreshRecordings);
initNodeManagement();

getToken();
refreshChannels(true);
setInterval(() => { if (currentTab === 'channels') refreshChannels(); }, 5000);
setInterval(() => { if (currentTab === 'mesh') refreshMesh(); }, 3000);
setInterval(() => { if (currentTab === 'recordings') refreshRecordings(); }, 10000);
