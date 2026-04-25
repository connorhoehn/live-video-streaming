// Status strip — single live badge, video/audio chips, REC chip, and the
// disclosure button that toggles the connection-details panel.

import type { PublisherState, UiPhase } from '../../hooks/useStudioPublisher';

const PHASE_TO_DOT: Record<UiPhase, string> = {
  idle: 'idle', connecting: 'checking', live: 'live', error: 'err',
};

interface Props {
  state: PublisherState;
  recEnabled: boolean;
  detailsOpen: boolean;
  onToggleDetails: () => void;
}

export function StatusStrip({ state, recEnabled, detailsOpen, onToggleDetails }: Props) {
  const dotClass = PHASE_TO_DOT[state.phase];
  const recordingNow = recEnabled && state.phase === 'live';

  return (
    <div className="status-strip">
      <span className={`badge ${state.phase}`}>
        <span className={`dot ${dotClass}`} />
        <span>{state.badgeText}</span>
      </span>
      <span className="chips">
        {state.hasVideo && <span className="chip">📷 video</span>}
        {state.hasAudio && <span className="chip">🎙 audio</span>}
      </span>
      {recEnabled && (
        <span className={`rec-chip${recordingNow ? ' recording' : ''}`}>
          <span className="rec-dot" />
          <span>{recordingNow ? 'REC' : 'REC configured'}</span>
        </span>
      )}
      <button className="disclosure" onClick={onToggleDetails}>
        Details {detailsOpen ? '▴' : '▾'}
      </button>
    </div>
  );
}

export function DetailsPanel({ state }: { state: PublisherState }) {
  const iceDot = iceDotClass(state.iceState);
  const connDot = connDotClass(state.connState);
  const pubDot = state.pubState === 'published' ? 'live'
    : state.pubState === 'publish-error' ? 'err' : '';
  return (
    <div className="details-panel">
      <div className="grid">
        <div className="k">Connection</div>
        <div className="v"><span className={`dot ${connDot}`} /> <span>{state.connState}</span></div>
        <div className="k">ICE</div>
        <div className="v"><span className={`dot ${iceDot}`} /> <span>{state.iceState}</span></div>
        <div className="k">Publish</div>
        <div className="v"><span className={`dot ${pubDot}`} /> <span>{state.pubState}</span></div>
        <div className="k">Tracks</div>
        <div className="v">{state.trackInfo}</div>
        <div className="k">WHIP resource</div>
        <div className="v">{state.whipResource ?? '–'}</div>
      </div>
    </div>
  );
}

function iceDotClass(s: RTCIceConnectionState): string {
  if (s === 'connected' || s === 'completed') return 'live';
  if (s === 'checking' || s === 'new')        return 'checking';
  if (s === 'failed' || s === 'disconnected' || s === 'closed') return 'err';
  return '';
}
function connDotClass(s: RTCPeerConnectionState): string {
  if (s === 'connected') return 'live';
  if (s === 'connecting' || s === 'new') return 'checking';
  if (s === 'failed' || s === 'disconnected' || s === 'closed') return 'err';
  return '';
}
