// useHealth — polls /api/health every 3s, returns liveness + node identity
// + measured request latency. Used by the Dashboard / Nodes-tab header.
//
// /api/health is intentionally cheap (no auth needed for the basic shape on
// most pods) so we can hammer it on a 3s cadence without budget concerns.

import { useCallback, useMemo } from 'react';
import { usePolling } from './usePolling';

interface HealthSnapshot {
  healthy: boolean;
  nodeId: string;
  uptime: number;
  latencyMs: number;
}

interface RawHealth {
  nodeId?: string;
  status?: string;
  uptime?: number;
  uptimeSec?: number;
}

const POLL_MS = 3000;

async function fetchHealth(): Promise<HealthSnapshot> {
  const token = localStorage.getItem('admin-bearer') || 'admin';
  const t0 = performance.now();
  let raw: RawHealth = {};
  let healthy = false;
  try {
    const r = await fetch('/api/health', {
      headers: { Authorization: `Bearer ${token}` },
    });
    healthy = r.ok;
    if (r.ok) {
      const ct = r.headers.get('content-type') || '';
      if (ct.includes('application/json')) raw = (await r.json()) as RawHealth;
    }
  } catch {
    healthy = false;
  }
  const latencyMs = Math.round(performance.now() - t0);
  return {
    healthy,
    nodeId: raw.nodeId ?? '',
    uptime: raw.uptime ?? raw.uptimeSec ?? 0,
    latencyMs,
  };
}

export interface UseHealthResult extends HealthSnapshot {
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

export function useHealth(intervalMs: number = POLL_MS): UseHealthResult {
  const fn = useCallback(() => fetchHealth(), []);
  const { data, error, loading, refresh } = usePolling<HealthSnapshot>(fn, intervalMs);

  return useMemo<UseHealthResult>(() => ({
    healthy:   data?.healthy   ?? false,
    nodeId:    data?.nodeId    ?? '',
    uptime:    data?.uptime    ?? 0,
    latencyMs: data?.latencyMs ?? 0,
    loading,
    error,
    refresh,
  }), [data, loading, error, refresh]);
}
