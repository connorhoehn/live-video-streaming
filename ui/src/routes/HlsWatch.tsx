import { useEffect, useState } from 'react';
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
  TitledFrame,
} from '@connorhoehn/ui-components/shared';
import { VideoOverlayChip, VideoSurface, type VideoSurfaceState } from '@connorhoehn/ui-components/video';
import { api, type Channel } from '../lib/api';
import { useHls, type HlsPhase } from '../hooks/useHls';
import { useRouteBreadcrumbs } from '../hooks/useRouteBreadcrumbs';

const HLS_SURFACE_STATE: Record<HlsPhase, VideoSurfaceState> = {
  idle: 'empty',
  loading: 'loading',
  live: 'ready',
  failed: 'error',
};

export function HlsWatch({ defaultArn }: { defaultArn?: string } = {}) {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [arn, setArn] = useState('');

  const hls = useHls();
  const breadcrumbs = useRouteBreadcrumbs();

  useEffect(() => {
    let cancelled = false;
    api.listChannels().then(list => {
      if (cancelled) return;
      setChannels(list);
      const preselect = defaultArn || new URLSearchParams(window.location.search).get('arn');
      if (preselect && list.some(c => c.arn === preselect)) {
        setArn(preselect);
        window.setTimeout(() => hls.start(preselect), 0);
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

  const isLive = hls.phase === 'live' || hls.phase === 'loading';

  return (
    <PageFrame
      title="Watch (HLS)"
      description="Low-latency HLS viewer"
      breadcrumbs={breadcrumbs}
      actions={isLive
        ? <Button variant="danger-solid" size="sm" onClick={hls.stop}>Stop</Button>
        : <Button variant="primary" size="sm" disabled={!arn} onClick={() => hls.start(arn)}>Watch (HLS)</Button>}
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
          <Chip size="sm">LL-HLS</Chip>
          {hls.sfuNode && <Chip size="sm" mono title="SFU node serving this playlist">{hls.sfuNode}</Chip>}
        </Inline>

        {loadErr && <InlineAlert tone="error">failed to load channels: {loadErr}</InlineAlert>}

        <VideoSurface
          videoRef={hls.videoRef}
          controls
          label="HLS playback"
          state={HLS_SURFACE_STATE[hls.phase]}
          loadingLabel="Buffering…"
          placeholder="Select a channel and press Watch (HLS)"
          error={hls.error?.slice(0, 80) || 'Playback failed'}
          className="max-h-[75vh]"
          topLeft={hls.phase === 'live' && <VideoOverlayChip tone="success" live>● live (HLS)</VideoOverlayChip>}
        />

        {hls.error && <InlineAlert tone="error">{hls.error}</InlineAlert>}

        <KPIGrid columns={3}>
          <TitledFrame title="Latency" titleStyle="label">
            <KeyValue
              items={[
                { label: 'Glass-to-glass', value: hls.stats.latency, mono: true },
                { label: 'Buffer', value: hls.stats.buffer, mono: true },
              ]}
            />
          </TitledFrame>
          <TitledFrame title="Stream" titleStyle="label">
            <KeyValue
              items={[
                { label: 'Bandwidth', value: hls.stats.bandwidth, mono: true },
                { label: 'Quality', value: hls.stats.level, mono: true },
                { label: 'Dropped frames', value: hls.stats.droppedFrames, mono: true },
              ]}
            />
          </TitledFrame>
          <TitledFrame title="Mode" titleStyle="label">
            <KeyValue
              items={[
                { label: 'Protocol', value: 'LL-HLS', mono: true },
                { label: 'Delivery', value: 'Near real-time (~2-5s)', mono: true },
                { label: 'Playlist', value: `/api/channels/${arn ? encodeURIComponent(arn) : '...'}/hls/playlist.m3u8`, mono: true },
              ]}
            />
          </TitledFrame>
        </KPIGrid>
      </Stack>
    </PageFrame>
  );
}
