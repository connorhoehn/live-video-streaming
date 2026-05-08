import { useParams, Link } from 'react-router';
import { useCallback } from 'react';
import { proxyFetch } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';
import { useClusterEvents } from '../../hooks/useClusterEvents';

interface NodeState {
  nodeId: string;
  rooms: any[];
  transports: any[];
  mesh: { pipes: Record<string, any>; pipedProducers: any[] };
  health: any;
}

async function fetchNodeState(nodeId: string): Promise<NodeState> {
  const isSelf = nodeId === 'self';
  let debugState: any;
  let health: any;

  if (isSelf) {
    [debugState, health] = await Promise.all([
      fetch('/api/debug/state', { headers: { Authorization: `Bearer ${localStorage.getItem('admin-bearer') || 'admin'}` } }).then(r => r.json()).catch(() => null),
      fetch('/api/health', { headers: { Authorization: `Bearer ${localStorage.getItem('admin-bearer') || 'admin'}` } }).then(r => r.json()).catch(() => null),
    ]);
  } else {
    [debugState, health] = await Promise.all([
      proxyFetch<any>(nodeId, '/api/debug/state'),
      proxyFetch<any>(nodeId, '/api/health'),
    ]);
  }

  return {
    nodeId,
    rooms: debugState?.rooms || [],
    transports: debugState?.transports || [],
    mesh: debugState?.mesh || { pipes: {}, pipedProducers: [] },
    health,
  };
}

