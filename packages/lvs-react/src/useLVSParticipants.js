// useLVSParticipants — a channel's participants (AWS IVS ListParticipants)
// and the moderator's publish control (revoke publishing without a kick,
// grant it back), over lvs-client's LvsParticipantsClient.
//
//   GET  /api/channels/:arn/participants
//   POST /api/channels/:arn/participants/:participantId/revoke-publish | grant-publish
//
// The credential decides what works (server rule, src/api/channels/
// participants.js): the stream key, admin or service token may revoke and
// grant and read the owner-level view; a participant token may only read the
// reduced view (revoke / grant reject with code LVS_FORBIDDEN). Owner
// credentials belong on a server — in a browser, pass a getAuthToken that
// asks your backend, or keep this hook to the reduced view.
//
// The hook is thin React state over two pure pieces exported for tests:
// reduceParticipantsState and createParticipantsClient. lvs-client is
// imported as a namespace (as useLVSChat does), so an lvs-client without
// LvsParticipantsClient still loads the rest of this package.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import * as lvsClient from '@connorhoehn/lvs-client';
import { useSafeLVSContext } from './LVSProvider.js';

export const EMPTY_PARTICIPANTS_STATE = Object.freeze({
  participants: Object.freeze([]),
  nextToken: null,
  storeTruncated: false,
});

/**
 * Actions: { type: 'page', page: { participants, nextToken, storeTruncated }, append? }
 * | { type: 'participant', participant } (a revoke / grant answer: replaces
 * the entry with the same participantId) | { type: 'reset' }.
 */
export function reduceParticipantsState(state, action) {
  switch (action && action.type) {
    case 'page': {
      const page = action.page || {};
      const incoming = Array.isArray(page.participants) ? page.participants : [];
      let participants = incoming;
      if (action.append) {
        const seen = new Set(incoming.map((p) => p && p.participantId));
        participants = [...state.participants.filter((p) => !seen.has(p && p.participantId)), ...incoming];
      }
      return {
        participants,
        nextToken: typeof page.nextToken === 'string' && page.nextToken ? page.nextToken : null,
        storeTruncated: page.storeTruncated === true || (action.append === true && state.storeTruncated),
      };
    }
    case 'participant': {
      const p = action.participant;
      if (!p || typeof p.participantId !== 'string') return state;
      const i = state.participants.findIndex((x) => x && x.participantId === p.participantId);
      if (i < 0) return state;
      const participants = state.participants.slice();
      participants[i] = p;
      return { ...state, participants };
    }
    case 'reset':
      return EMPTY_PARTICIPANTS_STATE;
    default:
      return state;
  }
}

/**
 * An LvsParticipantsClient for `channelArn` at `baseUrl` with the given
 * credential (`authToken`, else `getAuthToken`).
 * @param {{ baseUrl: string, channelArn: string, authToken?: string|null, getAuthToken?: () => string|Promise<string>, fetchImpl?: typeof fetch }} opts
 */
export function createParticipantsClient(opts) {
  const Ctor = lvsClient.LvsParticipantsClient;
  if (typeof Ctor !== 'function') {
    throw new Error('[lvs] useLVSParticipants needs an @connorhoehn/lvs-client that exports LvsParticipantsClient');
  }
  return new Ctor({
    endpoint: opts.baseUrl,
    channelArn: opts.channelArn,
    ...(opts.authToken ? { token: opts.authToken } : { getAuthToken: opts.getAuthToken }),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}

const errorText = (e) => (e && e.message) || String(e);

export function useLVSParticipants(opts = {}) {
  const ctx = useSafeLVSContext();
  const baseUrl = opts.baseUrl ?? (ctx && ctx.baseUrl) ?? '';
  const channelArn = opts.channelArn || null;
  const authToken = opts.authToken || null;
  const enabled = opts.enabled !== false;
  const { filterByState, filterByUserId, filterByPublished, maxResults } = opts;

  // The token provider is read through a ref: a new function identity on
  // every render must not rebuild the client or refetch.
  const getTokenRef = useRef(null);
  getTokenRef.current = opts.getAuthToken || (ctx && ctx.getAuthToken) || null;
  const hasProvider = Boolean(authToken || getTokenRef.current);

  const api = useMemo(() => {
    if (!channelArn || !baseUrl || !hasProvider) return null;
    try {
      return createParticipantsClient({
        baseUrl,
        channelArn,
        authToken,
        getAuthToken: () => getTokenRef.current(),
      });
    } catch (e) {
      return { unavailable: errorText(e) };
    }
  }, [baseUrl, channelArn, authToken, hasProvider]);

  const [state, dispatch] = useReducer(reduceParticipantsState, EMPTY_PARTICIPANTS_STATE);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [tick, setTick] = useState(0);
  const refetch = useCallback(() => setTick((t) => t + 1), []);
  const filters = useMemo(() => ({ filterByState, filterByUserId, filterByPublished, maxResults }),
    [filterByState, filterByUserId, filterByPublished, maxResults]);

  useEffect(() => {
    if (!enabled || !api) {
      dispatch({ type: 'reset' });
      setIsLoading(false);
      return undefined;
    }
    if (api.unavailable) {
      setError(api.unavailable);
      return undefined;
    }
    let live = true;
    setIsLoading(true);
    setError(null);
    api.listParticipants(filters)
      .then((page) => { if (live) dispatch({ type: 'page', page }); })
      .catch((e) => { if (live) setError(errorText(e)); })
      .finally(() => { if (live) setIsLoading(false); });
    return () => { live = false; };
  }, [api, enabled, filters, tick]);

  const requireApi = useCallback(() => {
    if (!api) throw new Error('[lvs] useLVSParticipants needs baseUrl, channelArn and a credential');
    if (api.unavailable) throw new Error(api.unavailable);
    return api;
  }, [api]);

  const nextToken = state.nextToken;
  const loadMore = useCallback(async () => {
    if (!nextToken) return false;
    const page = await requireApi().listParticipants({ ...filters, nextToken });
    dispatch({ type: 'page', page, append: true });
    return true;
  }, [requireApi, filters, nextToken]);

  const getParticipant = useCallback((participantId) => requireApi().getParticipant(participantId), [requireApi]);

  const setPublish = useCallback(async (action, participantId, actionOpts) => {
    try {
      const res = await requireApi()[action](participantId, actionOpts);
      if (res && res.participant) dispatch({ type: 'participant', participant: res.participant });
      else refetch();
      return res;
    } catch (e) {
      setError(errorText(e));
      throw e;
    }
  }, [requireApi, refetch]);

  const revokePublish = useCallback((participantId, actionOpts) => setPublish('revokePublish', participantId, actionOpts), [setPublish]);
  const grantPublish = useCallback((participantId, actionOpts) => setPublish('grantPublish', participantId, actionOpts), [setPublish]);

  return useMemo(() => ({
    participants: state.participants,
    nextToken: state.nextToken,
    storeTruncated: state.storeTruncated,
    isLoading,
    error,
    refetch,
    loadMore,
    getParticipant,
    revokePublish,
    grantPublish,
  }), [state, isLoading, error, refetch, loadMore, getParticipant, revokePublish, grantPublish]);
}
