import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Button, Chip, type ChipTone } from '@connorhoehn/ui-components/shared';
import { cn } from '../../lib/cn';
import { api, type Channel } from '../../lib/api';
import { getKey, deleteKey, saveKey } from '../../lib/storage';
import type { UseChannelsResult } from '../../hooks/useChannels';
import { useUI } from '../../components/UIProvider';
import { NewChannelForm } from './NewChannelForm';
import { usePlaybackToken, withPlaybackToken } from '../../hooks/usePlaybackToken';
import { ChannelModal } from './ChannelModal';

const shortArn = (a: string) => a.split('/').slice(-2).join('/');

interface Props {
  channels: UseChannelsResult;
  search: string;
  onSearch: (s: string) => void;
}

export function Channels({ channels, search, onSearch }: Props) {
  const { notify, confirmAction } = useUI();
  const [statusFilter, setStatusFilter] = useState<'all' | 'live' | 'idle'>('all');
  const [openArn, setOpenArn] = useState<string | null>(null);
  const [busyAct, setBusyAct] = useState<string | null>(null);

  const ts = useMemo(() => Date.now(), [channels.lastPolledAt]);

  function producersFor(arn: string) {
    return channels.producers.filter(p => p.roomId === arn);
  }
  function statusOf(ch: Channel): 'live' | 'idle' | 'pending' | 'error' {
    if (ch._error) return 'error';
    if (ch._optimistic) return 'pending';
    return producersFor(ch.arn).length > 0 ? 'live' : 'idle';
  }

  const list = channels.channels.filter(ch => {
    const q = search.trim().toLowerCase();
    if (q) {
      const hay = `${ch.name || ''} ${ch.arn || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (statusFilter !== 'all') {
      const s = statusOf(ch);
      if (statusFilter === 'live' && s !== 'live') return false;
      if (statusFilter === 'idle' && (s === 'live' || s === 'pending')) return false;
    }
    return true;
  });

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      notify('Copied to clipboard', 'success');
    } catch {
      // Fallback: select-and-copy via a hidden textarea
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); notify('Copied to clipboard', 'success'); }
      catch { notify('Copy failed', 'error'); }
      finally { document.body.removeChild(ta); }
    }
  }

  async function rotate(arn: string) {
    // TODO: replace with shared ConfirmModal once available
    const ch = channels.channels.find(c => c.arn === arn);
    if (!(await confirmAction({
      title: 'Rotate stream key?',
      body: `Existing publishers using the old key for "${ch?.name || shortArn(arn)}" will be disconnected immediately.`,
    }))) return;
    setBusyAct(`rotate:${arn}`);
    try {
      const updated = await api.rotateKey(arn);
      if (updated.streamKey) saveKey(arn, updated.streamKey);
      notify('Stream key rotated', 'success');
      void channels.refresh();
    } catch (e) { notify('Rotate failed: ' + (e as Error).message, 'error'); }
    finally { setBusyAct(null); }
  }

  async function deleteChannel(arn: string) {
    const ch = channels.channels.find(c => c.arn === arn);
    if (!(await confirmAction({
      title: 'Delete channel?',
      body: `"${ch?.name || shortArn(arn)}" and any active publishers will be terminated. This cannot be undone.`,
    }))) return;
    const snapshot = ch;
    channels.removeChannel(arn);
    setBusyAct(`delete:${arn}`);
    try {
      await api.deleteChannel(arn);
      deleteKey(arn);
      notify('Channel deleted', 'success');
    } catch (e) {
      // rollback
      if (snapshot) channels.upsertChannel(snapshot);
      notify('Delete failed: ' + (e as Error).message, 'error');
    } finally { setBusyAct(null); }
  }

  if (channels.channels.length === 0) {
    return (
      <>
        <div className="flex gap-2 mb-3 items-center flex-wrap">
          <NewChannelForm channels={channels} onCreated={() => void channels.refresh()} />
          <span className="flex-1" />
        </div>
        <div className="py-10 px-5 text-center text-[var(--muted)] bg-[var(--panel)] border border-[var(--border)] rounded-md">
          <h3 className="m-0 mb-1.5 text-[var(--text)] text-base font-semibold">No channels yet</h3>
          <p className="m-0 mb-3.5">Click "+ New Channel" to create one and get an ingest URL + stream key.</p>
        </div>
      </>
    );
  }

  const dotBase = 'inline-block w-2 h-2 rounded-full shrink-0';
  const dotLive = 'bg-[var(--green)] shadow-[0_0_8px_var(--green)] animate-[pulse_1.6s_ease-in-out_infinite]';
  const dotIdle = 'bg-[#4a5260]';
  const btnLink = 'inline-flex items-center gap-1.5 bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 py-1.5 rounded-md text-[13px] cursor-pointer no-underline hover:bg-[var(--row-hover)] hover:border-[#3a414d]';

  return (
    <>
      <div className="flex gap-2 mb-3 items-center flex-wrap">
        <NewChannelForm channels={channels} onCreated={() => void channels.refresh()} />
        <span className="flex-1" />
        <div className="relative">
          <input
            id="search-box"
            className="bg-[var(--panel)] border border-[var(--border)] text-[var(--text)] px-2.5 py-1.5 rounded-[5px] w-60 pr-9 focus:outline-none focus:border-[var(--accent)]"
            placeholder="search name or ARN"
            value={search}
            onChange={e => onSearch(e.target.value)}
          />
          <span className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none inline-block px-1.5 py-px bg-[var(--kbd-bg)] border border-[var(--border)] border-b-2 rounded font-mono text-[11px] text-[var(--muted)]">/</span>
        </div>
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as 'all' | 'live' | 'idle')}>
          <option value="all">All statuses</option>
          <option value="live">Live only</option>
          <option value="idle">Idle only</option>
        </select>
        <span className="text-[var(--muted)] text-xs">
          {channels.channels.length === list.length
            ? `${channels.channels.length} channel(s)`
            : `${list.length} of ${channels.channels.length} channel(s)`}
        </span>
      </div>

      {list.length === 0 ? (
        <div className="py-10 px-5 text-center text-[var(--muted)] bg-[var(--panel)] border border-[var(--border)] rounded-md">
          <h3 className="m-0 mb-1.5 text-[var(--text)] text-base font-semibold">No matches</h3>
          <p className="m-0 mb-3.5">No channels match the current search/filter.</p>
          <Button variant="ghost" size="sm" onClick={() => { onSearch(''); setStatusFilter('all'); }}>Clear filters</Button>
        </div>
      ) : (
        <table className="bg-[var(--panel)] border border-[var(--border)] rounded-md overflow-hidden [&_th]:bg-[var(--panel2)] [&_th]:font-semibold [&_th]:text-xs [&_th]:uppercase [&_th]:text-[var(--muted)] [&_th]:tracking-wider [&_th]:px-2.5 [&_th]:py-2 [&_th]:text-left [&_th]:border-b [&_th]:border-[var(--border)] [&_td]:px-2.5 [&_td]:py-2 [&_td]:text-left [&_td]:border-b [&_td]:border-[var(--border)] [&_td]:align-middle [&_tbody_tr:nth-child(even)]:bg-[var(--panel2)] [&_tbody_tr:hover]:bg-[var(--row-hover)] [&_tbody_tr:last-child_td]:border-b-0">
          <thead><tr>
            <th>Preview</th><th>Name / ARN</th><th>Status</th><th>Viewers</th>
            <th>Watch</th><th>Stream Key</th><th>Actions</th>
          </tr></thead>
          <tbody>
            {list.map(ch => {
              const prods = producersFor(ch.arn);
              const s = statusOf(ch);
              const haveKey = !!getKey(ch.arn);
              const cachedKey = getKey(ch.arn) || '';
              const isLive = s === 'live';
              // Null is NOT zero. `GET /api/channels/:arn` sets
              // `concurrent_viewers` from ViewerTracker.getViewerCount, which
              // returns null whenever it could not measure — no redis client,
              // or a throw. Defaulting that to 0 reported "nobody is watching"
              // about a channel nobody had counted, which is the one thing an
              // operator dashboard must never invent. The table already knows
              // how to say "no answer": it renders an em dash when the channel
              // is not live. Unknown gets the same treatment.
              const rawViewers = (ch as any).concurrent_viewers;
              const viewers = typeof rawViewers === 'number' && Number.isFinite(rawViewers)
                ? rawViewers
                : null;
              const arnParam = encodeURIComponent(ch.arn);
              return (
                <tr key={ch.arn} className={ch._optimistic ? 'opacity-55' : ''}>
                  <td>
                    {ch._optimistic
                      ? <div className="w-20 h-[45px] inline-block text-[var(--muted)] text-center leading-[45px] text-[10px] border border-[var(--border)] rounded-[3px] bg-black">pending</div>
                      : <ThumbCell arn={ch.arn} ts={ts} />}
                  </td>
                  <td><Link to={`/channels/${arnParam}`} className="no-underline hover:underline text-inherit"><strong>{ch.name}</strong><br /><span className="text-[var(--muted)] text-xs font-mono">{shortArn(ch.arn)}</span></Link></td>
                  <td><StatusBadge status={s} count={isLive ? prods.length : null} /></td>
                  <td>
                    {isLive && viewers !== null
                      ? <span className="font-semibold tabular-nums">{viewers}</span>
                      : <span
                          className="text-[var(--muted)] text-xs"
                          title={isLive ? 'Viewer count unavailable — not measured' : undefined}
                        >—</span>}
                  </td>
                  <td>
                    <div className="flex gap-1 flex-wrap">
                      <Link to={`/channels/${arnParam}/watch`} className={cn(btnLink, isLive && 'font-semibold')} title="Watch (WebRTC, real-time)">
                        <span className={cn(dotBase, 'w-1.5 h-1.5', isLive ? dotLive : dotIdle)} /> WebRTC
                      </Link>
                      <Link to={`/channels/${arnParam}/hls`} className={cn(btnLink, isLive && 'font-semibold')} title="Watch (LL-HLS, near-real-time)">
                        <span className={cn(dotBase, 'w-1.5 h-1.5', isLive ? dotLive : dotIdle)} /> HLS
                      </Link>
                      <Link to={`/channels/${arnParam}/studio`} className={btnLink} title="Open Studio to publish">
                        Publish
                      </Link>
                    </div>
                  </td>
                  <td>
                    {haveKey
                      ? <code className="cursor-pointer hover:text-[var(--accent)]" onClick={() => void copy(cachedKey)}>sk_•••{cachedKey.slice(-6)}</code>
                      : <span className="text-[var(--muted)] text-xs">unknown</span>}
                  </td>
                  <td>
                    <div className="flex gap-1 flex-wrap">
                      <Link to={`/channels/${arnParam}`} className="inline-flex items-center gap-1.5 bg-[var(--panel2)] border border-[var(--border)] text-[var(--text)] px-3 py-1.5 rounded-md text-[13px] no-underline hover:bg-[var(--row-hover)]">Details</Link>
                      <Button variant="ghost" size="sm" disabled={!!ch._optimistic || busyAct === `rotate:${ch.arn}`} onClick={() => void rotate(ch.arn)}>
                        {busyAct === `rotate:${ch.arn}` ? <span className="inline-block w-3 h-3 border-2 border-current border-r-transparent rounded-full animate-spin" /> : null}Rotate
                      </Button>
                      <Button variant="danger" size="sm" disabled={busyAct === `delete:${ch.arn}`} onClick={() => void deleteChannel(ch.arn)}>
                        {busyAct === `delete:${ch.arn}` ? <span className="inline-block w-3 h-3 border-2 border-current border-r-transparent rounded-full animate-spin" /> : null}Delete
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {openArn ? (
        <ChannelModal
          arn={openArn}
          producers={channels.producers}
          onClose={() => setOpenArn(null)}
          onChange={() => void channels.refresh()}
        />
      ) : null}
    </>
  );
}

function StatusBadge({ status, count }: { status: 'live' | 'idle' | 'pending' | 'error'; count: number | null }) {
  const tone: ChipTone =
    status === 'live'    ? 'success' :
    status === 'error'   ? 'danger'  :
    status === 'pending' ? 'warning' :
                           'neutral';
  const label =
    status === 'live' && count != null ? `live (${count})` :
    status;
  return (
    <Chip tone={tone} size="sm" dot={status === 'live' || status === 'pending' ? 'pulse' : 'static'}>
      {label}
    </Chip>
  );
}

function ThumbCell({ arn, ts }: { arn: string; ts: number }) {
  const [broken, setBroken] = useState(false);
  // The live thumbnail needs a credential for the channel; <img> cannot send
  // a header, so it carries a playback token.
  const token = usePlaybackToken(arn);
  if (!token) return <span className="w-20 h-[45px] inline-block bg-black border border-[var(--border)] rounded-[3px]" />;
  if (broken) return <span className="w-20 h-[45px] inline-block text-[var(--muted)] text-center leading-[45px] text-[10px] border border-[var(--border)] rounded-[3px] bg-black">no preview</span>;
  return (
    <img
      className="w-20 h-[45px] object-cover bg-black border border-[var(--border)] rounded-[3px]"
      src={withPlaybackToken(`/api/channels/${encodeURIComponent(arn)}/thumbnail.jpg?t=${ts}`, token)}
      onError={() => setBroken(true)}
      alt=""
    />
  );
}
