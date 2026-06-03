import { useEffect, useRef, useState } from 'react';

interface Tracked {
  ctx: AudioContext;
  analyser: AnalyserNode;
  source: MediaStreamAudioSourceNode;
  buffer: Uint8Array<ArrayBuffer>;
}

const TICK_MS = 250;
const LEVEL_THRESHOLD = 14;
const HOLD_MS = 1500;

interface Source {
  id: string;
  stream: MediaStream;
}

export function useActiveSpeaker(sources: Source[]): string | null {
  const [activeId, setActiveId] = useState<string | null>(null);
  const trackedRef = useRef<Map<string, Tracked>>(new Map());
  const lastSpokeAtRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const map = trackedRef.current;
    const present = new Set(sources.map(s => s.id));

    for (const [id, t] of map) {
      if (!present.has(id)) {
        try { t.source.disconnect(); } catch { /* noop */ }
        try { void t.ctx.close(); } catch { /* noop */ }
        map.delete(id);
        lastSpokeAtRef.current.delete(id);
      }
    }

    for (const { id, stream } of sources) {
      if (map.has(id)) continue;
      if (stream.getAudioTracks().length === 0) continue;
      try {
        const ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        const source = ctx.createMediaStreamSource(stream);
        source.connect(analyser);
        const buffer = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        map.set(id, { ctx, analyser, source, buffer });
      } catch { /* device permission, no-op */ }
    }
  }, [sources]);

  useEffect(() => {
    const tick = window.setInterval(() => {
      const now = Date.now();
      let topId: string | null = null;
      let topLevel = LEVEL_THRESHOLD;

      for (const [id, t] of trackedRef.current) {
        t.analyser.getByteFrequencyData(t.buffer);
        let sum = 0;
        for (let i = 0; i < t.buffer.length; i++) sum += t.buffer[i];
        const level = sum / t.buffer.length;
        if (level > topLevel) {
          topLevel = level;
          topId = id;
        }
      }

      if (topId !== null) {
        lastSpokeAtRef.current.set(topId, now);
        setActiveId(topId);
        return;
      }

      let bestRecentId: string | null = null;
      let bestRecentAt = 0;
      for (const [id, at] of lastSpokeAtRef.current) {
        if (now - at < HOLD_MS && at > bestRecentAt) {
          bestRecentAt = at;
          bestRecentId = id;
        }
      }
      setActiveId(bestRecentId);
    }, TICK_MS);

    return () => window.clearInterval(tick);
  }, []);

  useEffect(() => {
    return () => {
      for (const [, t] of trackedRef.current) {
        try { t.source.disconnect(); } catch { /* noop */ }
        try { void t.ctx.close(); } catch { /* noop */ }
      }
      trackedRef.current.clear();
    };
  }, []);

  return activeId;
}
