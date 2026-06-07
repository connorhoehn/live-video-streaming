// Cluster tab — real-time cluster state via WebSocket events + polling fallback.
// Shows: node membership, pipe topology, resource ownership, and live event log.

import { useCallback } from 'react';
import { api, type ClusterSnapshot, type ClusterSnapshotMember, type DebugState } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';
import { useClusterEvents } from '../../hooks/useClusterEvents';
import { ClusterEventLog } from '../../components/ClusterEventLog';
import { IntegrationHealth } from './IntegrationHealth';

const STATUS_TONE: Record<string, string> = {
  ALIVE: '#1f8a4c',
  SUSPECT: '#b58900',
  DEAD: '#c0392b',
};

function StatusPill({ status }: { status: string }) {
  const tone = STATUS_TONE[status] || '#777';
  return (
    <span
      className="inline-block px-2 py-0.5 rounded-full text-white text-[11px] font-semibold tracking-wide"
      style={{ background: tone }}
      aria-label={`status ${status}`}
    >
      {status}
    </span>
  );
}

function Tile({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="flex-1 min-w-[140px] p-3 border border-[var(--border)] rounded-lg bg-[var(--panel)]">
      <div className="text-[11px] text-[var(--muted)] uppercase tracking-wide">{label}</div>
      <div className="text-xl font-semibold mt-1">{value}</div>
    </div>
  );
}

interface ClusterData {
  snapshot: ClusterSnapshot | null;
  debugState: DebugState | null;
}

async function fetchClusterData(): Promise<ClusterData> {
  const [snapshot, debugState] = await Promise.all([
    api.clusterSnapshot().catch(() => null),
    api.debugState().catch(() => null),
  ]);
  return { snapshot, debugState };
}

