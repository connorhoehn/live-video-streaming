import { useState, useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';

export interface ClusterEvent {
  type: string;
  nodeId: string;
  timestamp: number;
  data: Record<string, unknown>;
}

export function useClusterEvents() {
  const [events, setEvents] = useState<ClusterEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    const socket = io(window.location.origin, { transports: ['websocket'] });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
      socket.emit('dashboard:subscribe');
    });
    socket.on('disconnect', () => setConnected(false));

    // Replay buffer on subscribe
    socket.on('cluster:replay', (buf: ClusterEvent[]) => {
      setEvents(buf.reverse());
    });

    // Live events
    socket.on('cluster:event', (evt: ClusterEvent) => {
      setEvents(prev => [evt, ...prev].slice(0, 200));
    });

    return () => { socket.disconnect(); };
  }, []);

  return { events, connected };
}
