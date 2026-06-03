import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@connorhoehn/ui-components/shared';
import {
  RecordingRow,
  VideoPlayerModal,
  type VideoPlayerSource,
} from '@connorhoehn/ui-components/video';
import {
  api,
  ApiError,
  type Recording,
  type RecordingSegment,
  type RecordingTrack,
  type ComposedSegment,
  type ComposeJobStatus,
} from '../../lib/api';
import { cn } from '../../lib/cn';
import { useUI } from '../../components/UIProvider';
import type { UseChannelsResult } from '../../hooks/useChannels';
import { useRecordingEvents, type RecordingEvent } from '../../hooks/useRecordingEvents';

// ---------- shared shapes ----------

export interface RecordingWithChannel extends Recording {
  arn: string;
  channelName: string;
  // Per-peer recording payload. tracks[] is always populated when
  // composePerPeer:true; composedSegment appears only when N>=2 legs
  // succeeded the xstack grid stage.
  tracks?: RecordingTrack[];
  composedSegment?: ComposedSegment;
  composeStatus?: 'queued' | 'running' | 'ok' | 'failed';
  // Live progress from the SSE event stream (server emits every 10%
  // bucket while ffmpeg runs). Not persisted in the recording record —
  // patched on by useRecordingEvents while the compose job is live.
  liveComposeProgressPct?: number;
}

// ---------- shared helpers ----------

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

/**
 * Single source of truth: a "playable" track is one with a positive byte
 * count. We use this in three places (card badge, compose button gate,
 * list-page filter chip), so any inconsistency breaks the UI loop —
 * keep callers funneling through here.
 */
export function nonEmptyTrackCount(rec: { tracks?: RecordingTrack[] }): number {
  return (rec.tracks ?? []).filter(t => (t.sizeBytes ?? t.size ?? 0) > 0).length;
}

/**
 * Compute which of three card states applies, so the badge + filter chip
 * agree without duplicating logic.
 */
export function recordingCardState(rec: RecordingWithChannel): 'grid' | 'speakers' | 'needs-compose' | 'composing' | 'none' {
  if (rec.composedSegment?.url || rec.composedSegment?.key) return 'grid';
  // composeStatus 'queued' / 'running' means a background ffmpeg job is
  // already in flight — don't tell the operator they need to click
  // "Compose required" when the SFU is already doing it. The badge
  // flips to 'grid' on SSE compose.completed.
  if (rec.composeStatus === 'queued' || rec.composeStatus === 'running') return 'composing';
  const n = nonEmptyTrackCount(rec);
  if (n >= 2) return 'needs-compose';
  if (n >= 1) return 'speakers';
  return 'none';
}

// ---------- top-level Recordings page ----------

interface Props {
  channels: UseChannelsResult;
}

