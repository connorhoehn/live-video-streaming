import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  CatalogGrid,
  Chip,
  CollectionPage,
  FilterChip,
  Inline,
  PeopleIcon,
  ProgressBar,
  SplitViewIcon,
  Spinner,
  Text,
  WarningIcon,
} from '@connorhoehn/ui-components/shared';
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
import { useUI } from '../../components/UIProvider';
import type { UseChannelsResult } from '../../hooks/useChannels';
import { useRecordingEvents, type RecordingEvent } from '../../hooks/useRecordingEvents';
import { usePlaybackToken, withPlaybackToken } from '../../hooks/usePlaybackToken';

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

// HTTP routes added in src/api/channels/index.js. Both need a credential
// scoped to the channel; <video>/<img> cannot send headers, so the URL
// carries a playback token (see usePlaybackToken).
function segmentUrl(arn: string, recordingId: string, filename: string, token: string | null): string {
  return withPlaybackToken(`/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/segments/${encodeURIComponent(filename)}`, token);
}
function thumbnailUrl(arn: string, recordingId: string, token: string | null): string {
  return withPlaybackToken(`/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/thumbnail.jpg`, token);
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

  const channelOptions = useMemo(() => [
    { value: '', label: `All channels (${totalCount})` },
    ...channels.channels.map(ch => ({
      value: ch.arn,
      label: `${ch.name || ch.arn.split('/').pop()} (${items.filter(r => r.arn === ch.arn).length})`,
    })),
  ], [channels.channels, items, totalCount]);

  return (
    <>
      <CollectionPage
        title="Recordings"
        gutter="page"
        description="Hangout sessions are recorded automatically."
        toolbar={{
          label: 'Recording filters',
          layout: 'cards',
          filters: [{
            id: 'channel',
            label: 'Channel',
            value: filterArn,
            options: channelOptions,
            onChange: setFilterArn,
          }],
          summary: `${filteredCount} of ${totalCount} ${totalCount === 1 ? 'recording' : 'recordings'}`,
          resultCount: filteredCount,
          onRefresh: () => { void loadAll({ silent: true }); },
          refreshing: refreshing || loading,
          children: needsComposeCount > 0 ? (
            <FilterChip
              size="sm"
              active={needsComposeOnly}
              onClick={() => setNeedsComposeOnly(v => !v)}
              data-testid="needs-compose-chip"
              title={lastFetchAt ? `Last fetched ${new Date(lastFetchAt).toLocaleTimeString()}` : undefined}
            >
              {needsComposeCount} {needsComposeCount === 1 ? 'recording needs' : 'recordings need'} composing
            </FilterChip>
          ) : undefined,
        }}
        loading={loading}
        error={err ?? undefined}
        onRetry={() => { void loadAll(); }}
        isEmpty={filtered.length === 0}
        empty={{
          title: filterArn ? 'No recordings for this channel' : 'No recordings yet',
          description: filterArn
            ? 'Pick another channel above, or start publishing to this one.'
            : 'Create a hangout room and join — recordings save here when the call ends.',
        }}
      >
        <CatalogGrid columns={4} dense>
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
        </CatalogGrid>
      </CollectionPage>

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

/** The pill that says what is inside a recording before its player opens. */
function CardBadge({ variant, count, progressPct }: BadgeProps) {
  if (variant === 'composing') {
    const label = typeof progressPct === 'number' && progressPct > 0
      ? `Composing… ${progressPct}%`
      : 'Composing…';
    return (
      <Chip tone="info" size="xs" title="Background compose in progress" data-testid="card-badge" icon={<Spinner size="sm" decorative />}>
        {label}
      </Chip>
    );
  }
  if (variant === 'grid') {
    return (
      <Chip tone="neutral" size="xs" title="Grid composite available" data-testid="card-badge" icon={<SplitViewIcon />}>
        Grid
      </Chip>
    );
  }
  if (variant === 'speakers') {
    return (
      <Chip
        tone="neutral"
        size="xs"
        title={count != null ? `${count} speaker legs` : 'Per-speaker legs only'}
        data-testid="card-badge"
       
        icon={<PeopleIcon />}
      >
        Speakers{typeof count === 'number' ? ` (${count})` : ''}
      </Chip>
    );
  }
  return (
    <Chip tone="warning" size="xs" title="Compose required to view as a grid" data-testid="card-badge" icon={<WarningIcon />}>
      Compose required
    </Chip>
  );
}

/** A recording as a card: RecordingRow, with its state badge in the row's footer slot. */
function RecordingCard({
  rec,
  onClick,
}: {
  rec: RecordingWithChannel;
  onClick: () => void;
}) {
  const id = rec.recordingId || rec.id || '';
  const mediaToken = usePlaybackToken(rec.arn);
  const state = recordingCardState(rec);
  const legCount = nonEmptyTrackCount(rec);
  return (
    <RecordingRow
      id={id}
      startIso={rec.startedAt || rec.createdAt || ''}
      endIso={rec.endedAt}
      durationSec={(rec.durationMs ?? 0) / 1000}
      participantCount={legCount || undefined}
      thumbnailUrl={mediaToken ? thumbnailUrl(rec.arn, id, mediaToken) : undefined}
      label={rec.channelName}
      status="ready"
      onClick={onClick}
      actions={state !== 'none' ? (
        <CardBadge
          variant={state}
          count={state === 'speakers' ? legCount : undefined}
          progressPct={state === 'composing' ? rec.liveComposeProgressPct : undefined}
        />
      ) : undefined}
    />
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
  const mediaToken = usePlaybackToken(recording.arn);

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
        const url = segmentUrl(recording.arn, id, filename, mediaToken);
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
  }, [recording, id, mediaToken]);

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
        url: segmentUrl(recording.arn, id, fn, mediaToken),
        label: 'Grid view',
        sizeBytes: recording.composedSegment?.size,
      });
    }
    const segs = recording.segments || [];
    for (const [i, s] of segs.entries()) {
      const filename = segmentFilename(s) ?? `recording_${i.toString().padStart(5, '0')}.mp4`;
      out.push({
        url: segmentUrl(recording.arn, id, filename, mediaToken),
        label: `Segment ${i + 1}`,
        sizeBytes: s.size,
      });
    }
    for (const t of trackSources) out.push(t);
    return out;
  }, [recording.composedSegment, recording.segments, recording.arn, id, trackSources, mediaToken]);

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
        <Button variant="primary" size="sm" disabled data-testid="compose-button" data-state="composing">
          Composing{pct != null ? ` ${Math.round(pct)}%` : '…'}
        </Button>
      );
    }
    if (composeState.kind === 'queued-retry') {
      const secs = Math.max(0, Math.ceil((composeState.retryAt - Date.now()) / 1000));
      return (
        <Button variant="secondary" size="sm" disabled data-testid="compose-button" data-state="queued-retry">
          Queue full, retry in {secs}s
        </Button>
      );
    }
    return (
      <Button variant="primary" size="sm" onClick={handleCompose} data-testid="compose-button" data-state={composeState.kind}>
        Compose grid
      </Button>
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
        <Inline gap="sm" align="center">
          {composeState.kind === 'composing' && (
            // Determinate when the server reports a percentage; a spinner
            // otherwise, so the operator knows ffmpeg is still ticking.
            composeState.progressPct != null ? (
              <ProgressBar
                value={Math.max(0, Math.min(100, composeState.progressPct))}
                size="sm"
                showRatio={false}
                aria-label="Compose progress"
                data-testid="compose-progress"
                className="w-24"
              />
            ) : (
              <Spinner size="sm" aria-label="Compose progress" data-testid="compose-progress" />
            )
          )}
          {composeButton}
        </Inline>
      }
      footer={
        <Inline gap="sm" align="center" wrap={false} className="min-w-0">
          <Text size="xs" truncate className="font-mono">{id}</Text>
          {composeState.kind === 'failed' && (
            <Text size="xs" tone="danger" truncate data-testid="compose-error">
              {composeState.message}
            </Text>
          )}
        </Inline>
      }
    />
  );
}
