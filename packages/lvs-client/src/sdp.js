/**
 * Resolve `https?://` or `wss?://` to the matching HTTP origin (no path).
 * Throws on invalid input.
 */
export function normalizeHttpOrigin(endpoint) {
  if (!endpoint || typeof endpoint !== 'string') {
    throw new Error('endpoint must be a non-empty string URL');
  }
  let u;
  try {
    u = new URL(endpoint);
  } catch (_e) {
    throw new Error(`endpoint is not a valid URL: ${endpoint}`);
  }
  if (u.protocol === 'ws:') u.protocol = 'http:';
  if (u.protocol === 'wss:') u.protocol = 'https:';
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`endpoint protocol must be http(s)/ws(s); got ${u.protocol}`);
  }
  return `${u.protocol}//${u.host}`;
}

/**
 * Convert an http(s):// origin to its ws(s):// counterpart.
 */
export function httpToWs(httpOrigin) {
  return httpOrigin.replace(/^http(s?):\/\//, 'ws$1://');
}

/**
 * Resolve a relative resource URL (returned in the WHIP/WHEP Location header)
 * against the configured cluster origin. Absolute URLs pass through.
 */
export function resolveResourceUrl(location, base) {
  if (!location) return null;
  if (/^https?:\/\//i.test(location)) return location;
  return new URL(location, base).toString();
}

/**
 * Wait until ICE gathering completes on a peer connection, or resolve
 * immediately if already complete. Tests for `iceGatheringState === 'complete'`
 * and falls back to a one-shot listener with a hard timeout (default 4s).
 */
export function waitForIceGather(pc, timeoutMs = 4000) {
  if (!pc || typeof pc.addEventListener !== 'function') return Promise.resolve();
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      try { pc.removeEventListener('icegatheringstatechange', onChange); } catch (_e) { /* */ }
      if (timer) clearTimeout(timer);
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete' && !settled) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onChange);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve();
      }
    }, timeoutMs);
  });
}
