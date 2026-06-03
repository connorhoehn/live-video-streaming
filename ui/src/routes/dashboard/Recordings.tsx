import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import { api, type Recording, type RecordingSegment } from '../../lib/api';
import { cn } from '../../lib/cn';
import type { UseChannelsResult } from '../../hooks/useChannels';

interface RecordingWithChannel extends Recording {
  arn: string;
  channelName: string;
}

// HTTP routes added in src/api/channels/index.js (segment-serve + thumbnail).
function segmentUrl(arn: string, recordingId: string, filename: string): string {
  return `/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/segments/${encodeURIComponent(filename)}`;
}
function thumbnailUrl(arn: string, recordingId: string): string {
  return `/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/thumbnail.jpg`;
}

// segments[].key looks like "<arnSafe>/<recId>/recording_00000.mp4" — extract
// just the filename so we can build the browser-reachable HTTP URL. Defensive
// fallback to .url in case future backends populate `key` differently.
function segmentFilename(s: RecordingSegment): string | null {
  for (const field of [s.url, (s as { key?: string }).key]) {
    if (!field) continue;
    const m = /recording_\d+\.mp4$/.exec(field);
    if (m) return m[0];
  }
  return null;
}

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtDuration(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function fmtRelative(when: string): string {
  const ts = new Date(when).getTime();
  if (Number.isNaN(ts)) return '–';
  const delta = Date.now() - ts;
  if (delta < 60_000) return 'just now';
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
  if (delta < 7 * 86_400_000) return `${Math.floor(delta / 86_400_000)}d ago`;
  return new Date(when).toLocaleDateString();
}

interface Props {
  channels: UseChannelsResult;
}

export function Recordings({ channels }: Props) {
  const [items, setItems] = useState<RecordingWithChannel[]>([]);
  const [filterArn, setFilterArn] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [playing, setPlaying] = useState<RecordingWithChannel | null>(null);
  const [lastFetchAt, setLastFetchAt] = useState<number | null>(null);

  // Fan out across every channel and merge. Recordings are cheap metadata
  // (a few KB per channel); for >100 channels we'd switch to a cluster-wide
  // /api/recordings index endpoint.
  const loadAll = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const results = await Promise.all(
        channels.channels.map(async ch => {
          const recs = await api.listRecordings(ch.arn).catch(() => [] as Recording[]);
          const channelName = ch.name || ch.arn.split('/').pop() || ch.arn;
          return recs.map(r => ({ ...r, arn: ch.arn, channelName }));
        }),
      );
      const merged = results.flat();
      merged.sort((a, b) => {
        const aTs = new Date(a.startedAt || a.createdAt || 0).getTime();
        const bTs = new Date(b.startedAt || b.createdAt || 0).getTime();
        return bTs - aTs;
      });
      setItems(merged);
      setErr(null);
      setLastFetchAt(Date.now());
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [channels.channels]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  // Self-poll every 10s so the page picks up new recordings without the
  // user reloading. Cheap (small JSON, only N channels), and short enough
  // that a hangout's finalize lands within one cycle.
  useEffect(() => {
    const id = window.setInterval(() => { void loadAll({ silent: true }); }, 10000);
    return () => window.clearInterval(id);
  }, [loadAll]);

  const filtered = useMemo(
    () => filterArn ? items.filter(r => r.arn === filterArn) : items,
    [items, filterArn],
  );

  const totalCount = items.length;
  const filteredCount = filtered.length;

  return (
    <>
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-5">
        <div>
          <h1 className="text-xl font-semibold">Recordings</h1>
          <p className="text-xs text-[var(--muted)] mt-0.5">
            {totalCount === 0
              ? 'Hangout sessions are recorded automatically. None yet.'
              : `${filteredCount} of ${totalCount} ${totalCount === 1 ? 'recording' : 'recordings'}`}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-xs text-[var(--muted)]">Channel</label>
          <select
            value={filterArn}
            onChange={e => setFilterArn(e.target.value)}
            className={cn(
              'h-9 px-3 rounded-md border border-[var(--border)] bg-[var(--panel)]',
              'text-sm focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/40',
            )}
          >
            <option value="">All channels ({totalCount})</option>
            {channels.channels.map(ch => {
              const count = items.filter(r => r.arn === ch.arn).length;
              const label = ch.name || ch.arn.split('/').pop();
              return (
                <option key={ch.arn} value={ch.arn}>
                  {label} ({count})
                </option>
              );
            })}
          </select>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => { void loadAll({ silent: true }); }}
            disabled={refreshing || loading}
            title={lastFetchAt ? `Last fetched ${new Date(lastFetchAt).toLocaleTimeString()}` : undefined}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </Button>
        </div>
      </header>

      {loading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {Array.from({ length: 6 }).map((_, i) => <CardSkeleton key={i} />)}
        </div>
      ) : err ? (
        <EmptyState title="Error" body={err} />
      ) : filtered.length === 0 ? (
        <EmptyState
          title={filterArn ? 'No recordings for this channel' : 'No recordings yet'}
          body={filterArn
            ? 'Pick another channel above, or start publishing to this one.'
            : 'Create a hangout room and join — recordings save here when the call ends.'}
        />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filtered.map(r => (
            <RecordingCard
              key={`${r.arn}/${r.recordingId || r.id}`}
              rec={r}
              onPlay={() => setPlaying(r)}
            />
          ))}
        </div>
      )}

      {playing && (
        <PlayerModal recording={playing} onClose={() => setPlaying(null)} />
      )}
    </>
  );
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-lg border border-dashed border-[var(--border)] bg-[var(--panel)] py-12 px-6 text-center">
      <h3 className="text-base font-semibold mb-1">{title}</h3>
      <p className="text-sm text-[var(--muted)] max-w-md mx-auto">{body}</p>
    </div>
  );
}

