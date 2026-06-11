// useLVSHangoutShared — context-shared variant of useLVSHangout.
//
// Drop-in mirror of `@connorhoehn/realtime-modules/client/video`'s
// session-sharing API (added after realtime-modules-v0.11.1): multiple
// consumers of the SAME (channelArn, participantId) all receive the same
// UseLVSHangoutResult — one stage-WS subscription, one set of WHEP PCs,
// one camera stream — rather than each opening its own discovery
// connection.
//
// Usage:
//
//   <LVSHangoutSessionProvider opts={{ stageToken, participantId, ... }}>
//     <ComponentA />  {/* uses useLVSHangoutShared() */}
//     <ComponentB />  {/* uses useLVSHangoutShared() */}
//   </LVSHangoutSessionProvider>
//
// All consumers receive the same value. The provider mounts the
// underlying useLVSHangout ONCE at its boundary; React's normal
// memoization carries the result to children. To re-key the session
// (different participant or different token), pass a `key` prop on the
// provider derived from the identity tuple so React re-mounts it cleanly.
//
// Migration: any consumer that currently calls useLVSHangout(opts) can be
// moved under a single shared provider and swap to useLVSHangoutShared()
// with no API change — the returned shape is identical (it IS the same
// value).
//
// Out-of-provider behavior (matches realtime-modules): useLVSHangoutShared
// THROWS when called outside <LVSHangoutSessionProvider>. There is no
// silent fallback — a consumer that needs its own session should call
// useLVSHangout() directly.

import { createContext, createElement, useContext } from 'react';
import { useLVSHangout } from './useLVSHangout.js';

/**
 * React context carrying the shared useLVSHangout session. Most callers
 * should not read this directly — use {@link useLVSHangoutShared}
 * instead. Exposed mostly for advanced consumers (custom providers,
 * tests).
 */
export const LVSHangoutSessionContext = createContext(null);

/**
 * Provider that mounts useLVSHangout ONCE at its boundary so multiple
 * downstream consumers share the same session — one stage-WS
 * subscription, one set of WHEP PCs, one camera stream.
 *
 * @param {{ opts: import('./useLVSHangout.js').UseLVSHangoutOptions, children?: import('react').ReactNode }} props
 */
export function LVSHangoutSessionProvider({ opts, children }) {
  const session = useLVSHangout(opts);
  return createElement(
    LVSHangoutSessionContext.Provider,
    { value: session },
    children,
  );
}

/**
 * Read the shared useLVSHangout session from context. Throws when called
 * outside {@link LVSHangoutSessionProvider}.
 *
 * The returned value is the SAME object as the underlying
 * useLVSHangout(opts) at the provider boundary — every getter, callback,
 * and ref is identical across all consumers. No additional stage-WS
 * subscription is opened per consumer.
 */
export function useLVSHangoutShared() {
  const session = useContext(LVSHangoutSessionContext);
  if (!session) {
    throw new Error(
      'useLVSHangoutShared() must be called inside <LVSHangoutSessionProvider>. If a single consumer needs its own session, use useLVSHangout() directly.',
    );
  }
  return session;
}
