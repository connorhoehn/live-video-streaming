// localStorage helpers shared across the SPA. Mirrors the keys used by the
// vanilla admin pages so settings carry over between the two until we retire
// the legacy implementation.

const THEME_KEY  = 'admin-theme';
const TOKEN_KEY  = 'admin-bearer';
const KEYS_KEY   = 'admin-channel-keys';
const RECENT_KEY = 'admin-channel-recent';
const MAX_RECENT = 5;

export type Theme = 'light' | 'dark';

export function getTheme(): Theme {
  const v = localStorage.getItem(THEME_KEY);
  return v === 'light' ? 'light' : 'dark';
}
export function setTheme(t: Theme): void { localStorage.setItem(THEME_KEY, t); }

// The admin token the operator pasted in. There is no default: with none
// stored the dashboard sends no bearer and shows the sign-in state
// (TokenGate). Setting or clearing it fires TOKEN_EVENT so the gate reacts.
export const TOKEN_EVENT = 'admin-bearer-change';
export function getToken(): string {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
export function hasToken(): boolean { return getToken() !== ''; }
export function setToken(t: string): void {
  localStorage.setItem(TOKEN_KEY, t);
  window.dispatchEvent(new Event(TOKEN_EVENT));
}
export function clearToken(): void {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* storage blocked */ }
  window.dispatchEvent(new Event(TOKEN_EVENT));
}
/** `{ Authorization: 'Bearer …' }` when a token is stored, otherwise `{}`. */
export function authHeaders(): Record<string, string> {
  const t = getToken();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

function loadKeys(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(KEYS_KEY) || '{}'); }
  catch { return {}; }
}
export function saveKey(arn: string, key: string): void {
  const m = loadKeys(); m[arn] = key;
  localStorage.setItem(KEYS_KEY, JSON.stringify(m));
}
export function getKey(arn: string): string | null { return loadKeys()[arn] ?? null; }
export function deleteKey(arn: string): void {
  const m = loadKeys(); delete m[arn];
  localStorage.setItem(KEYS_KEY, JSON.stringify(m));
}

export function loadRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}
export function pushRecent(arn: string): void {
  if (!arn) return;
  let r = loadRecent().filter(a => a !== arn);
  r.unshift(arn);
  r = r.slice(0, MAX_RECENT);
  localStorage.setItem(RECENT_KEY, JSON.stringify(r));
}