export function Recordings({ channels }: Props) {
  const [items, setItems] = useState<RecordingWithChannel[]>([]);
  const [filterArn, setFilterArn] = useState('');
  const [needsComposeOnly, setNeedsComposeOnly] = useState(false);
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

  // Self-poll every 10s as a fallback so the page picks up new
  // recordings even if the SSE stream drops. The SSE handler below
  // covers compose lifecycle transitions in real time; this interval
  // catches the rare case where a recording is created on a different
  // pod and the SSE event hadn't been registered yet, or the channel
  // list itself changed.
  useEffect(() => {
    const id = window.setInterval(() => { void loadAll({ silent: true }); }, 10000);
    return () => window.clearInterval(id);
  }, [loadAll]);

  // Real-time recording lifecycle. Backend emits compose.queued /
  // compose.started / compose.progress / compose.completed /
  // compose.failed on streamEventsHub; the SSE endpoint fans them to
  // every dashboard tab. We patch the matching recording in `items`
  // without a full reload — the badge flips to "Composing… N%" then
  // "Grid" the moment the SFU finishes ffmpeg.
  const onRecordingEvent = useCallback((evt: RecordingEvent) => {
    const arn = evt.channelArn;
    const recordingId = evt.data?.recordingId as string | undefined;
    if (!arn || !recordingId) return;
    const patch = (mut: Partial<RecordingWithChannel>) => {
      setItems(prev => {
        let touched = false;
        const next = prev.map(r => {
          if (r.arn !== arn) return r;
          const rid = r.recordingId || r.id;
          if (rid !== recordingId) return r;
          touched = true;
          return { ...r, ...mut };
        });
        // First signal for a brand-new recording arriving before the
        // 10s poll catches it: kick a silent reload so the row appears.
        if (!touched) void loadAll({ silent: true });
        return next;
      });
    };
    switch (evt.type) {
      case 'recording.compose.queued':
        patch({ composeStatus: 'queued', liveComposeProgressPct: 0 });
        break;
      case 'recording.compose.started':
        patch({ composeStatus: 'running', liveComposeProgressPct: 0 });
        break;
      case 'recording.compose.progress':
        if (typeof evt.data?.progressPct === 'number') {
          patch({ composeStatus: 'running', liveComposeProgressPct: evt.data.progressPct });
        }
        break;
      case 'recording.compose.completed':
        patch({
          composeStatus: 'ok',
          composedSegment: evt.data?.composedSegment as ComposedSegment | undefined,
          liveComposeProgressPct: 100,
        });
        // Reload to pick up any other server-side fields that landed
        // (probedDurationMs, etc) — cheap and confined to the patched row.
        void loadAll({ silent: true });
        break;
      case 'recording.compose.failed':
        patch({ composeStatus: 'failed' });
        break;
      default:
        break;
    }
  }, [loadAll]);
  useRecordingEvents(onRecordingEvent);

  const needsComposeCount = useMemo(
    () => items.filter(r => recordingCardState(r) === 'needs-compose').length,
    [items],
  );

  const filtered = useMemo(() => {
    let out = items;
    if (filterArn) out = out.filter(r => r.arn === filterArn);
    if (needsComposeOnly) out = out.filter(r => recordingCardState(r) === 'needs-compose');
    return out;
  }, [items, filterArn, needsComposeOnly]);

  // Drop the "needs compose only" pin when there's nothing to filter to —
  // otherwise the empty state misleads operators into thinking we lost
  // recordings.
  useEffect(() => {
    if (needsComposeOnly && needsComposeCount === 0) setNeedsComposeOnly(false);
  }, [needsComposeOnly, needsComposeCount]);

  const totalCount = items.length;
  const filteredCount = filtered.length;

  // Patch a single recording in place when its compose job finishes, so
  // the badge flips from "needs compose" → "Grid" without a server poll
  // round-trip. Identity is (arn, recordingId).
  const patchRecording = useCallback((arn: string, recordingId: string, patch: Partial<RecordingWithChannel>) => {
    setItems(prev => prev.map(r => {
      const id = r.recordingId || r.id || '';
      return (r.arn === arn && id === recordingId) ? { ...r, ...patch } : r;
    }));
    setPlaying(prev => {
      if (!prev) return prev;
      const id = prev.recordingId || prev.id || '';
      return (prev.arn === arn && id === recordingId) ? { ...prev, ...patch } : prev;
    });
  }, []);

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
          {needsComposeCount > 0 && (
            <NeedsComposeChip
              count={needsComposeCount}
              active={needsComposeOnly}
              onActivate={() => setNeedsComposeOnly(true)}
              onDismiss={() => setNeedsComposeOnly(false)}
            />
          )}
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
              <RecordingCard
                key={`${r.arn}/${id}`}
                rec={r}
                onClick={() => setPlaying(r)}
              />
            );
          })}
        </div>
      )}

      {playing && (
        <RecordingPlayer
          recording={playing}
          onClose={() => setPlaying(null)}
          onComposed={patchRecording}
        />
      )}
    </>
  );
}

// ---------- card + badge ----------

interface BadgeProps {
  variant: 'grid' | 'speakers' | 'needs-compose' | 'composing';
  count?: number;
  progressPct?: number;
}

/** Right-side pill that hints at what's inside before the modal opens.
 *  We render this OVER the thumbnail (absolute) so it never reflows the
 *  card height when the state flips. */
