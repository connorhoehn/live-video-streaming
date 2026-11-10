// useLVSChat — LVS chat for a React component: messages, the pinned
// message, connection state, slow mode, send / delete helpers and errors,
// over @connorhoehn/lvs-client's LvsChatClient (one chat socket per hook).
//
// The hook is a thin binding. The state lives in a chat session
// (createChatSession), which is plain JavaScript:
//
//   - reduceChatState folds client events into one immutable snapshot
//     (messages de-duplicated on id and capped, deletes applied, pin, slow
//     mode, last error, how the socket last ended);
//   - start() / stop() are reference counted and settle in a microtask, so
//     StrictMode's mount → unmount → mount opens exactly one socket and a
//     real unmount closes it (disconnect() clears every timer and socket
//     handler, and the session drops its client listeners).
//
// lvs-client is imported as a namespace and LvsChatClient is looked up when
// a session first connects: an older lvs-client without chat still loads
// the rest of this package, and the hook reports a clear error instead.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as lvsClient from '@connorhoehn/lvs-client';
import { useSafeLVSContext } from './LVSProvider.js';
import { decodeJwt } from './jwt.js';

export const DEFAULT_MAX_MESSAGES = 200;

/** Close outcomes a new token can fix: a token change reconnects after these. */
export const TOKEN_RECOVERABLE_OUTCOMES = Object.freeze([
  'unauthorized', 'forbidden', 'token_expired', 'token_unavailable', 'unreachable', 'channel_mismatch', 'token_type_mismatch',
]);

export const EMPTY_CHAT_STATE = Object.freeze({
  connectionState: 'disconnected',
  messages: Object.freeze([]),
  pinnedMessage: null,
  viewerCount: null,
  viewerCountApproximate: false,
  slowMode: Object.freeze({ intervalSeconds: null, cooldownUntil: null, exempt: false }),
  cooldownUntil: null,
  error: null,
  closeInfo: null,
  userId: null,
  isModerator: false,
});

/**
 * Pure reducer behind useLVSChat.
 *
 * Actions: { type: 'state', state } | { type: 'connected', userId, isModerator }
 * | { type: 'message', message } | { type: 'deleted', id }
 * | { type: 'pinned', pin } | { type: 'unpinned', messageId }
 * | { type: 'viewerCount', viewerCount, approximate }
 * | { type: 'slowMode', slowMode } | { type: 'error', error, now }
 * | { type: 'closed', info, error } | { type: 'clearError' } | { type: 'reset' }
 *
 * @param {typeof EMPTY_CHAT_STATE} state
 * @param {object} action
 * @param {{ maxMessages?: number }} [opts]
 */
export function reduceChatState(state, action, opts = {}) {
  const maxMessages = Number.isFinite(opts.maxMessages) && opts.maxMessages > 0 ? opts.maxMessages : DEFAULT_MAX_MESSAGES;
  switch (action.type) {
    case 'state':
      if (state.connectionState === action.state) return state;
      return { ...state, connectionState: action.state };
    case 'connected':
      return { ...state, connectionState: 'connected', closeInfo: null, userId: action.userId ?? state.userId, isModerator: Boolean(action.isModerator) };
    case 'message': {
      const m = action.message;
      if (!m || state.messages.some((x) => x.id === m.id)) return state;
      const next = state.messages.length >= maxMessages
        ? [...state.messages.slice(state.messages.length - maxMessages + 1), m]
        : [...state.messages, m];
      return { ...state, messages: next };
    }
    case 'deleted': {
      if (!state.messages.some((x) => x.id === action.id)) return state;
      return { ...state, messages: state.messages.filter((x) => x.id !== action.id) };
    }
    case 'pinned':
      return { ...state, pinnedMessage: action.pin };
    case 'unpinned':
      if (!state.pinnedMessage) return state;
      if (action.messageId && state.pinnedMessage.messageId !== action.messageId) return state;
      return { ...state, pinnedMessage: null };
    case 'viewerCount': {
      if (!Number.isSafeInteger(action.viewerCount) || action.viewerCount < 0) return state;
      const approximate = action.approximate === true;
      if (state.viewerCount === action.viewerCount && state.viewerCountApproximate === approximate) return state;
      return { ...state, viewerCount: action.viewerCount, viewerCountApproximate: approximate };
    }
    case 'slowMode':
      return { ...state, slowMode: action.slowMode };
    case 'error': {
      const e = action.error;
      const wait = e && (e.code === 'RATE_LIMITED' || e.code === 'SLOW_MODE') && Number.isFinite(e.retryAfterMs)
        ? (action.now ?? Date.now()) + e.retryAfterMs : null;
      return { ...state, error: e, cooldownUntil: wait ?? state.cooldownUntil };
    }
    case 'closed':
      return {
        ...state,
        connectionState: 'disconnected',
        closeInfo: action.info,
        error: action.error !== undefined ? action.error : state.error,
      };
    case 'clearError':
      if (!state.error) return state;
      return { ...state, error: null };
    case 'reset':
      return EMPTY_CHAT_STATE;
    default:
      return state;
  }
}

