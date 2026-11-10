import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Chip,
  Disclosure,
  Inline,
  PageFrame,
  PageSection,
  SegmentedControl,
  Spinner,
  Stack,
  Switch,
  Text,
} from '@connorhoehn/ui-components/shared';
import { HangoutLayout, StreamVideo, VideoSurface, type HangoutLayoutParticipant } from '@connorhoehn/ui-components/video';
import { api } from '../lib/api';
import { clearToken } from '../lib/storage';
import { useUI } from '../components/UIProvider';
import { useStudioPublisher } from '../hooks/useStudioPublisher';
import { useChannelParticipants } from '../hooks/useChannelParticipants';
import { useRouteBreadcrumbs } from '../hooks/useRouteBreadcrumbs';
import { ChannelCombobox, type ChannelOption } from './studio/ChannelCombobox';
import { StatusStrip, DetailsPanel } from './studio/StatusStrip';
import { PreviewNetworkBadge, PreviewStats } from './studio/PreviewOverlays';

export function Studio({ defaultArn }: { defaultArn?: string } = {}) {
  const { notify } = useUI();
  const breadcrumbs = useRouteBreadcrumbs();
  const [channels, setChannels]       = useState<ChannelOption[]>([]);
  const [selectedArn, setSelectedArn] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [placeholder, setPlaceholder] = useState('Loading channels…');
  const videoRef = useRef<HTMLVideoElement>(null);

  // Per-session participantId. Generated once when the Studio mounts and
  // forwarded to the WHIP endpoint so the multi-tile HangoutLayout (which
  // subscribes via WHEP) can filter the local broadcaster out of the
  // remote-participants list. Without a stable id, the SFU stamps
  // `whip-${Date.now()}` and the Studio can't recognise its own producer.
  const localParticipantId = useMemo(
    () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `studio-${Date.now()}`),
    [],
  );

  const {
    state, captureAndStart, stop, togglePause, setSource, setAudio,
  } = useStudioPublisher({
    selectedArn,
    recEnabled: useMemo(
      () => channels.find(c => c.arn === selectedArn)?.recEnabled ?? false,
      [channels, selectedArn],
    ),
    videoRef,
    localParticipantId,
  });

  // Only subscribe to remote participants while we're actually live —
  // wandering the UI in /studio shouldn't open WHEP fan-outs to every
  // producer on the cluster.
  const remoteParticipants = useChannelParticipants(
    state.publishing ? selectedArn : '',
    localParticipantId,
  );

  const hangoutParticipants = useMemo<HangoutLayoutParticipant[]>(
    () => remoteParticipants
      .filter((rp): rp is typeof rp & { stream: MediaStream } => rp.stream !== null)
      .map(rp => ({
        id: rp.id,
        displayName: rp.id,
        videoElement: <StreamVideo stream={rp.stream} muted={false} />,
      })),
    [remoteParticipants],
  );

  // Load channel list (with one retry on 401, mirroring vanilla behaviour).
  useEffect(() => {
    let cancelled = false;
    async function load(retry = false) {
      try {
        const list = await api.listChannels();
        if (cancelled) return;
        const opts: ChannelOption[] = list.map(c => ({
          ...c,
          name: c.name || c.arn.split('/').pop() || c.arn,
          recEnabled: !!c.recordingConfiguration?.enabled,
        }));
        setChannels(opts);
        setPlaceholder(opts.length ? 'Search channels…' : '(no channels — create one in Channels tab)');
        if (!retry) {
          const urlArn = defaultArn || new URLSearchParams(window.location.search).get('arn');
          if (urlArn && opts.some(c => c.arn === urlArn)) {
            setSelectedArn(urlArn);
          } else {
            const recent = (() => {
              try { return JSON.parse(localStorage.getItem('admin-channel-recent') || '[]') as string[]; }
              catch { return []; }
            })();
            const auto = recent.find((arn: string) => opts.some(c => c.arn === arn));
            if (auto) setSelectedArn(auto);
          }
        }
      } catch (e) {
        const err = e as { status?: number; message: string };
        if (err.status === 401 && !retry) { clearToken(); return load(true); }
        if (cancelled) return;
        setPlaceholder(`(failed to load: ${err.message})`);
        notify(`Failed to load channels: ${err.message}`, 'error');
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [notify]);

  const recEnabled = useMemo(
    () => channels.find(c => c.arn === selectedArn)?.recEnabled ?? false,
    [channels, selectedArn],
  );

  const isBusy = state.publishing || state.phase === 'connecting';
  const primaryDisabled = !selectedArn && !isBusy;
  const primaryVariant = isBusy ? 'danger-solid' : 'primary';
  const primaryLabel = state.phase === 'connecting'
    ? <Inline gap="xs" align="center"><Spinner size="sm" decorative />Connecting</Inline>
    : isBusy ? 'Stop' : 'Go Live';

  function onPrimary() {
    if (state.publishing || state.phase === 'connecting') void stop();
    else void captureAndStart();
  }

  return (
    <PageFrame
      title="Studio"
      breadcrumbs={breadcrumbs}
      actions={
        <Inline gap="sm" align="center">
          {state.publishing && (
            <Button variant={state.paused ? 'primary' : 'secondary'} size="sm" onClick={togglePause}>
              {state.paused ? 'Resume' : 'Pause'}
            </Button>
          )}
          <Button variant={primaryVariant} size="sm" disabled={primaryDisabled} onClick={onPrimary}>
            {primaryLabel}
          </Button>
        </Inline>
      }
    >
      <Stack gap="md">
        <Inline gap="md" align="center">
          <ChannelCombobox
            channels={channels}
            selectedArn={selectedArn}
            onSelect={setSelectedArn}
            placeholder={placeholder}
            disabled={isBusy}
            className="min-w-60 flex-1"
          />
          <SegmentedControl
            aria-label="Source"
            size="sm"
            options={[{ label: 'Camera', value: 'cam' }, { label: 'Screen', value: 'screen' }]}
            value={state.source}
            onChange={v => void setSource(v as typeof state.source)}
          />
          <Inline gap="xs" align="center">
            <Switch size="sm" aria-label="Audio" checked={state.audio} onChange={setAudio} />
            <Text size="sm">Audio</Text>
          </Inline>
        </Inline>

        <VideoSurface
          videoRef={videoRef}
          muted
          label="Studio preview"
          state={state.publishing ? 'ready' : 'empty'}
          placeholder="The preview appears here when you go live"
          className="max-h-[70vh] max-md:max-h-[50vh]"
          bottomLeft={state.stats && <PreviewStats stats={state.stats} paused={state.paused} />}
          topRight={state.stats?.netq && <PreviewNetworkBadge netq={state.stats.netq} />}
        />

        <Inline gap="sm" align="center">
          <StatusStrip state={state} recEnabled={recEnabled} />
          {state.sfuNode && <Chip size="sm" mono title="SFU node serving this publish">{state.sfuNode}</Chip>}
        </Inline>

        <Disclosure summary="Connection details" open={detailsOpen} onToggle={setDetailsOpen} density="compact">
          <DetailsPanel state={state} />
        </Disclosure>

        {state.publishing && hangoutParticipants.length > 0 && (
          <PageSection title="Channel" description="Other participants publishing to this channel" count={hangoutParticipants.length} size="sm">
            <HangoutLayout participants={hangoutParticipants} mode="auto" className="max-h-[40vh]" />
          </PageSection>
        )}
      </Stack>
    </PageFrame>
  );
}
