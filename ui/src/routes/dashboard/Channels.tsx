// Channels tab — table + mobile card list of channels with optimistic CRUD
// and an inline "+ New Channel" form. Polls every 5s while visible.

import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '@connorhoehn/ui-components/shared';
import { api, type Channel } from '../../lib/api';
import { getKey, deleteKey, saveKey } from '../../lib/storage';
import type { UseChannelsResult } from '../../hooks/useChannels';
import { useUI } from '../../components/UIProvider';
import { NewChannelForm } from './NewChannelForm';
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
        <div className="dash-toolbar">
          <NewChannelForm channels={channels} onCreated={() => void channels.refresh()} />
          <span className="muted" />
          <span className="grow" />
        </div>
        <div className="empty-state">
          <h3>No channels yet</h3>
          <p>Click "+ New Channel" to create one and get an ingest URL + stream key.</p>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="dash-toolbar">
        <NewChannelForm channels={channels} onCreated={() => void channels.refresh()} />
        <span className="grow" />
        <div style={{ position: 'relative' }}>
          <input
            id="search-box"
            placeholder="search name or ARN"
            style={{ width: 240, paddingRight: 36 }}
            value={search}
            onChange={e => onSearch(e.target.value)}
          />
          <span className="kbd" style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}>/</span>
        </div>
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as 'all' | 'live' | 'idle')}>
          <option value="all">All statuses</option>
          <option value="live">Live only</option>
          <option value="idle">Idle only</option>
        </select>
        <span className="muted">
          {channels.channels.length === list.length
            ? `${channels.channels.length} channel(s)`
            : `${list.length} of ${channels.channels.length} channel(s)`}
        </span>
      </div>

      {list.length === 0 ? (
        <div className="empty-state">
          <h3>No matches</h3>
          <p>No channels match the current search/filter.</p>
          <Button variant="ghost" size="sm" onClick={() => { onSearch(''); setStatusFilter('all'); }}>Clear filters</Button>
        </div>
      ) : (
        <div className="dash">
          <table className="channels-table">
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
                const viewers = (ch as any).concurrent_viewers ?? 0;
                const arnParam = encodeURIComponent(ch.arn);
                return (
                  <tr key={ch.arn} className={ch._optimistic ? 'optimistic' : ''}>
                    <td>
                      {ch._optimistic
                        ? <div className="thumb empty">pending</div>
                        : <ThumbCell arn={ch.arn} ts={ts} />}
                    </td>
                    <td><strong>{ch.name}</strong><br /><span className="muted mono">{shortArn(ch.arn)}</span></td>
                    <td><StatusBadge status={s} count={isLive ? prods.length : null} /></td>
                    <td>
                      {isLive
                        ? <span className="viewer-count">{viewers}</span>
                        : <span className="muted">—</span>}
                    </td>
                    <td>
                      <div className="btn-row">
                        <Link to={`/watch?arn=${arnParam}`} className={`btn btn-watch ${isLive ? 'live' : ''}`} title="Watch (WebRTC, real-time)">
                          <span className={`dot ${isLive ? 'live' : 'idle'}`} /> WebRTC
                        </Link>
                        <Link to={`/hls?arn=${arnParam}`} className={`btn btn-watch ${isLive ? 'live' : ''}`} title="Watch (LL-HLS, near-real-time)">
                          <span className={`dot ${isLive ? 'live' : 'idle'}`} /> HLS
                        </Link>
                        <Link to={`/studio?arn=${arnParam}`} className="btn" title="Open Studio to publish">
                          Publish
                        </Link>
                      </div>
                    </td>
                    <td>
                      {haveKey
                        ? <code className="copy" onClick={() => void copy(cachedKey)}>sk_•••{cachedKey.slice(-6)}</code>
                        : <span className="muted">unknown</span>}
                    </td>
                    <td>
                      <div className="btn-row">
                        <Button variant="ghost" size="sm" disabled={!!ch._optimistic} onClick={() => setOpenArn(ch.arn)}>Configure</Button>
                        <Button variant="ghost" size="sm" disabled={!!ch._optimistic || busyAct === `rotate:${ch.arn}`} onClick={() => void rotate(ch.arn)}>
                          {busyAct === `rotate:${ch.arn}` ? <span className="spinner" /> : null}Rotate
                        </Button>
                        <Button variant="danger" size="sm" disabled={busyAct === `delete:${ch.arn}`} onClick={() => void deleteChannel(ch.arn)}>
                          {busyAct === `delete:${ch.arn}` ? <span className="spinner" /> : null}Delete
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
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
  if (status === 'live')    return <><span className="dot live" />live{count != null ? <span className="muted"> ({count})</span> : null}</>;
  if (status === 'error')   return <><span className="dot error" />error</>;
  if (status === 'pending') return <><span className="dot warn" /><span className="spinner" /> pending</>;
  return <><span className="dot idle" />idle</>;
}

function ThumbCell({ arn, ts }: { arn: string; ts: number }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <span className="thumb empty">no preview</span>;
  return (
    <img
      className="thumb"
      src={`/api/channels/${encodeURIComponent(arn)}/thumbnail.jpg?t=${ts}`}
      onError={() => setBroken(true)}
      alt=""
    />
  );
}
