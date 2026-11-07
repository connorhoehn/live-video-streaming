import { useEffect, useState } from 'react';
import { api } from '../lib/api';

// Recording media (segments, transcript, thumbnails) needs a credential
// scoped to the channel. Media elements cannot send headers, so the URL
// carries a playback token minted with the dashboard's admin bearer. One
// token per arn, shared across components and refreshed before it expires.
const cache = new Map<string, { token: string; expiresAtMs: number }>();
const inflight = new Map<string, Promise<string | null>>();
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

function fresh(arn: string): string | null {
  const hit = cache.get(arn);
  return hit && hit.expiresAtMs - REFRESH_MARGIN_MS > Date.now() ? hit.token : null;
}

function mint(arn: string): Promise<string | null> {
  const pending = inflight.get(arn);
  if (pending) return pending;
  const p = Promise.resolve()
    .then(() => api.mintPlaybackToken(arn))
    .then(({ token, expiresAt }) => {
      cache.set(arn, { token, expiresAtMs: Date.parse(expiresAt) || Date.now() + 3600_000 });
      return token;
    })
    .catch(() => null)
    .finally(() => { inflight.delete(arn); });
  inflight.set(arn, p);
  return p;
}

/** The current playback token for `arn`, or null while it is being minted. */
export function usePlaybackToken(arn: string | undefined): string | null {
  const [token, setToken] = useState<string | null>(() => (arn ? fresh(arn) : null));
  useEffect(() => {
    if (!arn) return;
    let live = true;
    const cached = fresh(arn);
    if (cached) setToken(cached);
    else mint(arn).then((t) => { if (live) setToken(t); });
    return () => { live = false; };
  }, [arn]);
  return token;
}

/** Append the playback token to a recording media URL. */
export function withPlaybackToken(url: string, token: string | null): string {
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}
