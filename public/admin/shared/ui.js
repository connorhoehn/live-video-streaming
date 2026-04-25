// DOM-level UI primitives shared across studio + dashboard: theme, toast,
// loading state, error banner, confirm dialog. Each helper assumes the page
// already contains the matching IDs (see the markup in *.html).

import { esc } from './util.js';
import { getTheme, setTheme } from './storage.js';

// --- theme ---
export function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  const btn = document.getElementById('theme-toggle');
  if (btn) btn.textContent = (t === 'light') ? '☾' : '☀';
}
export function wireThemeToggle() {
  applyTheme(getTheme());
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    applyTheme(next);
  });
}

// --- toast ---
export function notify(msg, type = 'info', opts = {}) {
  const host = document.getElementById('toast-container');
  if (!host) return null;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const title = opts.title || ({ success: 'Success', error: 'Error', info: '' }[type] || '');
  el.innerHTML = `
    <div class="body">
      ${title ? `<div class="title">${esc(title)}</div>` : ''}
      <div>${esc(msg)}</div>
    </div>
    <button class="close" aria-label="Dismiss">&times;</button>`;
  const dismiss = () => { el.classList.add('fade'); setTimeout(() => el.remove(), 250); };
  el.querySelector('.close').addEventListener('click', dismiss);
  host.appendChild(el);
  if (type !== 'error') setTimeout(dismiss, opts.duration ?? 4000);
  return el;
}

// --- button loading state ---
export function setLoading(button, isLoading) {
  if (!button) return;
  if (isLoading) {
    if (!button.dataset.origText) button.dataset.origText = button.innerHTML;
    button.disabled = true;
    const label = (button.dataset.origText.replace(/<[^>]+>/g, '').trim() || 'Working');
    button.innerHTML = `<span class="spinner"></span><span>${esc(label)}</span>`;
  } else {
    if (button.dataset.origText) { button.innerHTML = button.dataset.origText; delete button.dataset.origText; }
    button.disabled = false;
  }
}

// --- persistent error banner ---
export function showError(msg, actions = []) {
  const el = document.getElementById('errors');
  if (!el) return;
  document.getElementById('err-msg').textContent = msg;
  const aw = document.getElementById('err-actions');
  aw.innerHTML = '';
  actions.forEach(a => {
    const b = document.createElement('button');
    b.className = 'btn ' + (a.primary ? 'primary' : '');
    b.textContent = a.label;
    b.addEventListener('click', a.onClick);
    aw.appendChild(b);
  });
  el.classList.remove('hidden');
}
export function clearError() {
  const el = document.getElementById('errors');
  if (!el) return;
  document.getElementById('err-msg').textContent = '';
  document.getElementById('err-actions').innerHTML = '';
  el.classList.add('hidden');
}

// --- modal confirm (returns Promise<boolean>) ---
export function confirmAction({
  title = 'Are you sure?',
  body = '',
  confirmText = 'Confirm',
  destructive = true,
} = {}) {
  return new Promise(resolve => {
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-body').textContent = body;
    const okBtn = document.getElementById('confirm-ok');
    okBtn.textContent = confirmText;
    okBtn.className = 'btn ' + (destructive ? 'danger' : 'primary');
    const bg = document.getElementById('confirm-bg');
    bg.classList.add('show');
    okBtn.focus();
    const cleanup = (val) => {
      bg.classList.remove('show');
      okBtn.removeEventListener('click', onOk);
      document.getElementById('confirm-cancel').removeEventListener('click', onCancel);
      bg.removeEventListener('click', onBg);
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBg = e => { if (e.target.id === 'confirm-bg') cleanup(false); };
    const onKey = e => {
      if (e.key === 'Escape') cleanup(false);
      else if (e.key === 'Enter') cleanup(true);
    };
    okBtn.addEventListener('click', onOk);
    document.getElementById('confirm-cancel').addEventListener('click', onCancel);
    bg.addEventListener('click', onBg);
    document.addEventListener('keydown', onKey);
  });
}