function CardBadge({ variant, count, progressPct }: BadgeProps) {
  if (variant === 'composing') {
    const label = typeof progressPct === 'number' && progressPct > 0
      ? `Composing… ${progressPct}%`
      : 'Composing…';
    return (
      <span
        data-testid="card-badge"
        data-variant="composing"
        className={cn(
          'absolute top-1 right-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded',
          'text-[10px] font-medium',
          'bg-[var(--color-surface)]/85 text-[var(--color-text-primary)]',
          'border border-[var(--color-state-info,_#3b82f6)]/70',
        )}
        title="Background compose in progress"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className="animate-spin">
          <circle cx="5" cy="5" r="3.5" fill="none" stroke="currentColor" strokeWidth="1.25" strokeDasharray="5 4" />
        </svg>
        {label}
      </span>
    );
  }
  if (variant === 'grid') {
    return (
      <span
        data-testid="card-badge"
        data-variant="grid"
        className={cn(
          'absolute top-1 right-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded',
          'text-[10px] font-medium',
          'bg-[var(--color-surface)]/85 text-[var(--color-text-primary)] border border-[var(--color-border)]',
        )}
        title="Grid composite available"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <rect x="0.5" y="0.5" width="4" height="4" fill="currentColor" />
          <rect x="5.5" y="0.5" width="4" height="4" fill="currentColor" />
          <rect x="0.5" y="5.5" width="4" height="4" fill="currentColor" />
          <rect x="5.5" y="5.5" width="4" height="4" fill="currentColor" />
        </svg>
        Grid
      </span>
    );
  }
  if (variant === 'speakers') {
    return (
      <span
        data-testid="card-badge"
        data-variant="speakers"
        className={cn(
          'absolute top-1 right-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded',
          'text-[10px] font-medium',
          'bg-[var(--color-surface)]/85 text-[var(--color-text-primary)] border border-[var(--color-border)]',
        )}
        title={count != null ? `${count} speaker legs` : 'Per-speaker legs only'}
      >
        <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-3.3 0-8 1.6-8 5v1h16v-1c0-3.4-4.7-5-8-5z" />
        </svg>
        Speakers{typeof count === 'number' ? ` (${count})` : ''}
      </span>
    );
  }
  return (
    <span
      data-testid="card-badge"
      data-variant="needs-compose"
      className={cn(
        'absolute top-1 right-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded',
        'text-[10px] font-medium',
        'bg-[var(--color-surface)]/85 text-[var(--color-text-primary)]',
        'border border-dashed border-[var(--color-state-warning,_#facc15)]',
      )}
      title="Compose required to view as a grid"
    >
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
        <circle cx="5" cy="5" r="4" fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray="2 1.5" />
      </svg>
      Compose required
    </span>
  );
}

/** Thin wrapper around RecordingRow that overlays the type badge. We can't
 *  pass the badge through the ui-components API (no slot for it on the
 *  thumbnail), so we wrap in a relative container and absolute-position
 *  the badge on top — the row already uses `relative` on its thumbnail. */
function RecordingCard({
  rec,
  onClick,
}: {
  rec: RecordingWithChannel;
  onClick: () => void;
}) {
  const id = rec.recordingId || rec.id || '';
  const state = recordingCardState(rec);
  const legCount = nonEmptyTrackCount(rec);
  return (
    <div className="relative">
      <RecordingRow
        id={id}
        startIso={rec.startedAt || rec.createdAt || ''}
        endIso={rec.endedAt}
        durationSec={(rec.durationMs ?? 0) / 1000}
        participantCount={legCount || undefined}
        thumbnailUrl={thumbnailUrl(rec.arn, id)}
        label={rec.channelName}
        status="ready"
        onClick={onClick}
      />
      {state !== 'none' && (
        <div className="pointer-events-none absolute top-3 right-3">
          {/* Position over the inner thumbnail (RecordingRow adds p-3, so
              top:3 / right:3 sits over the rounded video area). */}
          <CardBadge
            variant={state}
            count={state === 'speakers' ? legCount : undefined}
            progressPct={state === 'composing' ? rec.liveComposeProgressPct : undefined}
          />
        </div>
      )}
    </div>
  );
}

// ---------- filter chip ----------

