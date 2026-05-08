import { useParams, Link } from 'react-router';
import { useCallback } from 'react';
import { api, type Producer, type Recording } from '../../lib/api';
import { usePolling } from '../../hooks/usePolling';
import { useClusterEvents } from '../../hooks/useClusterEvents';

const shortArn = (a: string) => a.split('/').slice(-2).join('/');

interface ChannelState {
  producers: Producer[];
  recordings: Recording[];
  debugState: any;
}

export function ChannelDetail() {
  const { arn: rawArn } = useParams();
  const arn = rawArn ? decodeURIComponent(rawArn) : '';
  const { events } = useClusterEvents({ scope: 'channel', id: arn });

  const fetcher = useCallback(async (): Promise<ChannelState> => {
    const [producers, recordings, debugState] = await Promise.all([
      api.listProducers().then(ps => ps.filter(p => p.roomId === arn)).catch(() => []),
      api.listRecordings(arn).catch(() => []),
      api.debugState().catch(() => null),
    ]);
    return { producers, recordings, debugState };
  }, [arn]);

  const { data, loading } = usePolling<ChannelState>(fetcher, 5000, [arn]);
  const producers = data?.producers || [];
  const recordings = data?.recordings || [];
  const debugState = data?.debugState;

  const roomState = debugState?.rooms?.find((r: any) => r.id === arn || r.roomId === arn);
  const arnParam = encodeURIComponent(arn);

  const channelEvents = events.filter(e => e.data?.roomId === arn || e.data?.channelArn === arn).slice(0, 30);

  if (!arn) return <div className="text-[var(--muted)] py-12 text-center">No channel specified.</div>;

  return (
    <div>
      <div className="flex items-center gap-3 mb-4 flex-wrap">
        <h2 className="m-0 text-base font-semibold">{shortArn(arn)}</h2>
        <code className="text-[var(--muted)] text-xs">{arn}</code>
        <span className="flex-1" />
        <div className="flex gap-2">
          <Link to={`/channels/${arnParam}/studio`} className="inline-flex items-center gap-1.5 bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 py-1.5 rounded-md text-[13px] no-underline hover:bg-[var(--row-hover)]">Studio</Link>
          <Link to={`/channels/${arnParam}/watch`} className="inline-flex items-center gap-1.5 bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 py-1.5 rounded-md text-[13px] no-underline hover:bg-[var(--row-hover)]">Watch (WebRTC)</Link>
          <Link to={`/channels/${arnParam}/hls`} className="inline-flex items-center gap-1.5 bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 py-1.5 rounded-md text-[13px] no-underline hover:bg-[var(--row-hover)]">Watch (HLS)</Link>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
        {/* Producers */}
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
          <h4 className="m-0 mb-2 text-sm font-semibold">Producers ({producers.length})</h4>
          {producers.length === 0 ? (
            <div className="text-[var(--muted)] text-xs py-4 text-center">No active producers — channel is idle.</div>
          ) : (
            <table className="w-full text-xs">
              <thead><tr>
                <th className="text-left py-1 border-b border-[var(--border)]">ID</th>
                <th className="text-left py-1 border-b border-[var(--border)]">Kind</th>
                <th className="text-left py-1 border-b border-[var(--border)]">Participant</th>
              </tr></thead>
              <tbody>
                {producers.map(p => (
                  <tr key={p.id}>
                    <td className="py-1 border-b border-[var(--border)]"><code className="text-[10px]">{p.id?.slice(0, 12)}...</code></td>
                    <td className="py-1 border-b border-[var(--border)]">{p.kind}</td>
                    <td className="py-1 border-b border-[var(--border)]"><code className="text-[10px]">{p.participantId}</code></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Room State */}
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
          <h4 className="m-0 mb-2 text-sm font-semibold">Room State</h4>
          {!roomState ? (
            <div className="text-[var(--muted)] text-xs py-4 text-center">No room data available{loading ? ' (loading...)' : ''}.</div>
          ) : (
            <div className="text-xs space-y-1">
              <div className="flex justify-between"><span className="text-[var(--muted)]">Participants</span><span>{roomState.participants?.length ?? 0}</span></div>
              <div className="flex justify-between"><span className="text-[var(--muted)]">Consumers</span><span>{roomState.consumers ?? 0}</span></div>
              <div className="flex justify-between"><span className="text-[var(--muted)]">Transports</span><span>{roomState.transports ?? 0}</span></div>
            </div>
          )}
        </div>
      </div>

      {/* Recordings */}
      <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)] mb-4">
        <h4 className="m-0 mb-2 text-sm font-semibold">Recordings ({recordings.length})</h4>
        {recordings.length === 0 ? (
          <div className="text-[var(--muted)] text-xs py-4 text-center">No recordings for this channel.</div>
        ) : (
          <table className="w-full text-xs">
            <thead><tr>
              <th className="text-left py-1 border-b border-[var(--border)]">ID</th>
              <th className="text-left py-1 border-b border-[var(--border)]">Started</th>
              <th className="text-left py-1 border-b border-[var(--border)]">Duration</th>
            </tr></thead>
            <tbody>
              {recordings.slice(0, 10).map(r => (
                <tr key={r.recordingId || r.id}>
                  <td className="py-1 border-b border-[var(--border)]"><code className="text-[10px]">{(r.recordingId || r.id || '').slice(0, 20)}</code></td>
                  <td className="py-1 border-b border-[var(--border)]">{r.startedAt ? new Date(r.startedAt).toLocaleString() : '–'}</td>
                  <td className="py-1 border-b border-[var(--border)]">{r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Channel Events */}
      {channelEvents.length > 0 && (
        <div className="border border-[var(--border)] rounded-lg p-3 bg-[var(--panel)]">
          <h4 className="m-0 mb-2 text-sm font-semibold">Recent Events ({channelEvents.length})</h4>
          <div className="max-h-48 overflow-y-auto text-xs space-y-0.5">
            {channelEvents.map((e, i) => (
              <div key={i} className="flex gap-2 py-0.5 border-b border-[var(--border)] last:border-0">
                <span className="text-[var(--muted)] shrink-0">{new Date(e.timestamp).toLocaleTimeString()}</span>
                <span className="text-[var(--accent)]">{e.type}</span>
                <span className="text-[var(--muted)] truncate">{e.nodeId}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
