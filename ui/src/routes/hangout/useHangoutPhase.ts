import { useEffect, useRef, useState } from 'react';
import type { PublisherState } from '../../hooks/useStudioPublisher';

export type HangoutPhase =
  | 'idle'
  | 'joining'
  | 'joined'
  | 'reconnecting'
  | 'ended'
  | 'failed';

const RECONNECT_GRACE_MS = 2000;

export function useHangoutPhase(state: PublisherState): HangoutPhase {
  const [phase, setPhase] = useState<HangoutPhase>('idle');
  const wasJoinedRef = useRef(false);
  const reconnectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearReconnectTimer = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    if (state.phase === 'error') {
      clearReconnectTimer();
      setPhase('failed');
      return;
    }

    if (state.phase === 'idle') {
      clearReconnectTimer();
      setPhase(wasJoinedRef.current ? 'ended' : 'idle');
      return;
    }

    if (state.phase === 'connecting') {
      clearReconnectTimer();
      setPhase(wasJoinedRef.current ? 'reconnecting' : 'joining');
      return;
    }

    if (state.phase === 'live') {
      const iceUp = state.iceState === 'connected' || state.iceState === 'completed';
      const connUp = state.connState === 'connected';

      if (iceUp && connUp) {
        clearReconnectTimer();
        wasJoinedRef.current = true;
        setPhase('joined');
        return;
      }

      if (
        state.iceState === 'disconnected' ||
        state.iceState === 'failed' ||
        state.connState === 'disconnected' ||
        state.connState === 'failed'
      ) {
        if (reconnectTimerRef.current === null) {
          reconnectTimerRef.current = window.setTimeout(() => {
            setPhase('reconnecting');
          }, RECONNECT_GRACE_MS);
        }
      }
    }

    return clearReconnectTimer;
  }, [state.phase, state.iceState, state.connState]);

  return phase;
}
