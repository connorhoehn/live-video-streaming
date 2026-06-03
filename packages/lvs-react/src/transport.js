// Transport helpers — drop-in compatible with realtime-modules's
// `lib/transport.ts` low-level exports. Most consumers use the hooks,
// not these helpers; they exist for custom WHIP retry loops and
// headless test fixtures.

/**
 * Structured error from a WHIP / WHEP request. Carries the HTTP status
 * code so retry logic can distinguish 409 (waiting-for-producer) from
 * 5xx (transient) from 4xx (terminal).
 */
export class LVSApiError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'LVSApiError';
    this.status = status ?? 0;
    this.body = body ?? null;
  }
}

/**
 * Headless WHIP publish. Posts an SDP offer, returns the answer SDP +
 * the resource URL the consumer should DELETE to tear down.
 *
 * Drop-in compatible signature with `realtime-modules`'s `whipPublish`.
 */
export async function whipPublish({
  baseUrl,
  channelArn,
  participantId,
  offerSdp,
  getAuthToken,
  fetchImpl,
}) {
  const fetchFn = fetchImpl || globalThis.fetch.bind(globalThis);
  const token = typeof getAuthToken === 'function' ? await getAuthToken() : '';
  const url = `${baseUrl}/api/channels/${encodeURIComponent(channelArn)}/whip?participantId=${encodeURIComponent(participantId)}`;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/sdp',
      Authorization: token ? `Bearer ${token}` : '',
    },
    body: offerSdp,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new LVSApiError(`WHIP ${res.status}: ${body || res.statusText}`, {
      status: res.status,
      body,
    });
  }
  const answerSdp = await res.text();
  const location = res.headers.get?.('Location') ?? null;
  const resourceUrl = location
    ? (location.startsWith('http') ? location : `${baseUrl}${location}`)
    : null;
  return { answerSdp, resourceUrl };
}

/**
 * Headless WHEP subscribe. Same shape as `whipPublish`, with a positive
 * `targetParticipantId` selector so the SFU returns only that publisher's
 * tracks (the parallel-WHEP-per-remote pattern).
 */
export async function whepPublish({
  baseUrl,
  channelArn,
  targetParticipantId,
  excludeParticipantId,
  kinds,
  offerSdp,
  getAuthToken,
  fetchImpl,
}) {
  const fetchFn = fetchImpl || globalThis.fetch.bind(globalThis);
  const token = typeof getAuthToken === 'function' ? await getAuthToken() : '';
  const params = new URLSearchParams();
  params.set('participantId', targetParticipantId);
  if (excludeParticipantId) params.set('excludeParticipantId', excludeParticipantId);
  if (kinds) params.set('kinds', kinds);
  const url = `${baseUrl}/api/channels/${encodeURIComponent(channelArn)}/whep?${params}`;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/sdp',
      Authorization: token ? `Bearer ${token}` : '',
    },
    body: offerSdp,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new LVSApiError(`WHEP ${res.status}: ${body || res.statusText}`, {
      status: res.status,
      body,
    });
  }
  const answerSdp = await res.text();
  const location = res.headers.get?.('Location') ?? null;
  const resourceUrl = location
    ? (location.startsWith('http') ? location : `${baseUrl}${location}`)
    : null;
  return { answerSdp, resourceUrl };
}

/**
 * Tear down a WHEP / WHIP session by DELETE-ing the resource URL.
 * Best-effort — swallows network errors so cleanup paths can't throw.
 */
export async function whepTeardown(resourceUrl, getAuthToken, fetchImpl) {
  if (!resourceUrl) return;
  const fetchFn = fetchImpl || globalThis.fetch.bind(globalThis);
  try {
    const token = typeof getAuthToken === 'function' ? await getAuthToken() : '';
    await fetchFn(resourceUrl, {
      method: 'DELETE',
      headers: { Authorization: token ? `Bearer ${token}` : '' },
    });
  } catch {
    /* teardown is best-effort */
  }
}

/**
 * Fetch ICE servers from the LVS cluster. Returns an array suitable for
 * passing directly to `new RTCPeerConnection({ iceServers })`.
 *
 * Defaults to an empty list on fetch failure — the SFU-architecture
 * correct default. The browser only ever dials the SFU's announced IP,
 * so STUN srflx gathering is unnecessary and actively harmful on
 * loopback / private networks (it delays UDP host candidates past the
 * non-trickle WHEP offer deadline and pushes ICE onto TCP, where any
 * packet loss head-of-line-blocks all subsequent RTP). Operators of
 * NAT-traversing deployments should configure TURN via the SFU's
 * `TURN_PUBLIC_URL` env so this endpoint returns real TURN credentials.
 */
export async function fetchIceServers({ baseUrl, getAuthToken, fetchImpl }) {
  const fetchFn = fetchImpl || globalThis.fetch.bind(globalThis);
  const token = typeof getAuthToken === 'function' ? await getAuthToken() : '';
  try {
    const res = await fetchFn(`${baseUrl}/api/ice-servers`, {
      headers: { Authorization: token ? `Bearer ${token}` : '' },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.iceServers) ? data.iceServers : [];
  } catch {
    return [];
  }
}