function NeedsComposeChip({
  count, active, onActivate, onDismiss,
}: {
  count: number;
  active: boolean;
  onActivate: () => void;
  onDismiss: () => void;
}) {
  return (
    <span
      data-testid="needs-compose-chip"
      className={cn(
        'inline-flex items-center gap-1 h-9 pl-2.5 pr-1 rounded-full text-xs',
        'border border-[var(--color-state-warning,_#facc15)]/70',
        active
          ? 'bg-[var(--color-state-warning,_#facc15)]/15 text-[var(--color-text-primary)]'
          : 'bg-transparent text-[var(--color-text-primary)] hover:bg-[var(--color-state-warning,_#facc15)]/10 cursor-pointer',
      )}
    >
      <button
        type="button"
        onClick={onActivate}
        className="font-medium px-1.5 py-1"
        aria-pressed={active}
      >
        {count} {count === 1 ? 'recording needs' : 'recordings need'} composing
      </button>
      {active && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Clear filter"
          className={cn(
            'h-6 w-6 grid place-items-center rounded-full text-base leading-none',
            'hover:bg-[var(--color-state-warning,_#facc15)]/20',
          )}
        >
          ×
        </button>
      )}
    </span>
  );
}

// ---------- skeleton + empty ----------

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

// ---------- modal ----------

const POLL_INTERVAL_MS = 1500;
const QUEUE_FULL_RETRY_MS = 30_000;

type ComposeUiState =
  | { kind: 'idle' }
  | { kind: 'composing'; jobId: string | null; progressPct: number | null }
  | { kind: 'queued-retry'; retryAt: number }
  | { kind: 'failed'; message: string }
  | { kind: 'done' };

/** Bridges our Recording shape to ui-components' VideoPlayerModal and
 *  drives the compose flow (POST → poll → patch).
 *
 *  State machine:
 *
 *      idle ── click "Compose grid" ──► composing
 *      composing ── poll status='ok' ──► done (modal source list re-derives;
 *                                              activeIdx jumps to Grid)
 *      composing ── poll status='failed' ──► failed (notify + idle reset)
 *      idle ── POST→503 queue-full ──► queued-retry (auto-retry once)
 *      idle ── POST→409 in-progress ──► composing(jobId from body)
 *      idle ── POST→409 wrong-pod ──► failed (operator-friendly message)
 *      idle ── POST→400 no-legs ──► button disables (handled in canCompose)
 */
