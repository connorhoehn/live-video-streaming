// Browser-side SFU endpoint discovery & load-balancing (Phase 3).
//
// getEndpoints() — GET /api/endpoints → array of { nodeId, url, connections, cpu, healthy, self }
// pickEndpoint() — returns the least-loaded healthy entry (preferring self on tie)
// whipUrl(arn)   — `${pickedUrl}/api/channels/<arn>/whip`
//
// All helpers fall back to the same-origin path if the endpoint list is
// empty or the fetch fails — so single-pod dev + the current hardcoded
// behaviour keep working.

import { arnEnc } from './util.js';

let _cache = { fetchedAt: 0, list: null };
const CACHE_MS = 5000;

export async function getEndpoints({ force = false } = {}) {
  const now = Date.now();
  if (!force && _cache.list && now - _cache.fetchedAt < CACHE_MS) return _cache.list;
  try {
    const res = await fetch('/api/endpoints', { headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    if (Array.isArray(list) && list.length > 0) {
      _cache = { fetchedAt: now, list };
      return list;
    }
  } catch (e) {
    // swallow — fall through to single-origin fallback
  }
  const fallback = [{
    nodeId: 'self',
    url: window.location.origin,
    connections: 0,
    cpu: 0,
    healthy: true,
    self: true,
  }];
  _cache = { fetchedAt: now, list: fallback };
  return fallback;
}

export async function pickEndpoint() {
  const list = await getEndpoints();
  const healthy = list.filter((e) => e.healthy !== false);
  if (healthy.length === 0) return list[0];
  // Sort: lowest connections first, tie → self first.
  healthy.sort((a, b) => {
    if (a.connections !== b.connections) return a.connections - b.connections;
    if (a.self && !b.self) return -1;
    if (!a.self && b.self) return 1;
    return 0;
  });
  return healthy[0];
}

export async function whipUrl(arn) {
  try {
    const ep = await pickEndpoint();
    const base = (ep && ep.url) ? ep.url.replace(/\/$/, '') : '';
    return `${base}/api/channels/${arnEnc(arn)}/whip`;
  } catch (_) {
    return `/api/channels/${arnEnc(arn)}/whip`;
  }
}
