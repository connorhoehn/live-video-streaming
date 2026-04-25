// Endpoint resolver — ports the vanilla /admin/shared/endpoints.js semantics.
// Returns healthy SFU nodes + picks least-loaded for WHIP/WHEP. Falls back
// cleanly to same-origin so single-pod dev keeps working.

import { api, type Endpoint } from './api';

const CACHE_MS = 5000;
let cached: { at: number; list: Endpoint[] } | null = null;

export async function getEndpoints(): Promise<Endpoint[]> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.list;
  try {
    const list = await api.listEndpoints();
    cached = { at: Date.now(), list: Array.isArray(list) ? list : [] };
    return cached.list;
  } catch {
    return [];
  }
}

// Invalidate on demand — e.g. after a cleanup prune.
export function invalidateEndpoints() { cached = null; }

// Pick the best pod to talk to. Preference order:
//   1. `self` (the pod this browser tab is currently connected to) → no proxy hop
//   2. least-connections healthy node
//   3. any healthy node (stable ordering on nodeId for reproducibility)
export async function pickEndpoint(): Promise<Endpoint | null> {
  const list = await getEndpoints();
  const healthy = list.filter(n => n.healthy);
  if (!healthy.length) return null;
  const self = healthy.find(n => n.self);
  if (self) return self;
  healthy.sort((a, b) =>
    (a.connections ?? Infinity) - (b.connections ?? Infinity)
    || a.nodeId.localeCompare(b.nodeId)
  );
  return healthy[0];
}

// URL helpers — used by Studio (WHIP) and Watch (WHEP).
export async function whipUrl(arn: string): Promise<string> {
  return channelUrl(arn, 'whip');
}
export async function whepUrl(arn: string): Promise<string> {
  return channelUrl(arn, 'whep');
}

async function channelUrl(arn: string, kind: 'whip' | 'whep'): Promise<string> {
  const path = `/api/channels/${encodeURIComponent(arn)}/${kind}`;
  const pick = await pickEndpoint();
  if (!pick) return path; // same-origin fallback
  // If we're already on the owner pod, skip the proxy and use same-origin.
  if (pick.self) return path;
  // Otherwise reach it via the cross-pod proxy (keeps CORS + auth simple).
  return `/api/proxy/${encodeURIComponent(pick.nodeId)}${path}`;
}