export function NodeDetail() {
  const { nodeId } = useParams();
  const id = nodeId || 'unknown';
  const { events } = useClusterEvents({ scope: 'node', id });

  const fetcher = useCallback(() => fetchNodeState(id), [id]);
  const { data, loading, error } = usePolling<NodeState>(fetcher, 5000, [id]);

  const nodeEvents = events.filter(e => e.nodeId === id).slice(0, 30);

  if (loading && !data) {
    return <div className="text-[var(--muted)] py-12 text-center">Loading node state for {id}...</div>;
  }
  if (error && !data) {
    return <div className="text-[var(--muted)] py-12 text-center">Failed to load node: {error.message}</div>;
  }

  const state = data!;
  const pipeEntries = Object.entries(state.mesh?.pipes || {});

  return (
    <div>
      <div className="flex items-center gap-3 mb-4">
        <h2 className="m-0 text-base font-semibold">{id}</h2>
        {state.health && (
          <span className="inline-block px-2 py-0.5 rounded-full text-white text-[11px] font-semibold" style={{ background: '#1f8a4c' }}>up</span>
        )}
      </div>

      {/* Health */}
      {state.health && (
        <div className="flex gap-3 flex-wrap mb-4">
          <Tile label="CPU" value={state.health.cpu ?? '–'} />
          <Tile label="Memory" value={state.health.memory ?? '–'} />
          <Tile label="Transports" value={state.health.transports?.transports ?? state.transports.length} />
          <Tile label="Producers" value={state.health.transports?.producers ?? '–'} />
          <Tile label="Consumers" value={state.health.transports?.consumers ?? '–'} />
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
        {/* Rooms */}
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
          <h4 className="m-0 mb-2 text-sm font-semibold">Rooms ({state.rooms.length})</h4>
          {state.rooms.length === 0 ? (
            <div className="text-[var(--muted)] text-xs py-4 text-center">No active rooms.</div>
          ) : (
            <div className="space-y-1 max-h-60 overflow-y-auto">
              {state.rooms.map((r: any) => (
                <Link
                  key={r.id || r.roomId}
                  to={`/channels/${encodeURIComponent(r.id || r.roomId)}`}
                  className="block text-xs p-1.5 rounded hover:bg-[var(--panel2)] no-underline"
                >
                  <code className="text-[var(--accent)]">{(r.id || r.roomId || '').split('/').slice(-2).join('/')}</code>
                  <span className="text-[var(--muted)] ml-2">{r.participants?.length ?? 0} participants</span>
                </Link>
              ))}
            </div>
          )}
        </div>

        {/* Pipe Topology */}
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
          <h4 className="m-0 mb-2 text-sm font-semibold">Pipes ({pipeEntries.length})</h4>
          {pipeEntries.length === 0 ? (
            <div className="text-[var(--muted)] text-xs py-4 text-center">No pipe transports.</div>
          ) : (
            <table className="w-full text-xs">
              <thead><tr>
                <th className="text-left py-1 border-b border-[var(--border)]">Remote Node</th>
                <th className="text-left py-1 border-b border-[var(--border)]">Transport</th>
              </tr></thead>
              <tbody>
                {pipeEntries.map(([remoteId, info]) => (
                  <tr key={remoteId}>
                    <td className="py-1 border-b border-[var(--border)]">
                      <Link to={`/nodes/${remoteId}`} className="text-[var(--accent)] no-underline hover:underline">
                        <code className="text-xs">{remoteId}</code>
                      </Link>
                    </td>
                    <td className="py-1 border-b border-[var(--border)] font-mono text-[10px] text-[var(--muted)]">
                      {info.transportId ? info.transportId.slice(0, 8) + '...' : '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Transports */}
      <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)] mb-4">
        <h4 className="m-0 mb-2 text-sm font-semibold">Transports ({state.transports.length})</h4>
        {state.transports.length === 0 ? (
          <div className="text-[var(--muted)] text-xs py-4 text-center">No active transports.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead><tr>
                <th className="text-left py-1 border-b border-[var(--border)]">ID</th>
                <th className="text-left py-1 border-b border-[var(--border)]">DTLS</th>
                <th className="text-left py-1 border-b border-[var(--border)]">ICE</th>
                <th className="text-left py-1 border-b border-[var(--border)]">Room</th>
                <th className="text-left py-1 border-b border-[var(--border)]">Age</th>
              </tr></thead>
              <tbody>
                {state.transports.slice(0, 50).map((t: any) => (
                  <tr key={t.id}>
                    <td className="py-1 border-b border-[var(--border)]"><code className="text-[10px]">{t.id?.slice(0, 12)}...</code></td>
                    <td className="py-1 border-b border-[var(--border)]">
                      <span className={t.dtlsState === 'connected' ? 'text-[#1f8a4c]' : t.dtlsState === 'failed' ? 'text-[#c0392b]' : 'text-[var(--muted)]'}>
                        {t.dtlsState || '–'}
                      </span>
                    </td>
                    <td className="py-1 border-b border-[var(--border)]">
                      <span className={t.iceState === 'connected' || t.iceState === 'completed' ? 'text-[#1f8a4c]' : 'text-[var(--muted)]'}>
                        {t.iceState || '–'}
                      </span>
                    </td>
                    <td className="py-1 border-b border-[var(--border)]"><code className="text-[10px] text-[var(--muted)]">{t.roomId ? t.roomId.split('/').slice(-2).join('/') : '–'}</code></td>
                    <td className="py-1 border-b border-[var(--border)] text-[var(--muted)]">{t.ageMs ? `${(t.ageMs / 1000).toFixed(0)}s` : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Node Events */}
      {nodeEvents.length > 0 && (
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
          <h4 className="m-0 mb-2 text-sm font-semibold">Recent Events ({nodeEvents.length})</h4>
          <div className="max-h-48 overflow-y-auto text-xs space-y-0.5">
            {nodeEvents.map((e, i) => (
              <div key={i} className="flex gap-2 py-0.5 border-b border-[var(--border)] last:border-0">
                <span className="text-[var(--muted)] shrink-0">{new Date(e.timestamp).toLocaleTimeString()}</span>
                <span className="text-[var(--accent)]">{e.type}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Tile({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="flex-1 min-w-[120px] p-3 border border-[var(--border)] rounded-lg bg-[var(--panel)]">
      <div className="text-[11px] text-[var(--muted)] uppercase tracking-wide">{label}</div>
      <div className="text-xl font-semibold mt-1">{value}</div>
    </div>
  );
}
