import { useState, useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';

export interface ClusterEvent {
  type: string;
  nodeId: string;
  timestamp: number;
  data: Record<string, unknown>;
}

interface UseClusterEventsOpts {
  scope?: 'channel' | 'node';
  id?: string;
}

export function useClusterEvents(opts?: UseClusterEventsOpts) {
  const [events, setEvents] = useState<ClusterEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    const socket = io(window.location.origin, { transports: ['websocket'] });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
      const subOpts: Record<string, unknown> = {};
      if (optsRef.current?.scope && optsRef.current?.id) {
        subOpts.scope = optsRef.current.scope;
        subOpts.id = optsRef.current.id;
      }
      socket.emit('dashboard:subscribe', subOpts);
    });
    socket.on('disconnect', () => setConnected(false));

    socket.on('cluster:replay', (buf: ClusterEvent[]) => {
      setEvents(buf.reverse());
    });

    socket.on('cluster:event', (evt: ClusterEvent) => {
      setEvents(prev => [evt, ...prev].slice(0, 200));
    });

    return () => { socket.disconnect(); };
  }, [opts?.scope, opts?.id]);

  return { events, connected };
}
