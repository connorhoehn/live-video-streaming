import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  Button,
  Chip,
  CollectionPage,
  ImageThumbnail,
  Inline,
  InlinePlaceholder,
  Spinner,
  Stack,
  Text,
  type ChipTone,
  type DataTableColumn,
} from '@connorhoehn/ui-components/shared';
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
  const navigate = useNavigate();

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

  const channelPath = (arn: string) => `/channels/${encodeURIComponent(arn)}`;
  const filtered = search.trim() !== '' || statusFilter !== 'all';
  const clearFilters = () => { onSearch(''); setStatusFilter('all'); };

  const columns: DataTableColumn<Channel>[] = [
    {
      key: 'preview',
      header: 'Preview',
      render: ch => ch._optimistic
        ? <InlinePlaceholder size="xs">pending</InlinePlaceholder>
        : <ThumbCell arn={ch.arn} ts={ts} />,
    },
    {
      key: 'name',
      header: 'Name / ARN',
      getFilterText: ch => `${ch.name || ''} ${ch.arn}`,
      render: ch => (
        <Stack gap="none">
          <Text weight="semibold">{ch.name}</Text>
          <Text size="xs" tone="secondary" className="font-mono">{shortArn(ch.arn)}</Text>
        </Stack>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: ch => {
        const s = statusOf(ch);
        return <StatusBadge status={s} count={s === 'live' ? producersFor(ch.arn).length : null} />;
      },
    },
    {
      key: 'viewers',
      header: 'Viewers',
      numeric: true,
      render: ch => {
        const isLive = statusOf(ch) === 'live';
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
        return isLive && viewers !== null
          ? <Text weight="semibold" tabular>{viewers}</Text>
          : (
            <Text
              size="xs"
              tone="secondary"
              title={isLive ? 'Viewer count unavailable — not measured' : undefined}
            >—</Text>
          );
      },
    },
    {
      key: 'streamKey',
      header: 'Stream Key',
      render: ch => {
        const cachedKey = getKey(ch.arn) || '';
        return cachedKey
          ? (
            <Button variant="link" size="sm" title="Copy stream key" onClick={(e) => { e.stopPropagation(); void copy(cachedKey); }}>
              <Text className="font-mono">sk_•••{cachedKey.slice(-6)}</Text>
            </Button>
          )
          : <Text size="xs" tone="secondary">unknown</Text>;
      },
    },
  ];

  const rowActions = (ch: Channel) => {
    const path = channelPath(ch.arn);
    const rotating = busyAct === `rotate:${ch.arn}`;
    const deleting = busyAct === `delete:${ch.arn}`;
    return (
      <Inline gap="xs">
        <Button variant="secondary" size="sm" title="Watch (WebRTC, real-time)" onClick={() => navigate(`${path}/watch`)}>WebRTC</Button>
        <Button variant="secondary" size="sm" title="Watch (LL-HLS, near-real-time)" onClick={() => navigate(`${path}/hls`)}>HLS</Button>
        <Button variant="secondary" size="sm" title="Open Studio to publish" onClick={() => navigate(`${path}/studio`)}>Publish</Button>
        <Button variant="ghost" size="sm" disabled={!!ch._optimistic || rotating} onClick={() => void rotate(ch.arn)}>
          {rotating ? <Spinner size="sm" decorative /> : null}Rotate
        </Button>
        <Button variant="danger" size="sm" disabled={deleting} onClick={() => void deleteChannel(ch.arn)}>
          {deleting ? <Spinner size="sm" decorative /> : null}Delete
        </Button>
      </Inline>
    );
  };

  const total = channels.channels.length;

  return (
    <>
      <CollectionPage<Channel>
        title="Channels"
        gutter="page"
        headerActions={<NewChannelForm channels={channels} onCreated={() => void channels.refresh()} />}
        toolbar={total === 0 ? undefined : {
          label: 'Channel controls',
          search: { value: search, onChange: onSearch, placeholder: 'search name or ARN', 'aria-label': 'Search channels' },
          filters: [{
            id: 'status',
            label: 'Status',
            value: statusFilter,
            emptyValue: 'all',
            options: [
              { value: 'all', label: 'All statuses' },
              { value: 'live', label: 'Live only' },
              { value: 'idle', label: 'Idle only' },
            ],
            onChange: v => setStatusFilter(v as 'all' | 'live' | 'idle'),
          }],
          summary: total === list.length
            ? `${total} channel(s)`
            : `${list.length} of ${total} channel(s)`,
        }}
        empty={total === 0
          ? { title: 'No channels yet', description: 'Click "+ New Channel" to create one and get an ingest URL + stream key.' }
          : {
              title: 'No matches',
              description: 'No channels match the current search/filter.',
              action: filtered ? <Button variant="secondary" size="sm" onClick={clearFilters}>Clear filters</Button> : undefined,
            }}
        table={{
          data: list,
          columns,
          keyField: ch => ch.arn,
          onRowClick: ch => { if (!ch._optimistic) navigate(channelPath(ch.arn)); },
          rowActions,
          'aria-label': 'Channels',
        }}
      />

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
  // The live thumbnail needs a credential for the channel; <img> cannot send
  // a header, so it carries a playback token.
  const token = usePlaybackToken(arn);
  if (!token) return <Spinner size="sm" aria-label="Loading preview" />;
  return (
    <ImageThumbnail
      size="sm"
      aspectRatio="video"
      rounded
      alt=""
      src={withPlaybackToken(`/api/channels/${encodeURIComponent(arn)}/thumbnail.jpg?t=${ts}`, token)}
      fallback={<InlinePlaceholder size="xs">no preview</InlinePlaceholder>}
    />
  );
}
