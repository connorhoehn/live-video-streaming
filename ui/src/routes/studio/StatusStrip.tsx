import { Chip, Inline, KeyValue, StatusPill, type StatusPillTone } from '@connorhoehn/ui-components/shared';
import { RecordingChip } from '@connorhoehn/ui-components/video';
import type { PublisherState, UiPhase } from '../../hooks/useStudioPublisher';

const PHASE_TONE: Record<UiPhase, StatusPillTone> = {
  idle: 'neutral',
  connecting: 'pending',
  live: 'success',
  error: 'danger',
};

interface Props {
  state: PublisherState;
  recEnabled: boolean;
}

/** The publisher's phase, which tracks it is sending, and whether it records. */
export function StatusStrip({ state, recEnabled }: Props) {
  const recordingNow = recEnabled && state.phase === 'live';
  return (
    <Inline gap="sm" align="center">
      <StatusPill tone={PHASE_TONE[state.phase]} label={state.badgeText} />
      {state.hasVideo && <Chip size="sm">video</Chip>}
      {state.hasAudio && <Chip size="sm">audio</Chip>}
      <RecordingChip armed={recEnabled} active={recordingNow} />
    </Inline>
  );
}

/** The peer connection's internals, for debugging a publish that will not come up. */
export function DetailsPanel({ state }: { state: PublisherState }) {
  return (
    <KeyValue
      aria-label="Connection details"
      items={[
        { label: 'Connection', value: <StatusPill variant="text" tone={connTone(state.connState)} label={state.connState} /> },
        { label: 'ICE', value: <StatusPill variant="text" tone={iceTone(state.iceState)} label={state.iceState} /> },
        { label: 'Publish', value: <StatusPill variant="text" tone={pubTone(state.pubState)} label={state.pubState} /> },
        { label: 'Tracks', value: state.trackInfo, mono: true },
        { label: 'WHIP resource', value: state.whipResource ?? '–', mono: true },
      ]}
    />
  );
}

function pubTone(s: PublisherState['pubState']): StatusPillTone {
  if (s === 'published') return 'success';
  if (s === 'publish-error') return 'danger';
  return 'neutral';
}
function iceTone(s: RTCIceConnectionState): StatusPillTone {
  if (s === 'connected' || s === 'completed') return 'success';
  if (s === 'checking' || s === 'new') return 'pending';
  if (s === 'failed' || s === 'disconnected' || s === 'closed') return 'danger';
  return 'neutral';
}
function connTone(s: RTCPeerConnectionState): StatusPillTone {
  if (s === 'connected') return 'success';
  if (s === 'connecting' || s === 'new') return 'pending';
  if (s === 'failed' || s === 'disconnected' || s === 'closed') return 'danger';
  return 'neutral';
}
