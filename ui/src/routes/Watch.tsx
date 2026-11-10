// Watch — React/TypeScript port of /public/admin/watch.html. WHEP viewer with
// channel picker, status overlay, debug log, stats card and pod card.

import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Chip,
  FormField,
  Inline,
  InlineAlert,
  KeyValue,
  KPIGrid,
  PageFrame,
  Select,
  Stack,
  Text,
  TitledFrame,
} from '@connorhoehn/ui-components/shared';
import {
  StreamStage,
  StatusStrip,
  StatsCard as UiStatsCard,
  NetworkQualityBadge,
  ReconnectingBanner,
  type PlayerPhase,
  type StreamMetrics,
  type NetworkQuality,
} from '@connorhoehn/ui-components/video';
import { api, type Channel } from '../lib/api';
import { useWhep } from '../hooks/useWhep';
import { useRouteBreadcrumbs } from '../hooks/useRouteBreadcrumbs';
import { DebugLog } from './watch/DebugLog';

export function Watch({ defaultArn }: { defaultArn?: string } = {}) {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [arn, setArn] = useState('');

  // Debug gating: always on for localhost; otherwise require ?debug=1.
  const debugEnabled = useMemo(() => {
    if (typeof window === 'undefined') return false;
    const isLocal = ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
    if (isLocal) return true;
    return new URLSearchParams(window.location.search).get('debug') === '1';
  }, []);

  const whep = useWhep({ debug: debugEnabled });
  const breadcrumbs = useRouteBreadcrumbs();

  // Load channels — auto-start if ?arn= matches.
  useEffect(() => {
    let cancelled = false;
    api.listChannels().then(list => {
      if (cancelled) return;
      setChannels(list);
      const preselect = defaultArn || new URLSearchParams(window.location.search).get('arn');
      if (preselect && list.some(c => c.arn === preselect)) {
        setArn(preselect);
        window.setTimeout(() => { void whep.start(preselect); }, 0);
      }
    }).catch((e: Error) => {
      if (!cancelled) setLoadErr(e.message);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onChannelChange(next: string) {
    setArn(next);
    const u = new URL(window.location.href);
    if (next) u.searchParams.set('arn', next);
    else u.searchParams.delete('arn');
    window.history.replaceState(null, '', u.toString());
  }

  const isLive = whep.phase === 'live' || whep.phase === 'connecting' || whep.phase === 'reconnecting';

  // Map WHEP phase onto the ui-components PlayerPhase taxonomy. The two
  // disagree on the "live" terminology — ui-components calls it 'playing'.
  const playerPhase: PlayerPhase | 'live' | 'reconnecting' =
    whep.phase === 'live' ? 'playing' :
    whep.phase === 'failed' ? 'error' :
    whep.phase === 'reconnecting' ? 'connecting' :
    whep.phase; // 'idle' | 'connecting'

  // Track when playback first goes live so StatusStrip can show a duration
  // counter. Reset when the user stops.
  const [liveSince, setLiveSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (whep.phase === 'live' && liveSince === null) setLiveSince(Date.now());
    if (whep.phase === 'idle' || whep.phase === 'failed') setLiveSince(null);
  }, [whep.phase, liveSince]);
  useEffect(() => {
    if (liveSince === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [liveSince]);
  const durationSec = liveSince ? Math.floor((now - liveSince) / 1000) : undefined;

  const metrics: StreamMetrics | null = whep.stats.bitrateBps > 0
    ? {
        bitrateBps: whep.stats.bitrateBps,
        fps: whep.stats.fps ?? 0,
        resolution: { width: whep.stats.width, height: whep.stats.height },
        packetsLost: whep.stats.packetsLost,
      }
    : null;

  // Map peer-connection + packet-loss rate onto NetworkQuality buckets.
  // Thresholds picked to be visibly responsive in dev (any sustained loss
  // ≥1 pkt/sec drops to medium) while still distinguishing healthy
  // streams. `dead` reserved for an actually-broken peer connection.
  const networkQuality: NetworkQuality | null =
    whep.phase === 'idle' ? null :
    whep.connState.conn === 'failed' || whep.connState.conn === 'disconnected' || whep.connState.conn === 'closed' ? 'dead' :
    whep.stats.packetsLostPerSec >= 10 ? 'poor' :
    whep.stats.packetsLostPerSec >= 1 ? 'medium' :
    'good';

  // Poll concurrent viewer count for the selected channel while we're
  // watching. 5s cadence matches the SFU's session-eviction window.
  const [viewerCount, setViewerCount] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!arn || !isLive) { setViewerCount(undefined); return; }
    let cancelled = false;
    const fetchOnce = () => {
      api.getChannelViewers(arn)
        .then(({ concurrent_viewers }) => { if (!cancelled) setViewerCount(concurrent_viewers); })
        .catch(() => { /* swallow — the badge just stays at last known */ });
    };
    fetchOnce();
    const id = window.setInterval(fetchOnce, 5000);
    return () => { cancelled = true; window.clearInterval(id); };
  }, [arn, isLive]);

  const channelName = channels.find(c => c.arn === arn)?.name || arn.split('/').pop() || undefined;

  return (
    <PageFrame
      title="Watch"
      description="WebRTC (WHEP) viewer"
      breadcrumbs={breadcrumbs}
      actions={isLive
        ? <Button variant="danger-solid" size="sm" onClick={() => { void whep.stop(); }}>Stop</Button>
        : <Button variant="primary" size="sm" disabled={!arn} onClick={() => { void whep.start(arn); }}>Watch</Button>}
    >
      <Stack gap="md">
        <Inline gap="md" align="end">
          <FormField label="Channel" layout="inline">
            {(wiring) => (
              <Select
                {...wiring}
                size="sm"
                wrapperClassName="min-w-64"
                placeholder="— select a channel —"
                value={arn}
                onChange={e => onChannelChange(e.target.value)}
                disabled={isLive}
                options={channels.map(c => ({ value: c.arn, label: c.name || c.arn.split('/').pop() || c.arn }))}
              />
            )}
          </FormField>
          {whep.sfuNode && <Chip size="sm" mono title="SFU node serving this subscription">{whep.sfuNode}</Chip>}
          {arn && <Text size="xs" tone="secondary" className="font-mono">{arn}</Text>}
        </Inline>

        {loadErr && <InlineAlert tone="error">failed to load channels: {loadErr}</InlineAlert>}

        <ReconnectingBanner show={whep.phase === 'reconnecting'} />

        <StreamStage
          stream={whep.stream}
          live={whep.phase === 'live'}
          title={channelName}
          onRetry={arn ? () => { void whep.start(arn); } : undefined}
          placeholder={arn ? undefined : 'Select a channel to watch'}
          {...(viewerCount !== undefined ? { viewerCount } : {})}
        />

        <Inline gap="sm" align="center">
          <StatusStrip
            phase={playerPhase}
            bitrateBps={whep.stats.bitrateBps > 0 ? whep.stats.bitrateBps : undefined}
            duration={durationSec}
            viewerCount={viewerCount}
          />
          {networkQuality && <NetworkQualityBadge quality={networkQuality} />}
        </Inline>

        {whep.phase === 'failed' && whep.error && (
          <InlineAlert tone="error">{whep.error.slice(0, 200)}</InlineAlert>
        )}

        <KPIGrid columns={3}>
          <TitledFrame title="Connection" titleStyle="label">
            <KeyValue
              items={[
                { label: 'ICE', value: whep.connState.ice, mono: true },
                { label: 'DTLS', value: whep.stats.dtlsState, mono: true },
                { label: 'Peer', value: whep.connState.conn, mono: true },
              ]}
            />
          </TitledFrame>
          <UiStatsCard metrics={metrics} />
          <TitledFrame title="Pod" titleStyle="label">
            <KeyValue
              items={[
                { label: 'Serving', value: whep.pod.nodeId ?? '—', mono: true },
                { label: 'WHEP endpoint', value: whep.pod.url ?? '—', mono: true },
              ]}
            />
          </TitledFrame>
        </KPIGrid>

        {debugEnabled && <DebugLog entries={whep.log} />}
      </Stack>
    </PageFrame>
  );
}
