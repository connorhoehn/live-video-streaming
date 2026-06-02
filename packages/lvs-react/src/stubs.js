// Stub hooks for v0.1 — zero gateway consumers per Agent 1's audit. They
// exist so the public export surface matches realtime-modules's shape
// exactly (so drop-in import swaps don't break someone who exports the
// whole module barrel). Flesh out when a consumer surfaces.
//
// Each stub returns sentinel values + emits a one-time warn on first call.

import { useEffect, useRef } from 'react';

let warned = new Set();
function warnOnce(name) {
  if (warned.has(name)) return;
  warned.add(name);
  console.warn(`[lvs-react] ${name} is a v0.1 stub — no consumers exist today. File an issue if you need it.`);
}

export function useLVSRecordings(_opts) {
  const ref = useRef(false);
  useEffect(() => { if (!ref.current) { warnOnce('useLVSRecordings'); ref.current = true; } }, []);
  return { recordings: [], loading: false, error: null, refresh: async () => {} };
}

export function useLVSHlsPlayer(_opts) {
  const ref = useRef(false);
  useEffect(() => { if (!ref.current) { warnOnce('useLVSHlsPlayer'); ref.current = true; } }, []);
  return { videoRef: null, state: 'idle', error: null, retry: () => {} };
}

export function useLiveCaptions(_opts) {
  const ref = useRef(false);
  useEffect(() => { if (!ref.current) { warnOnce('useLiveCaptions'); ref.current = true; } }, []);
  return { captions: [], partial: null, error: null };
}