export function Cluster() {
  const fetcher = useCallback(() => fetchClusterData(), []);
  const { data, error, loading, refresh } = usePolling<ClusterData>(fetcher, 5000, []);
  const { events, connected } = useClusterEvents();

  const snapshot = data?.snapshot;
  const debugState = data?.debugState;

  if (loading && !data) {
    return <div className="text-[var(--muted)] py-12 text-center">Loading cluster state...</div>;
  }
  if (error && !data) {
    return (
      <div className="text-[var(--muted)] py-12 text-center">
        <p>Cluster state unavailable: {error.message}</p>
        <button onClick={() => { void refresh(); }}>Retry</button>
      </div>
    );
  }

  const members: ClusterSnapshotMember[] = snapshot?.members || [];
  const sortedMembers = [...members].sort((a, b) => a.nodeId.localeCompare(b.nodeId));

  // Pipe topology from debug state
  const meshPipes = debugState?.mesh?.pipes || {};
  const pipeEntries = Object.entries(meshPipes);
  const pipedProducers = debugState?.mesh?.pipedProducers || [];

  // Resource ownership: derive from cluster events (ownership.claimed)
  // and from the snapshot counters
  const ownershipEvents = events
    .filter(e => e.type === 'ownership.claimed' || e.type === 'ownership.released')
    .slice(0, 20);

  return (
    <div>
      {/* Header */}
      <div className="flex items-baseline gap-3 mb-3 flex-wrap">
        <h2 className="m-0 text-sm font-semibold">Cluster</h2>
        <span className="text-[var(--muted)] text-xs">
          source: <strong>{snapshot?.source || 'unknown'}</strong>
          {snapshot?.ts && <> · polled {new Date(snapshot.ts).toLocaleTimeString()}</>}
        </span>
        <span className="text-xs">
          {connected
            ? <span className="text-[#1f8a4c]">ws connected</span>
            : <span className="text-[#b58900]">ws disconnected</span>}
        </span>
        <span className="ml-auto">
          <button
            className="bg-transparent border border-[var(--border)] rounded px-2 py-1 text-xs cursor-pointer hover:bg-[var(--panel2)]"
            onClick={() => { void refresh(); }}
            disabled={loading}
          >
            Refresh
          </button>
        </span>
      </div>

      {/* Tiles */}
      <div className="flex gap-3 flex-wrap mb-4">
        <Tile label="Members" value={members.length} />
        <Tile label="Owned locally" value={snapshot?.ownedLocally ?? 0} />
        <Tile label="Orphaned" value={snapshot?.orphanedTotal ?? 0} />
        <Tile label="Duplicate claims" value={snapshot?.duplicateClaimTotal ?? 0} />
        <Tile label="Locks held" value={snapshot?.lockHeldLocally ?? 0} />
      </div>

      <IntegrationHealth health={snapshot?.integrationHealth ?? null} />

      {/* Two-column layout: Nodes + Pipe Topology */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
        {/* Node membership */}
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
          <h4 className="m-0 mb-2 text-sm font-semibold">Nodes</h4>
          {sortedMembers.length === 0 ? (
            <div className="text-[var(--muted)] text-xs py-4 text-center">
              {snapshot?.source === 'none'
                ? 'No coordination backend (single-pod dev).'
                : 'No members reported.'}
            </div>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr>
                  <th className="text-left py-1 border-b border-[var(--border)]">Node</th>
                  <th className="text-left py-1 border-b border-[var(--border)]">Status</th>
                </tr>
              </thead>
              <tbody>
                {sortedMembers.map((m) => (
                  <tr key={m.nodeId}>
                    <td className="py-1.5 border-b border-[var(--border)]"><code className="text-xs">{m.nodeId}</code></td>
                    <td className="py-1.5 border-b border-[var(--border)]"><StatusPill status={m.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Pipe Topology */}
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
          <h4 className="m-0 mb-2 text-sm font-semibold">Pipe Topology</h4>
          {pipeEntries.length === 0 && pipedProducers.length === 0 ? (
            <div className="text-[var(--muted)] text-xs py-4 text-center">
              No active pipe transports.
            </div>
          ) : (
            <div>
              {pipeEntries.length > 0 && (
                <table className="w-full text-xs mb-2">
                  <thead>
                    <tr>
                      <th className="text-left py-1 border-b border-[var(--border)]">Remote Node</th>
                      <th className="text-left py-1 border-b border-[var(--border)]">Transport</th>
                      <th className="text-left py-1 border-b border-[var(--border)]">Failures</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pipeEntries.map(([remoteId, info]) => (
                      <tr key={remoteId}>
                        <td className="py-1 border-b border-[var(--border)]">
                          <code className="text-xs">{debugState?.nodeId || '?'}</code>
                          <span className="text-[var(--muted)] mx-1">&rarr;</span>
                          <code className="text-xs">{remoteId}</code>
                        </td>
                        <td className="py-1 border-b border-[var(--border)] font-mono text-[10px] text-[var(--muted)]">
                          {info.transportId ? info.transportId.slice(0, 8) + '...' : '-'}
                        </td>
                        <td className="py-1 border-b border-[var(--border)]">
                          <span className={info.failures && info.failures > 0 ? 'text-[var(--red)]' : 'text-[var(--muted)]'}>
                            {info.failures ?? 0}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {pipedProducers.length > 0 && (
                <div className="mt-2">
                  <div className="text-[var(--muted)] text-[10px] uppercase tracking-wide mb-1">Piped Producers ({pipedProducers.length})</div>
                  <div className="max-h-32 overflow-y-auto">
                    {pipedProducers.map((p) => (
                      <div key={p.id} className="flex gap-2 text-[11px] py-0.5 border-b border-[var(--border)] last:border-0">
                        <span className="text-[var(--accent)]">{p.sourceNode}</span>
                        <span className="text-[var(--muted)]">{p.kind}</span>
                        <span className="text-[var(--muted)] truncate">{p.roomId}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Resource Ownership */}
      {ownershipEvents.length > 0 && (
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)] mb-4">
          <h4 className="m-0 mb-2 text-sm font-semibold">Resource Ownership (recent events)</h4>
          <div className="max-h-40 overflow-y-auto">
            <table className="w-full text-xs">
              <thead>
                <tr>
                  <th className="text-left py-1 border-b border-[var(--border)]">Time</th>
                  <th className="text-left py-1 border-b border-[var(--border)]">Event</th>
                  <th className="text-left py-1 border-b border-[var(--border)]">Resource</th>
                  <th className="text-left py-1 border-b border-[var(--border)]">Owner</th>
                </tr>
              </thead>
              <tbody>
                {ownershipEvents.map((e, i) => (
                  <tr key={i}>
                    <td className="py-1 border-b border-[var(--border)] text-[var(--muted)]">
                      {new Date(e.timestamp).toLocaleTimeString()}
                    </td>
                    <td className="py-1 border-b border-[var(--border)]">
                      <span className={e.type === 'ownership.claimed' ? 'text-[#1f8a4c]' : 'text-[#b58900]'}>
                        {e.type === 'ownership.claimed' ? 'claimed' : 'released'}
                      </span>
                    </td>
                    <td className="py-1 border-b border-[var(--border)]">
                      <code className="text-[10px]">{(e.data.resourceId as string) || '-'}</code>
                    </td>
                    <td className="py-1 border-b border-[var(--border)]">
                      <code className="text-[10px]">{(e.data.ownerNodeId as string) || e.nodeId}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Live Event Stream */}
      <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
        <h4 className="m-0 mb-2 text-sm font-semibold">
          Event Stream
          <span className="text-[var(--muted)] text-xs font-normal ml-2">
            ({events.length} event{events.length !== 1 ? 's' : ''})
          </span>
        </h4>
        <ClusterEventLog events={events} />
      </div>
    </div>
  );
}