function CardSkeleton() {
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--panel)] overflow-hidden">
      <div className="aspect-video bg-[var(--panel2)] animate-pulse" />
      <div className="p-3 space-y-2">
        <div className="h-3 bg-[var(--panel2)] rounded animate-pulse w-3/4" />
        <div className="h-2 bg-[var(--panel2)] rounded animate-pulse w-1/2" />
      </div>
    </div>
  );
}

function RecordingCard({ rec, onPlay }: { rec: RecordingWithChannel; onPlay: () => void }) {
  const id = rec.recordingId || rec.id || '';
  const segs = rec.segments || [];
  const totalSize = segs.reduce((acc, s) => acc + (s.size || 0), 0) || rec.sizeBytes || 0;
  const segCount = segs.length;
  const dur = rec.durationMs;

  return (
    <button
      type="button"
      onClick={onPlay}
      className={cn(
        'group flex flex-col text-left transition-all',
        'rounded-lg border border-[var(--border)] bg-[var(--panel)] overflow-hidden',
        'hover:border-[var(--accent)] hover:shadow-md',
      )}
    >
      <div className="relative aspect-video bg-[var(--panel2)]">
        <img
          src={thumbnailUrl(rec.arn, id)}
          alt=""
          loading="lazy"
          className="absolute inset-0 w-full h-full object-cover"
          onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }}
        />
        <div className="absolute inset-0 grid place-items-center bg-gradient-to-t from-black/40 via-transparent to-transparent">
          <div
            className={cn(
              'h-14 w-14 rounded-full bg-white/95 grid place-items-center text-black',
              'opacity-0 group-hover:opacity-100 transition-opacity scale-90 group-hover:scale-100',
            )}
            aria-hidden="true"
          >
            <PlayIcon />
          </div>
        </div>
        {dur != null && (
          <div className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/70 text-white text-[11px] font-medium tabular-nums">
            {fmtDuration(dur)}
          </div>
        )}
      </div>
      <div className="p-3 flex flex-col gap-1.5">
        <h3 className="text-sm font-semibold truncate" title={rec.channelName}>
          {rec.channelName}
        </h3>
        <div className="flex items-center justify-between text-xs text-[var(--muted)]">
          <span title={rec.startedAt ? new Date(rec.startedAt).toLocaleString() : ''}>
            {rec.startedAt ? fmtRelative(rec.startedAt) : '–'}
          </span>
          {totalSize > 0 && <span className="tabular-nums">{fmtBytes(totalSize)}</span>}
        </div>
        <div className="flex items-center gap-1.5 text-[10px] text-[var(--muted)]">
          <Pill>{segCount} seg{segCount === 1 ? '' : 's'}</Pill>
          {rec.destination && <Pill>{rec.destination}</Pill>}
        </div>
      </div>
    </button>
  );
}

function Pill({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-[var(--panel2)] border border-[var(--border)]">
      {children}
    </span>
  );
}

function PlayerModal({ recording, onClose }: { recording: RecordingWithChannel; onClose: () => void }) {
  const id = recording.recordingId || recording.id || '';
  const segs = recording.segments || [];
  const [activeIdx, setActiveIdx] = useState(0);

  const segmentLinks = useMemo(() => segs.map((s, i) => {
    const filename = segmentFilename(s) ?? `recording_${i.toString().padStart(5, '0')}.mp4`;
    return {
      url: segmentUrl(recording.arn, id, filename),
      size: s.size,
      index: i,
    };
  }), [segs, recording.arn, id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const active = segmentLinks[activeIdx];

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/80 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      onClick={onClose}
    >
      <div
        className="max-w-4xl w-full bg-[var(--panel)] rounded-xl overflow-hidden flex flex-col shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <header className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)]">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold truncate">{recording.channelName}</h2>
            <p className="text-xs text-[var(--muted)] truncate">
              {recording.startedAt ? new Date(recording.startedAt).toLocaleString() : ''}
              {recording.durationMs != null && ` · ${fmtDuration(recording.durationMs)}`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="h-8 w-8 grid place-items-center rounded hover:bg-[var(--panel2)] text-xl"
          >
            ×
          </button>
        </header>

        {active ? (
          <video
            key={active.url}
            src={active.url}
            controls
            autoPlay
            className="w-full max-h-[70vh] bg-black"
          />
        ) : (
          <div className="p-10 text-center text-[var(--muted)]">
            No playable segments found.
          </div>
        )}

        {segmentLinks.length > 1 && (
          <footer className="px-4 py-2 border-t border-[var(--border)] flex flex-wrap gap-1 text-xs">
            {segmentLinks.map((s, i) => (
              <Button
                key={s.url}
                variant={i === activeIdx ? 'primary' : 'ghost'}
                size="sm"
                onClick={() => setActiveIdx(i)}
              >
                Seg {i + 1}
              </Button>
            ))}
          </footer>
        )}

        <footer className="px-4 py-2 border-t border-[var(--border)] flex items-center gap-3 text-[11px] text-[var(--muted)]">
          <span className="font-mono truncate">{id}</span>
          {active && (
            <a
              href={active.url}
              download
              className="ml-auto underline hover:text-[var(--accent)]"
            >
              Download
            </a>
          )}
        </footer>
      </div>
    </div>
  );
}

function PlayIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M8 5v14l11-7z" />
    </svg>
  );
}