function closeError(info) {
  const Err = lvsClient.LvsChatError;
  const code = {
    banned: 'BANNED', kicked: 'KICKED', replaced: 'CONNECTION_REPLACED', rejected: 'CONNECTION_CLOSED',
    unauthorized: 'UNAUTHORIZED', forbidden: 'FORBIDDEN', token_type_mismatch: 'TOKEN_TYPE_MISMATCH',
    channel_mismatch: 'CHANNEL_MISMATCH', token_expired: 'TOKEN_EXPIRED', unreachable: 'UNREACHABLE',
  }[info.outcome] || 'CONNECTION_CLOSED';
  const message = `chat connection ended: ${info.outcome}${info.reason ? ` (${info.reason})` : ''}`;
  if (typeof Err === 'function') return new Err(code, message, { local: true, ...(info.status ? { status: info.status } : {}) });
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * A chat session: one LvsChatClient at a time, its state as an external
 * store, and reference-counted start/stop.
 *
 * @param {object} opts
 * @param {(config: object) => object} [opts.createClient]  Builds the client
 *        (default: new LvsChatClient(config)). Injectable for tests.
 * @param {number} [opts.maxMessages]
 * @param {() => number} [opts.now]
 */
export function createChatSession(opts = {}) {
  const maxMessages = opts.maxMessages;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const createClient = typeof opts.createClient === 'function'
    ? opts.createClient
    : (config) => {
      const Ctor = lvsClient.LvsChatClient;
      if (typeof Ctor !== 'function') {
        throw new Error('[lvs] useLVSChat needs an @connorhoehn/lvs-client that exports LvsChatClient');
      }
      return new Ctor(config);
    };

  let state = EMPTY_CHAT_STATE;
  const listeners = new Set();
  let refs = 0;
  let desired = null;      // { key, config } wanted while refs > 0
  let active = null;       // { key, client, unbind }
  let scheduled = false;
  let stopped = false;     // dispose() was called

  function dispatch(action) {
    const next = reduceChatState(state, action, { maxMessages });
    if (next === state) return;
    state = next;
    for (const l of [...listeners]) l();
  }

  function bind(client) {
    const handlers = {
      stateChanged: (s) => dispatch({ type: 'state', state: s }),
      connected: () => dispatch({ type: 'connected', userId: client.userId, isModerator: client.isModerator }),
      message: (m) => dispatch({ type: 'message', message: m }),
      messageDeleted: (d) => dispatch({ type: 'deleted', id: d.id }),
      pinned: (p) => dispatch({ type: 'pinned', pin: p }),
      unpinned: (u) => dispatch({ type: 'unpinned', messageId: u.messageId }),
      viewerCountChanged: (e) => dispatch({ type: 'viewerCount', viewerCount: e.viewerCount, approximate: e.approximate }),
      slowModeChanged: (s) => dispatch({ type: 'slowMode', slowMode: s }),
      serverError: (e) => dispatch({ type: 'error', error: e, now: now() }),
      closed: (info) => dispatch({ type: 'closed', info, error: info.outcome === 'client' ? undefined : closeError(info) }),
    };
    for (const [ev, h] of Object.entries(handlers)) client.on(ev, h);
    return () => { for (const [ev, h] of Object.entries(handlers)) client.off(ev, h); };
  }

  function teardown() {
    if (!active) return;
    const { client, unbind } = active;
    active = null;
    // Detach first: the 'client' close this triggers is ours, not news.
    unbind();
    try { client.disconnect(); } catch (_e) { /* already closed */ }
  }

  function reconcile() {
    scheduled = false;
    if (stopped) return;
    const want = refs > 0 ? desired : null;
    if (active && (!want || want.key !== active.key)) {
      teardown();
      dispatch({ type: 'reset' });
    }
    if (want && !active) {
      let client;
      try {
        client = createClient(want.config);
      } catch (err) {
        dispatch({ type: 'error', error: err, now: now() });
        return;
      }
      active = { key: want.key, client, unbind: bind(client) };
      if (client.pinnedMessage) dispatch({ type: 'pinned', pin: client.pinnedMessage });
      if (client.viewerCount != null) {
        dispatch({ type: 'viewerCount', viewerCount: client.viewerCount, approximate: client.viewerCountApproximate });
      }
      dispatch({ type: 'slowMode', slowMode: client.slowMode });
      client.connect().catch(() => { /* reported through the closed event */ });
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(reconcile);
  }

  function requireClient() {
    if (!active) {
      const Err = lvsClient.LvsChatError;
      return Promise.reject(typeof Err === 'function'
        ? new Err('NOT_CONNECTED', 'chat is not connected', { local: true })
        : Object.assign(new Error('chat is not connected'), { code: 'NOT_CONNECTED' }));
    }
    return null;
  }

  function reconnect() {
    if (!active) return Promise.resolve();
    dispatch({ type: 'clearError' });
    return active.client.connect().catch(() => { /* reported through the closed event */ });
  }

  function track(promise) {
    return promise.catch((err) => {
      dispatch({ type: 'error', error: err, now: now() });
      throw err;
    });
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * Want a client for `config` (keyed by `key`). Returns the matching
     * release function. Settles in a microtask.
     */
    start(key, config) {
      refs += 1;
      desired = { key, config };
      schedule();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        refs -= 1;
        schedule();
      };
    },
    /** The live client, or null. */
    get client() { return active ? active.client : null; },
    sendMessage(content, options) {
      return requireClient() || track(active.client.sendMessage(content, options));
    },
    deleteMessage(id, options) {
      return requireClient() || track(active.client.deleteMessage(id, options));
    },
    disconnectUser(userId, options) {
      return requireClient() || track(active.client.disconnectUser(userId, options));
    },
    pinMessage(messageId) {
      return requireClient() || track(active.client.pinMessage(messageId));
    },
    unpinMessage() {
      return requireClient() || track(active.client.unpinMessage());
    },
    refreshSlowMode() {
      return requireClient() || track(active.client.refreshSlowMode());
    },
    /** Reconnect after a terminal close (e.g. kicked, or a new token). */
    reconnect,
    /** A new token arrived: reconnect when the last close was one a token can fix. */
    tokenChanged() {
      const info = state.closeInfo;
      if (active && state.connectionState === 'disconnected' && info && TOKEN_RECOVERABLE_OUTCOMES.includes(info.outcome)) {
        reconnect();
      }
    },
    clearError() { dispatch({ type: 'clearError' }); },
    /** Close at once, whatever the reference count, and stop for good. Not used by the hook (StrictMode would call it on its simulated unmount). */
    dispose() {
      stopped = true;
      teardown();
      listeners.clear();
    },
  };
}

/**
 * Chat for one channel.
 *
 * @param {object} opts
 * @param {string} [opts.token]          Chat token (POST /api/channels/:arn/chat-tokens).
 * @param {() => string | Promise<string>} [opts.getAuthToken]  Fresh chat token for every (re)connect.
 * @param {string} [opts.channelArn]     Defaults to the token's `arn` claim.
 * @param {string} [opts.baseUrl]        Defaults to <LVSProvider baseUrl>.
 * @param {boolean} [opts.enabled=true]
 * @param {number} [opts.maxMessages=200]
 * @param {object} [opts.clientOptions]  Passed to LvsChatClient (tokenTransport, limits,
 *        reconnect, readToken, WebSocketImpl, ...). The token travels in the
 *        WebSocket subprotocol by default, which works in browsers without
 *        the server's legacy `?token=` flag; `tokenTransport: 'query'` is the
 *        explicit opt-in for that. A pod drain (`server:going-away`, or a
 *        1001 close) shows as `connectionState: 'reconnecting'` and then
 *        `'connected'` again, with no `error` or `closeInfo`.
 */
export function useLVSChat(opts = {}) {
  const ctx = useSafeLVSContext();
  const baseUrl = opts.baseUrl ?? (ctx && ctx.baseUrl) ?? '';
  const { token, getAuthToken, channelArn, maxMessages, clientOptions } = opts;
  const enabled = opts.enabled !== false && Boolean(baseUrl) && Boolean(token || getAuthToken);

  // The latest auth and client options, read when the client (re)connects,
  // so a refreshed token prop never tears the socket down.
  const latest = useRef({ token, getAuthToken, clientOptions });
  latest.current = { token, getAuthToken, clientOptions };

  const [session] = useState(() => createChatSession({ maxMessages }));
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  // A different user (token `sub`) or channel is a different session.
  const claims = token ? decodeJwt(token) : null;
  const identity = claims && typeof claims.sub === 'string' ? claims.sub : '';
  const arn = channelArn || (claims && typeof claims.arn === 'string' ? claims.arn : '');
  const key = enabled ? `${baseUrl}\u0000${arn}\u0000${identity}` : null;

  useEffect(() => {
    if (!key) return undefined;
    const config = {
      ...(latest.current.clientOptions || {}),
      endpoint: baseUrl,
      ...(arn ? { channelArn: arn } : {}),
      getAuthToken: async () => {
        const cur = latest.current;
        if (typeof cur.getAuthToken === 'function') return cur.getAuthToken();
        return cur.token;
      },
    };
    return session.start(key, config);
  }, [session, key, baseUrl, arn]);

  useEffect(() => {
    if (token) session.tokenChanged();
  }, [session, token]);

  const sendMessage = useCallback((content, options) => session.sendMessage(content, options), [session]);
  const deleteMessage = useCallback((id, options) => session.deleteMessage(id, options), [session]);
  const disconnectUser = useCallback((userId, options) => session.disconnectUser(userId, options), [session]);
  const pinMessage = useCallback((messageId) => session.pinMessage(messageId), [session]);
  const unpinMessage = useCallback(() => session.unpinMessage(), [session]);
  const refreshSlowMode = useCallback(() => session.refreshSlowMode(), [session]);
  const reconnect = useCallback(() => session.reconnect(), [session]);
  const clearError = useCallback(() => session.clearError(), [session]);

  return useMemo(() => ({
    ...snapshot,
    sendMessage,
    deleteMessage,
    disconnectUser,
    pinMessage,
    unpinMessage,
    refreshSlowMode,
    reconnect,
    clearError,
  }), [snapshot, sendMessage, deleteMessage, disconnectUser, pinMessage, unpinMessage, refreshSlowMode, reconnect, clearError]);
}
