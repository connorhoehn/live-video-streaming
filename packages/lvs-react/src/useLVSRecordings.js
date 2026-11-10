// useLVSRecordings — list a channel's recordings from LVS.
//
// `GET /api/channels/:arn/recordings` (src/api/channels/index.js) returns
// the RecordingManager records for the channel, oldest first. The route
// takes a Bearer credential scoped to the arn: the admin token, the
// channel's stream key, or a participant JWT for that channel. Archived
// playback URLs with recording-scoped authorization come from platform-api,
// not from here.
//
// Same signature and result as realtime-modules/client/video's hook of the
// same name, so a consumer swap is an import change.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSafeLVSContext } from './LVSProvider.js';

/**
 * Pure fetch behind useLVSRecordings.
 *
 * @param {{ baseUrl: string, channelArn: string, authToken?: string|null, signal?: AbortSignal, fetchImpl?: typeof fetch }} opts
 * @returns {Promise<object[]>}  Rejects with an Error carrying `.status` on a non-2xx.
 */
export async function fetchChannelRecordings(opts) {
  const { baseUrl, channelArn, authToken, signal } = opts;
  const doFetch = opts.fetchImpl || globalThis.fetch.bind(globalThis);
  const headers = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const origin = String(baseUrl).replace(/\/+$/, '');
  const res = await doFetch(
    `${origin}/api/channels/${encodeURIComponent(channelArn)}/recordings`,
    { headers, signal },
  );
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  if (Array.isArray(data)) return data;
  return (data && Array.isArray(data.recordings)) ? data.recordings : [];
}

export function useLVSRecordings(opts) {
  const ctx = useSafeLVSContext();
  const baseUrl = (opts && opts.baseUrl) ?? (ctx && ctx.baseUrl) ?? '';
  const channelArn = opts ? opts.channelArn : null;
  const authToken = opts ? opts.authToken : undefined;

  const [recordings, setRecordings] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [tick, setTick] = useState(0);
  const refetch = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!channelArn || !baseUrl) {
      setRecordings([]);
      setIsLoading(false);
      return undefined;
    }
    const ac = new AbortController();
    setIsLoading(true);
    setError(null);
    fetchChannelRecordings({ baseUrl, channelArn, authToken, signal: ac.signal })
      .then((list) => { if (!ac.signal.aborted) setRecordings(list); })
      .catch((e) => { if (!ac.signal.aborted) setError((e && e.message) || String(e)); })
      .finally(() => { if (!ac.signal.aborted) setIsLoading(false); });
    return () => ac.abort();
  }, [channelArn, baseUrl, authToken, tick]);

  return useMemo(() => ({ recordings, isLoading, error, refetch }), [recordings, isLoading, error, refetch]);
}
