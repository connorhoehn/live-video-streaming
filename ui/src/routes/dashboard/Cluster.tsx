// Cluster tab — surfaces /api/cluster/snapshot every 5s. Members table
// with ALIVE/SUSPECT/DEAD coloured pills, plus 4 numeric tiles for the
// dcore_* counters. Source badge (kernel/redis/none) tells operators
// which path is feeding the data — useful while phase 1 of the
// distributed-core migration is rolling out.

import { api, type ClusterSnapshot, type ClusterSnapshotMember } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';

const STATUS_TONE: Record<string, string> = {
  ALIVE: '#1f8a4c',
  SUSPECT: '#b58900',
  DEAD: '#c0392b',
};

function StatusPill({ status }: { status: string }) {
  const tone = STATUS_TONE[status] || '#777';
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 8px',
        borderRadius: 999,
        background: tone,
        color: '#fff',
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: 0.4,
      }}
      // a11y: include text-equivalent so colour isn't the only signal.
      aria-label={`status ${status}`}
    >
      {status}
    </span>
  );
}

function Tile({ label, value }: { label: string; value: number | string }) {
  return (
    <div
      style={{
        flex: '1 1 160px',
        padding: '12px 16px',
        border: '1px solid var(--border, #ccc)',
        borderRadius: 8,
        background: 'var(--card-bg, transparent)',
      }}
    >
      <div style={{ fontSize: 11, opacity: 0.7, textTransform: 'uppercase', letterSpacing: 0.6 }}>
        {label}
      </div>
      <div style={{ fontSize: 22, fontWeight: 600, marginTop: 4 }}>{value}</div>
    </div>
  );
}

export function Cluster() {
  const { data, error, loading, refresh } = usePolling<ClusterSnapshot>(
    () => api.clusterSnapshot(),
    5000,
    []
  );

  if (loading && !data) {
    return <div className="text-[var(--muted)] py-12 text-center">Loading cluster snapshot…</div>;
  }
  if (error && !data) {
    return (
      <div className="text-[var(--muted)] py-12 text-center">
        <p>Cluster snapshot unavailable: {error.message}</p>
        <button onClick={() => { void refresh(); }}>Retry</button>
      </div>
    );
  }
  if (!data) return null;

  const members: ClusterSnapshotMember[] = data.members || [];
  const sortedMembers = [...members].sort((a, b) => a.nodeId.localeCompare(b.nodeId));

  return (
    <div className="">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 12 }}>
        <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>Cluster</h2>
        <span className="text-[var(--muted)] text-xs">
          source: <strong>{data.source}</strong> · last seen {new Date(data.ts).toLocaleTimeString()}
        </span>
        <span style={{ marginLeft: 'auto' }}>
          <button onClick={() => { void refresh(); }} disabled={loading}>Refresh</button>
        </span>
      </div>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <Tile label="Members" value={members.length} />
        <Tile label="Owned locally" value={data.ownedLocally} />
        <Tile label="Orphaned total" value={data.orphanedTotal} />
        <Tile label="Duplicate-claim total" value={data.duplicateClaimTotal} />
        <Tile label="Locks held locally" value={data.lockHeldLocally} />
      </div>

      {sortedMembers.length === 0 ? (
        <div className="text-[var(--muted)] py-12 text-center">
          {data.source === 'none'
            ? 'No coordination backend wired (single-pod dev).'
            : 'No members reported.'}
        </div>
      ) : (
        <table className="w-full">
          <thead>
            <tr>
              <th style={{ textAlign: 'left' }}>Node</th>
              <th style={{ textAlign: 'left' }}>Status</th>
            </tr>
          </thead>
          <tbody>
            {sortedMembers.map((m) => (
              <tr key={m.nodeId}>
                <td><code>{m.nodeId}</code></td>
                <td><StatusPill status={m.status} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
