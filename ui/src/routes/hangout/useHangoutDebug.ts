import { useEffect, useRef, useState } from 'react';
import { api, type ChannelProducer } from '../../lib/api';
import type { PublisherState } from '../../hooks/useStudioPublisher';
import type { RemoteParticipant } from '../../hooks/useChannelParticipants';
import type { HangoutPhase } from './useHangoutPhase';

export interface DebugEvent {
  ts: number;
  kind: 'phase' | 'ice' | 'conn' | 'roster' | 'fetch-error' | 'note';
  payload: string;
}

export interface DebugSnapshot {
  arn: string;
  localParticipantId: string;
  phase: HangoutPhase;
  publisherPhase: PublisherState['phase'];
  publishing: boolean;
  iceState: PublisherState['iceState'];
  connState: PublisherState['connState'];
  audio: boolean;
  paused: boolean;
  sfuNode: string | null;
  whipResource: string | null;
  activeSpeakerId: string | null;

  producers: ChannelProducer[];
  producersFetchedAt: number | null;
  producersError: string | null;

  remotes: RemoteParticipant[];
  ghostProducerIds: string[];

  events: DebugEvent[];
}

interface Args {
  arn: string;
  localParticipantId: string;
  phase: HangoutPhase;
  state: PublisherState;
  remotes: RemoteParticipant[];
  activeSpeakerId: string | null;
}

const PRODUCERS_POLL_MS = 2000;
const MAX_EVENTS = 200;

export function useHangoutDebug({
  arn,
  localParticipantId,
  phase,
  state,
  remotes,
  activeSpeakerId,
}: Args): DebugSnapshot {
  const [producers, setProducers] = useState<ChannelProducer[]>([]);
  const [producersFetchedAt, setProducersFetchedAt] = useState<number | null>(null);
  const [producersError, setProducersError] = useState<string | null>(null);
  const [events, setEvents] = useState<DebugEvent[]>([]);

  const lastPhaseRef = useRef<HangoutPhase | null>(null);
  const lastIceRef = useRef<PublisherState['iceState'] | null>(null);
  const lastConnRef = useRef<PublisherState['connState'] | null>(null);
  const lastRosterIdsRef = useRef<string>('');

  const pushEvent = (ev: DebugEvent) => {
    setEvents(prev => {
      const next = [...prev, ev];
      if (next.length > MAX_EVENTS) next.splice(0, next.length - MAX_EVENTS);
      return next;
    });
  };

  useEffect(() => {
    if (lastPhaseRef.current !== phase) {
      pushEvent({ ts: Date.now(), kind: 'phase', payload: phase });
      lastPhaseRef.current = phase;
    }
  }, [phase]);

  useEffect(() => {
    if (lastIceRef.current !== state.iceState) {
      pushEvent({ ts: Date.now(), kind: 'ice', payload: state.iceState });
      lastIceRef.current = state.iceState;
    }
  }, [state.iceState]);

  useEffect(() => {
    if (lastConnRef.current !== state.connState) {
      pushEvent({ ts: Date.now(), kind: 'conn', payload: state.connState });
      lastConnRef.current = state.connState;
    }
  }, [state.connState]);

  useEffect(() => {
    const ids = remotes.map(r => r.id).sort().join(',');
    if (ids !== lastRosterIdsRef.current) {
      pushEvent({
        ts: Date.now(),
        kind: 'roster',
        payload: ids ? `[${remotes.length}] ${ids}` : '(empty)',
      });
      lastRosterIdsRef.current = ids;
    }
  }, [remotes]);

  useEffect(() => {
    if (!arn) {
      setProducers([]);
      setProducersFetchedAt(null);
      setProducersError(null);
      return;
    }
    let cancelled = false;
    const fetch = async () => {
      try {
        const r = await api.listChannelProducers(arn);
        if (cancelled) return;
        setProducers(r.producers);
        setProducersFetchedAt(Date.now());
        setProducersError(null);
      } catch (e: unknown) {
        if (cancelled) return;
        const msg = (e as Error).message;
        setProducersError(msg);
        pushEvent({ ts: Date.now(), kind: 'fetch-error', payload: msg });
      }
    };
    void fetch();
    const id = window.setInterval(() => { void fetch(); }, PRODUCERS_POLL_MS);
    return () => { cancelled = true; window.clearInterval(id); };
  }, [arn]);

  const presentRemoteIds = new Set(remotes.map(r => r.id));
  const ghostProducerIds = producers
    .filter(p => p.participantId !== localParticipantId)
    .map(p => p.participantId)
    .filter(id => !presentRemoteIds.has(id));

  return {
    arn,
    localParticipantId,
    phase,
    publisherPhase: state.phase,
    publishing: state.publishing,
    iceState: state.iceState,
    connState: state.connState,
    audio: state.audio,
    paused: state.paused,
    sfuNode: state.sfuNode,
    whipResource: state.whipResource,
    activeSpeakerId,

    producers,
    producersFetchedAt,
    producersError,

    remotes,
    ghostProducerIds: Array.from(new Set(ghostProducerIds)),

    events,
  };
}
