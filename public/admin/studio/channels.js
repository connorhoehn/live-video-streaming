// Channel picker: loads /api/channels, renders a searchable combobox, and
// tracks the selection on `state.selectedArn`. Exposes `loadChannels` for
// bootstrap and `wireCombobox` to attach DOM listeners once.

import { state } from './state.js';
import { updateRecChip } from './badges.js';
import { esc, arnTail } from '../shared/util.js';
import { getToken, clearToken, loadRecent } from '../shared/storage.js';
import { notify } from '../shared/ui.js';

let cbInput;
let cbMenu;
let activeIdx = -1;
let onSelectionChanged = () => {};

export function wireCombobox({ onChange } = {}) {
  cbInput = document.getElementById('channel-input');
  cbMenu  = document.getElementById('channel-menu');
  if (onChange) onSelectionChanged = onChange;

  cbInput.addEventListener('focus', openMenu);
  cbInput.addEventListener('input', () => { renderMenu(cbInput.value); cbMenu.classList.add('show'); });
  cbInput.addEventListener('keydown', onKeydown);
  cbInput.addEventListener('blur', () => {
    const ch = state.channels.find(c => c.arn === state.selectedArn);
    if (ch && cbInput.value !== ch.name) cbInput.value = ch.name;
  });
  document.addEventListener('mousedown', e => {
    if (!document.getElementById('channel-combo').contains(e.target)) closeMenu();
  });
}

export async function loadChannels() {
  cbInput.placeholder = 'Loading channels…';
  try {
    const r = await fetch('/api/channels', { headers: { Authorization: 'Bearer ' + getToken() } });
    if (!r.ok) {
      if (r.status === 401) { clearToken(); return loadChannels(); }
      throw new Error(`${r.status}: ${(await r.text()).slice(0, 200)}`);
    }
    const chs = await r.json();
    state.channels = chs.map(c => ({
      arn: c.arn,
      name: c.name || c.arn.split('/').pop(),
      recEnabled: !!(c.recordingConfiguration && c.recordingConfiguration.enabled),
    }));
    if (!state.channels.length) {
      cbInput.placeholder = '(no channels — create one in Channels tab)';
      return;
    }
    cbInput.placeholder = 'Search channels…';
    // Pre-select most-recent if available
    const recent = loadRecent();
    const auto = recent.find(arn => state.channels.some(c => c.arn === arn));
    if (auto) selectChannel(auto);
  } catch (e) {
    cbInput.placeholder = `(failed to load: ${e.message})`;
    notify(`Failed to load channels: ${e.message}`, 'error');
  }
}

export function selectChannel(arn) {
  state.selectedArn = arn;
  const ch = state.channels.find(c => c.arn === arn);
  cbInput.value = ch ? ch.name : '';
  cbInput.dataset.arn = arn;
  closeMenu();
  updateRecChip();
  onSelectionChanged(arn);
}

// --- internals ---

function openMenu()  { renderMenu(cbInput.value); cbMenu.classList.add('show'); }
function closeMenu() { cbMenu.classList.remove('show'); activeIdx = -1; }

function itemHtml(c, idx) {
  return `<div class="combobox-item" role="option" data-arn="${esc(c.arn)}" data-idx="${idx}">
    <div class="name">${esc(c.name)}</div>
    <div class="arn">${esc(arnTail(c.arn))}</div>
  </div>`;
}

function renderMenu(filter = '') {
  const q = filter.trim().toLowerCase();
  const recentArns = loadRecent();

  const recents = !q
    ? recentArns.map(arn => state.channels.find(c => c.arn === arn)).filter(Boolean)
    : [];

  const matches = state.channels.filter(c => {
    if (!q) return !recents.some(r => r.arn === c.arn);
    return c.name.toLowerCase().includes(q) || c.arn.toLowerCase().includes(q);
  });

  let html = '';
  if (recents.length) {
    html += '<div class="group-label">Recent</div>';
    html += recents.map((c, i) => itemHtml(c, i)).join('');
  }
  if (matches.length) {
    if (recents.length) html += '<div class="group-label">All channels</div>';
    html += matches.map((c, i) => itemHtml(c, i + recents.length)).join('');
  }
  if (!recents.length && !matches.length) {
    html = '<div class="combobox-empty">No matches.</div>';
  }
  cbMenu.innerHTML = html;
  cbMenu.style.maxHeight = '320px';

  cbMenu.querySelectorAll('.combobox-item').forEach(el => {
    el.addEventListener('mousedown', e => {
      e.preventDefault(); // keep focus on input
      selectChannel(el.dataset.arn);
    });
    el.addEventListener('mouseenter', () => {
      cbMenu.querySelectorAll('.combobox-item').forEach(x => x.classList.remove('active'));
      el.classList.add('active');
      activeIdx = parseInt(el.dataset.idx, 10);
    });
  });
  activeIdx = -1;
}

function onKeydown(e) {
  const items = cbMenu.querySelectorAll('.combobox-item');
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    activeIdx = Math.min(items.length - 1, activeIdx + 1);
    updateActive(items);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    activeIdx = Math.max(0, activeIdx - 1);
    updateActive(items);
  } else if (e.key === 'Enter') {
    if (activeIdx >= 0 && items[activeIdx]) {
      e.preventDefault();
      selectChannel(items[activeIdx].dataset.arn);
    }
  } else if (e.key === 'Escape') {
    closeMenu();
    cbInput.blur();
  }
}

function updateActive(items) {
  items.forEach((x, i) => x.classList.toggle('active', i === activeIdx));
  if (items[activeIdx]) items[activeIdx].scrollIntoView({ block: 'nearest' });
}
