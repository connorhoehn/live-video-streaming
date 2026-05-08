import type { ClusterEvent } from '../hooks/useClusterEvents';

interface Props {
  events: ClusterEvent[];
}

export function ClusterEventLog({ events }: Props) {
  return (
    <div className="max-h-64 overflow-y-auto font-mono text-xs border border-[var(--border)] rounded bg-[var(--panel)] p-2">
      {events.length === 0 && <span className="text-[var(--muted)]">Waiting for events...</span>}
      {events.map((e, i) => (
        <div key={i} className="py-0.5 border-b border-[var(--border)] last:border-0 flex gap-2">
          <span className="text-[var(--muted)] shrink-0">{new Date(e.timestamp).toLocaleTimeString()}</span>
          <span className="text-[var(--accent)] shrink-0">{e.nodeId}</span>
          <span className="font-semibold shrink-0">{e.type}</span>
          <span className="text-[var(--muted)] truncate">{JSON.stringify(e.data)}</span>
        </div>
      ))}
    </div>
  );
}
