// Browser-local auth + channel state. Keys namespaced so studio/dashboard share.

const THEME_KEY  = 'admin-theme';
const TOKEN_KEY  = 'admin-bearer';
const KEYS_KEY   = 'admin-channel-keys';
const RECENT_KEY = 'admin-channel-recent';
const MAX_RECENT = 5;

// --- theme ---
export function getTheme()  { return localStorage.getItem(THEME_KEY) || 'dark'; }
export function setTheme(t) { localStorage.setItem(THEME_KEY, t); }

// --- admin bearer token (falls back to "admin" in dev) ---
export function getToken()   { return localStorage.getItem(TOKEN_KEY) || 'admin'; }
export function setToken(t)  { localStorage.setItem(TOKEN_KEY, t); }
export function clearToken() { localStorage.removeItem(TOKEN_KEY); }

// --- per-channel stream keys (so the Studio can publish without the admin token) ---
function _loadKeys() {
  try { return JSON.parse(localStorage.getItem(KEYS_KEY) || '{}'); }
  catch { return {}; }
}
export function saveKey(arn, key) {
  const m = _loadKeys(); m[arn] = key;
  localStorage.setItem(KEYS_KEY, JSON.stringify(m));
}
export function getKey(arn) { return _loadKeys()[arn] || null; }
export function deleteKey(arn) {
  const m = _loadKeys(); delete m[arn];
  localStorage.setItem(KEYS_KEY, JSON.stringify(m));
}

// --- recently-used channels (for the studio's top-of-list suggestions) ---
export function loadRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); }
  catch { return []; }
}
export function pushRecent(arn) {
  if (!arn) return;
  let r = loadRecent().filter(a => a !== arn);
  r.unshift(arn);
  r = r.slice(0, MAX_RECENT);
  localStorage.setItem(RECENT_KEY, JSON.stringify(r));
}