function RecordingPlayer({
  recording: initial,
  onClose,
  onComposed,
}: {
  recording: RecordingWithChannel;
  onClose: () => void;
  onComposed: (arn: string, recordingId: string, patch: Partial<RecordingWithChannel>) => void;
}) {
  const { notify } = useUI();
  const [recording, setRecording] = useState(initial);
  const [composeState, setComposeState] = useState<ComposeUiState>({ kind: 'idle' });
  // Bumped when compose completes, so VideoPlayerModal's internal activeIdx
  // resets and we land on the new Grid source instead of the user's prior
  // selection.
  const [playerKey, setPlayerKey] = useState(0);
  const id = recording.recordingId || recording.id || '';

  // Cancel any in-flight poll if the modal closes mid-compose.
  const pollTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (pollTimerRef.current != null) window.clearTimeout(pollTimerRef.current);
    if (retryTimerRef.current != null) window.clearTimeout(retryTimerRef.current);
  }, []);

  const trackSources = useMemo<VideoPlayerSource[]>(() => {
    const tracks = recording.tracks || [];
    const seen = new Set<string>();
    return tracks
      .map((t, i): VideoPlayerSource | null => {
        const sz = t.sizeBytes ?? t.size;
        if (typeof sz === 'number' && sz === 0) return null;
        const filename =
          extractMp4Filename(t.file)
          ?? extractMp4Filename(t.url)
          ?? extractMp4Filename(t.key);
        if (!filename) return null;
        const url = segmentUrl(recording.arn, id, filename);
        if (seen.has(url)) return null;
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

  const sources = useMemo<VideoPlayerSource[]>(() => {
    // We surface everything that's playable so the user can switch
    // between the grid composite and the per-speaker raw legs:
    //   1) composedSegment (grid view) appears FIRST when present
    //   2) legacy segments[] from the single-producer pipeline
    //   3) tracks[] per-peer legs (filtered for non-empty above)
    const out: VideoPlayerSource[] = [];
    const composedUrl = recording.composedSegment?.url;
    const composedKey = recording.composedSegment?.key;
    if (composedUrl || composedKey) {
      const fn =
        extractMp4Filename(composedUrl)
        ?? extractMp4Filename(composedKey)
        ?? 'composed.mp4';
      out.push({
        url: segmentUrl(recording.arn, id, fn),
        label: 'Grid view',
        sizeBytes: recording.composedSegment?.size,
      });
    }
    const segs = recording.segments || [];
    for (const [i, s] of segs.entries()) {
      const filename = segmentFilename(s) ?? `recording_${i.toString().padStart(5, '0')}.mp4`;
      out.push({
        url: segmentUrl(recording.arn, id, filename),
        label: `Segment ${i + 1}`,
        sizeBytes: s.size,
      });
    }
    for (const t of trackSources) out.push(t);
    return out;
  }, [recording.composedSegment, recording.segments, recording.arn, id, trackSources]);

  // The "Compose grid" affordance only shows when there's something to
  // compose: ≥2 non-empty legs, and we don't already have a composed mp4.
  const canCompose =
    !recording.composedSegment
    && trackSources.length >= 2;

  // ----- poll loop -----
  const poll = useCallback(async (jobId: string) => {
    let job: ComposeJobStatus;
    try {
      job = await api.getComposeJob(recording.arn, id, jobId);
    } catch (e) {
      // Transient network blip — keep polling. The modal teardown effect
      // cancels the timer when the user closes the modal, so this can't
      // leak.
      setComposeState(s => s.kind === 'composing' ? { ...s, jobId } : s);
      pollTimerRef.current = window.setTimeout(() => { void poll(jobId); }, POLL_INTERVAL_MS);
      void e;
      return;
    }
    if (job.status === 'ok') {
      const composed = job.composedSegment;
      if (composed) {
        setRecording(prev => ({ ...prev, composedSegment: composed, composeStatus: 'ok' }));
        onComposed(recording.arn, id, { composedSegment: composed, composeStatus: 'ok' });
      }
      setComposeState({ kind: 'done' });
      // Reset activeIdx so the modal jumps to the new Grid source at
      // position 0 instead of staying on whatever speaker leg was
      // playing before compose started.
      setPlayerKey(k => k + 1);
      // Surface skipped-leg count when the server reports it via
      // report.inputs. (Spec contract — server may include a per-leg
      // kept/reason array.)
      const skipped = (job.report?.inputs || []).filter(i => !i.kept).length;
      notify(
        skipped > 0
          ? `Grid composed — ${skipped} leg${skipped === 1 ? '' : 's'} skipped`
          : 'Grid composed',
        'success',
      );
      return;
    }
    if (job.status === 'failed') {
      const message = job.error || 'Compose failed';
      setComposeState({ kind: 'failed', message });
      notify(`Compose failed: ${message}`, 'error');
      return;
    }
    // queued / running — keep polling with the latest progress.
    setComposeState({
      kind: 'composing',
      jobId,
      progressPct: typeof job.progressPct === 'number' ? job.progressPct : null,
    });
    pollTimerRef.current = window.setTimeout(() => { void poll(jobId); }, POLL_INTERVAL_MS);
  }, [recording.arn, id, notify, onComposed]);

  // ----- POST + dispatch into the poll loop -----
  const handleCompose = useCallback(async () => {
    setComposeState({ kind: 'composing', jobId: null, progressPct: null });
    try {
      const r = await api.composeRecording(recording.arn, id);
      void poll(r.composeJobId);
    } catch (e) {
      if (!(e instanceof ApiError)) {
        const msg = (e as Error).message || 'compose request failed';
        setComposeState({ kind: 'failed', message: msg });
        notify(`Compose failed: ${msg}`, 'error');
        return;
      }
      const body = (e.body && typeof e.body === 'object') ? e.body as Record<string, unknown> : {};
      if (e.status === 409 && typeof body.composeJobId === 'string') {
        // Already in flight — DO NOT re-POST, just join the existing job.
        void poll(body.composeJobId);
        return;
      }
      if (e.status === 409 && typeof body.recordedNodeId === 'string') {
        const node = body.recordedNodeId;
        setComposeState({ kind: 'failed', message: `recording is on pod ${node} — try again later` });
        return;
      }
      if (e.status === 503) {
        // Queue full — auto-retry once after a cool-off.
        const retryAt = Date.now() + QUEUE_FULL_RETRY_MS;
        setComposeState({ kind: 'queued-retry', retryAt });
        retryTimerRef.current = window.setTimeout(() => { void handleCompose(); }, QUEUE_FULL_RETRY_MS);
        return;
      }
      if (e.status === 400) {
        const msg = (typeof body.error === 'string' ? body.error : 'no playable legs');
        setComposeState({ kind: 'failed', message: msg });
        notify(`Compose failed: ${msg}`, 'error');
        return;
      }
      const msg = (typeof body.error === 'string' ? body.error : e.msg) || 'compose request failed';
      setComposeState({ kind: 'failed', message: msg });
      notify(`Compose failed: ${msg}`, 'error');
    }
  }, [recording.arn, id, notify, poll]);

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

  // Compose-button label tracks state — operators get one explicit
  // affordance for each phase instead of a separate spinner pile.
  const composeButton = useMemo(() => {
    if (!canCompose) return null;
    if (composeState.kind === 'composing') {
      const pct = composeState.progressPct;
      return (
        <button
          type="button"
          disabled
          data-testid="compose-button"
          data-state="composing"
          className={cn(
            'px-2.5 py-1 rounded text-xs font-medium',
            'bg-[var(--color-primary,_#2563eb)] text-white opacity-80 cursor-not-allowed',
          )}
        >
          Composing{pct != null ? ` ${Math.round(pct)}%` : '…'}
        </button>
      );
    }
    if (composeState.kind === 'queued-retry') {
      const secs = Math.max(0, Math.ceil((composeState.retryAt - Date.now()) / 1000));
      return (
        <button
          type="button"
          disabled
          data-testid="compose-button"
          data-state="queued-retry"
          className={cn(
            'px-2.5 py-1 rounded text-xs font-medium',
            'bg-[var(--color-surface-alt,rgba(255,255,255,0.05))] text-[var(--color-text-primary)] cursor-not-allowed',
          )}
        >
          Queue full, retry in {secs}s
        </button>
      );
    }
    return (
      <button
        type="button"
        onClick={handleCompose}
        data-testid="compose-button"
        data-state={composeState.kind}
        className={cn(
          'px-2.5 py-1 rounded text-xs font-medium',
          'bg-[var(--color-primary,_#2563eb)] text-white hover:opacity-90',
        )}
      >
        Compose grid
      </button>
    );
  }, [canCompose, composeState, handleCompose]);

  return (
    <VideoPlayerModal
      key={playerKey}
      onClose={onClose}
      sources={sources}
      title={recording.channelName}
      subtitle={subtitle}
      header={
        <>
          {composeState.kind === 'composing' && (
            // Thin progress bar pinned to the top of the modal header.
            // Determinate when the server gives us a percentage; otherwise
            // a slow indeterminate animation so the user knows ffmpeg is
            // still ticking.
            <ComposeProgressBar pct={composeState.progressPct} />
          )}
          {composeButton}
        </>
      }
      footer={
        <span className="flex items-center gap-2 min-w-0">
          <span className="font-mono truncate">{id}</span>
          {composeState.kind === 'failed' && (
            <span className="text-[var(--color-state-error,_#dc2626)] truncate" data-testid="compose-error">
              {composeState.message}
            </span>
          )}
        </span>
      }
    />
  );
}

function ComposeProgressBar({ pct }: { pct: number | null }) {
  const determinate = typeof pct === 'number';
  return (
    <span
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={determinate ? Math.max(0, Math.min(100, pct!)) : undefined}
      data-testid="compose-progress"
      className={cn(
        'absolute left-0 right-0 top-0 h-0.5 overflow-hidden',
        'bg-[var(--color-border)]',
      )}
    >
      <span
        className={cn(
          'block h-full bg-[var(--color-primary,_#2563eb)] transition-[width] duration-500',
          !determinate && 'animate-pulse w-1/3',
        )}
        style={determinate ? { width: `${Math.max(0, Math.min(100, pct!))}%` } : undefined}
      />
    </span>
  );
}
