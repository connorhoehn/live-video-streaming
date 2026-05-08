// StatsCard — three-card layout from /admin/watch.html: Connection, Media, Pod.

import type { WhepConnectionState, WhepStats, WhepPodInfo } from '../../hooks/useWhep';

interface Props {
  conn: WhepConnectionState;
  stats: WhepStats;
  pod: WhepPodInfo;
}

export function StatsCard({ conn, stats, pod }: Props) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
      <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3">
        <h4 className="m-0 mb-2 text-[13px] font-semibold text-[var(--muted)] uppercase tracking-wide">Connection</h4>
        <div className="flex justify-between py-0.5 text-[13px]"><span>ICE</span><code className="text-[var(--accent)] font-mono">{conn.ice}</code></div>
        <div className="flex justify-between py-0.5 text-[13px]"><span>DTLS</span><code className="text-[var(--accent)] font-mono">{stats.dtlsState}</code></div>
        <div className="flex justify-between py-0.5 text-[13px]"><span>Peer</span><code className="text-[var(--accent)] font-mono">{conn.conn}</code></div>
      </div>
      <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3">
        <h4 className="m-0 mb-2 text-[13px] font-semibold text-[var(--muted)] uppercase tracking-wide">Media</h4>
        <div className="flex justify-between py-0.5 text-[13px]"><span>Bitrate</span><code className="text-[var(--accent)] font-mono">{stats.bitrate}</code></div>
        <div className="flex justify-between py-0.5 text-[13px]"><span>FPS</span><code className="text-[var(--accent)] font-mono">{stats.fps ?? '—'}</code></div>
        <div className="flex justify-between py-0.5 text-[13px]"><span>Bytes</span><code className="text-[var(--accent)] font-mono">{stats.bytes.toLocaleString()}</code></div>
        <div className="flex justify-between py-0.5 text-[13px]"><span>Packets lost</span><code className="text-[var(--accent)] font-mono">{stats.packetsLost}</code></div>
      </div>
      <div className="bg-[var(--panel)] border border-[var(--border)] rounded-md p-3">
        <h4 className="m-0 mb-2 text-[13px] font-semibold text-[var(--muted)] uppercase tracking-wide">Pod</h4>
        <div className="flex justify-between py-0.5 text-[13px]"><span>Serving</span><code className="text-[var(--accent)] font-mono">{pod.nodeId ?? '—'}</code></div>
        <div className="flex justify-between py-0.5 text-[13px]"><span>WHEP endpoint</span><code className="text-[var(--accent)] font-mono text-[10px] break-all">{pod.url ?? '—'}</code></div>
      </div>
    </div>
  );
}
