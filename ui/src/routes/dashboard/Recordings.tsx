import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import {
  RecordingRow,
  VideoPlayerModal,
  type VideoPlayerSource,
} from '@connorhoehn/ui-components/video';
import { api, type Recording, type RecordingSegment } from '../../lib/api';
import { cn } from '../../lib/cn';
import type { UseChannelsResult } from '../../hooks/useChannels';

interface RecordingTrack {
  legId?: string;
  participantId?: string;
  file?: string;
  key?: string;
  url?: string;
  sizeBytes?: number;
  size?: number;
  kind?: string;
  durationMs?: number;
}

interface RecordingWithChannel extends Recording {
  arn: string;
  channelName: string;
  // Per-peer recording payload. tracks[] is always populated when
  // composePerPeer:true; composedSegment appears only when N>=2 legs
  // succeeded the xstack grid stage.
  tracks?: RecordingTrack[];
  composedSegment?: { key?: string; url?: string; size?: number };
}

// HTTP routes added in src/api/channels/index.js.
function segmentUrl(arn: string, recordingId: string, filename: string): string {
  return `/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/segments/${encodeURIComponent(filename)}`;
}
function thumbnailUrl(arn: string, recordingId: string): string {
  return `/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/thumbnail.jpg`;
}

// segments[].key / tracks[].file look like "<arnSafe>/<recId>/<filename>.mp4".
// Extract just the filename so we can build the browser-reachable HTTP URL
// the server's segment-serve route accepts (recording_NNNNN.mp4,
// peer_leg-NNN.mp4, composed.mp4 — see src/api/channels/index.js).
function extractMp4Filename(field: string | undefined): string | null {
  if (!field) return null;
  const m = /(?:recording_\d+|peer_leg-\d+|composed)\.mp4$/.exec(field);
  return m ? m[0] : null;
}
function segmentFilename(s: RecordingSegment): string | null {
  return (
    extractMp4Filename(s.url)
    ?? extractMp4Filename((s as { key?: string }).key)
  );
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
          return recs.map(r => ({ ...(r as Recording), arn: ch.arn, channelName } as RecordingWithChannel));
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
  // user reloading. Short enough that a hangout's finalize lands within
  // one cycle.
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
          {filtered.map(r => {
            const id = r.recordingId || r.id || '';
            return (
              <RecordingRow
                key={`${r.arn}/${id}`}
                id={id}
                startIso={r.startedAt || r.createdAt || ''}
                endIso={r.endedAt}
                durationSec={(r.durationMs ?? 0) / 1000}
                participantCount={(r.tracks?.length) || undefined}
                thumbnailUrl={thumbnailUrl(r.arn, id)}
                label={r.channelName}
                status="ready"
                onClick={() => setPlaying(r)}
              />
            );
          })}
        </div>
      )}

      {playing && (
        <RecordingPlayer recording={playing} onClose={() => setPlaying(null)} />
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

// Bridges our Recording shape to ui-components' VideoPlayerModal.
function RecordingPlayer({
  recording,
  onClose,
}: {
  recording: RecordingWithChannel;
  onClose: () => void;
}) {
  const id = recording.recordingId || recording.id || '';

  const sources = useMemo<VideoPlayerSource[]>(() => {
    // Precedence:
    //   1) composedSegment — the xstack grid mp4 from per-peer compose (N>=2)
    //   2) segments[] — legacy single-producer pipeline
    //   3) tracks[] — per-peer raw legs (N=1 composePerPeer case OR the
    //      transcription-ready outputs preserved alongside the grid)
    const composedUrl = recording.composedSegment?.url;
    if (composedUrl) {
      const fn = extractMp4Filename(composedUrl) ?? 'composed.mp4';
      return [{
        url: segmentUrl(recording.arn, id, fn),
        label: 'Grid view',
        sizeBytes: recording.composedSegment?.size,
      }];
    }
    const segs = recording.segments || [];
    if (segs.length > 0) {
      return segs.map((s, i) => {
        const filename = segmentFilename(s) ?? `recording_${i.toString().padStart(5, '0')}.mp4`;
        return {
          url: segmentUrl(recording.arn, id, filename),
          label: `Segment ${i + 1}`,
          sizeBytes: s.size,
        };
      });
    }
    const tracks = recording.tracks || [];
    const seen = new Set<string>();
    return tracks
      .map((t, i): VideoPlayerSource | null => {
        // Skip empty legs — ffmpeg failed before any RTP arrived, file is
        // 0 bytes, the segment-serve endpoint returns 416 on any Range
        // request. Pointless to surface as a clickable source.
        const sz = t.sizeBytes ?? t.size;
        if (typeof sz === 'number' && sz === 0) return null;
        const filename =
          extractMp4Filename(t.file)
          ?? extractMp4Filename(t.url)
          ?? extractMp4Filename(t.key);
        if (!filename) return null;
        const url = segmentUrl(recording.arn, id, filename);
        if (seen.has(url)) return null;  // dedup duplicate-leg metadata
        seen.add(url);
        return {
          url,
          label: t.participantId
            ? `Speaker ${t.participantId.slice(0, 6)}`
            : `Leg ${i + 1}`,
          sizeBytes: sz,
        };
      })
      .filter((s): s is VideoPlayerSource => s !== null);
  }, [recording, id]);

  const subtitle = useMemo(() => {
    const parts: string[] = [];
    if (recording.startedAt) parts.push(new Date(recording.startedAt).toLocaleString());
    if (recording.durationMs != null) {
      const total = Math.floor(recording.durationMs / 1000);
      const m = Math.floor(total / 60);
      const s = total % 60;
      parts.push(`${m}:${s.toString().padStart(2, '0')}`);
    }
    return parts.join(' · ');
  }, [recording]);

  return (
    <VideoPlayerModal
      onClose={onClose}
      sources={sources}
      title={recording.channelName}
      subtitle={subtitle}
      footer={
        <span className="font-mono truncate">{id}</span>
      }
    />
  );
}
