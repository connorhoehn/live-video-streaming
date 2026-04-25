// StatsCard — three-card layout from /admin/watch.html: Connection, Media, Pod.

import type { WhepConnectionState, WhepStats, WhepPodInfo } from '../../hooks/useWhep';

interface Props {
  conn: WhepConnectionState;
  stats: WhepStats;
  pod: WhepPodInfo;
}

export function StatsCard({ conn, stats, pod }: Props) {
  return (
    <div className="watch-details">
      <div className="watch-card">
        <h4>Connection</h4>
        <div className="stat"><span>ICE</span><code>{conn.ice}</code></div>
        <div className="stat"><span>DTLS</span><code>{stats.dtlsState}</code></div>
        <div className="stat"><span>Peer</span><code>{conn.conn}</code></div>
      </div>
      <div className="watch-card">
        <h4>Media</h4>
        <div className="stat"><span>Bitrate</span><code>{stats.bitrate}</code></div>
        <div className="stat"><span>FPS</span><code>{stats.fps ?? '—'}</code></div>
        <div className="stat"><span>Bytes</span><code>{stats.bytes.toLocaleString()}</code></div>
        <div className="stat"><span>Packets lost</span><code>{stats.packetsLost}</code></div>
      </div>
      <div className="watch-card">
        <h4>Pod</h4>
        <div className="stat"><span>Serving</span><code>{pod.nodeId ?? '—'}</code></div>
        <div className="stat"><span>WHEP endpoint</span><code className="watch-url">{pod.url ?? '—'}</code></div>
      </div>
    </div>
  );
}
