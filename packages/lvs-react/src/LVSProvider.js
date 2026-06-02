// LVSProvider — React context for LVS (live-video-streaming) configuration.
// Mirrors `@connorhoehn/realtime-modules/client/video/LVSProvider.tsx` so a
// consumer swap is a one-line import change.
//
// Hooks downstream (useLVSHangout, useLVSPublisher, useLVSSubscriber) read
// baseUrl + getAuthToken + log from here, or accept per-call overrides.

import { createContext, createElement, useContext, useMemo } from 'react';

const LVSContext = createContext(null);

function defaultLog(msg, level = 'info') {
  const tag = '[lvs]';
  if (level === 'err') console.error(tag, msg);
  else if (level === 'warn') console.warn(tag, msg);
  else console.log(tag, msg);
}

export function LVSProvider({ baseUrl, getAuthToken, log, children }) {
  const value = useMemo(() => ({
    baseUrl: baseUrl ?? '',
    getAuthToken,
    log: log ?? defaultLog,
  }), [baseUrl, getAuthToken, log]);
  return createElement(LVSContext.Provider, { value }, children);
}

/**
 * Read the LVSProvider's config. Throws an actionable error if the caller is
 * outside a provider. Hooks may also accept per-call overrides (baseUrl +
 * getAuthToken) and fall back to this context when omitted.
 */
export function useLVSContext() {
  const ctx = useContext(LVSContext);
  if (!ctx) {
    throw new Error(
      '[lvs] useLVSContext called outside <LVSProvider>. Wrap your app in <LVSProvider baseUrl="..." getAuthToken={...}> or pass baseUrl + getAuthToken directly to the hook.',
    );
  }
  return ctx;
}

/**
 * Non-throwing variant of `useLVSContext`: returns null when the caller is
 * outside a provider. Hooks that accept full opts overrides should use this
 * so the provider becomes truly optional.
 */
export function useSafeLVSContext() {
  return useContext(LVSContext);
}

/**
 * Internal helper for hooks: resolve the effective config by overlaying
 * per-call options on top of the provider context. Returns null if the
 * caller didn't pass overrides AND there's no provider — letting hooks
 * gracefully fall back to opt-in behavior.
 */
export function resolveLVSConfig(opts) {
  if (opts.baseUrl !== undefined && opts.getAuthToken) {
    return {
      baseUrl: opts.baseUrl,
      getAuthToken: opts.getAuthToken,
      log: opts.log ?? defaultLog,
    };
  }
  return null;
}
