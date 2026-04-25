// Single source of truth for the channel list shared across Dashboard tabs.
// Mirrors the vanilla `state.channels` Map: optimistic inserts survive a poll
// cycle until the server confirms (or rejects) them.

import { useCallback, useRef, useState } from 'react';
import { api, type Channel, type Producer } from '../lib/api';

export interface UseChannelsResult {
  channels: Channel[];
  producers: Producer[];
  lastPolledAt: number | null;
  error: string | null;
  refresh: () => Promise<void>;
  setOptimistic: (ch: Channel) => void;
  removeChannel: (arn: string) => void;
  upsertChannel: (ch: Channel) => void;
}

export function useChannels(): UseChannelsResult {
  const mapRef = useRef<Map<string, Channel>>(new Map());
  const [, force] = useState(0);
  const [producers, setProducers] = useState<Producer[]>([]);
  const [lastPolledAt, setLastPolledAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const rerender = useCallback(() => force(n => n + 1), []);

  const refresh = useCallback(async () => {
    try {
      const [chs, prods] = await Promise.all([
        api.listChannels(),
        api.listProducers().catch(() => [] as Producer[]),
      ]);
      const seen = new Set<string>();
      for (const ch of chs || []) {
        const prev = mapRef.current.get(ch.arn);
        mapRef.current.set(ch.arn, { ...(prev || {}), ...ch, _optimistic: false });
        seen.add(ch.arn);
      }
      // Drop server-deleted entries (but keep optimistic ones).
      for (const arn of [...mapRef.current.keys()]) {
        const ch = mapRef.current.get(arn)!;
        if (!seen.has(arn) && !ch._optimistic) mapRef.current.delete(arn);
      }
      setProducers(prods || []);
      setLastPolledAt(Date.now());
      setError(null);
      rerender();
    } catch (e) {
      setError((e as Error).message);
    }
  }, [rerender]);

  const setOptimistic = useCallback((ch: Channel) => {
    mapRef.current.set(ch.arn, { ...ch, _optimistic: true });
    rerender();
  }, [rerender]);

  const removeChannel = useCallback((arn: string) => {
    mapRef.current.delete(arn);
    rerender();
  }, [rerender]);

  const upsertChannel = useCallback((ch: Channel) => {
    mapRef.current.set(ch.arn, { ...ch, _optimistic: false });
    rerender();
  }, [rerender]);

  return {
    channels: [...mapRef.current.values()],
    producers,
    lastPolledAt,
    error,
    refresh,
    setOptimistic,
    removeChannel,
    upsertChannel,
  };
}
