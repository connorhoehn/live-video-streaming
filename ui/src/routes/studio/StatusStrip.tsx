import { cn } from '../../lib/cn';
import type { PublisherState, UiPhase } from '../../hooks/useStudioPublisher';

const dotBase = 'inline-block w-2 h-2 rounded-full shrink-0';
const dotStyles: Record<string, string> = {
  idle: 'bg-[#4a5260]',
  checking: 'bg-[var(--accent)] animate-[pulseB_1s_ease-in-out_infinite]',
  live: 'bg-[var(--green)] shadow-[0_0_8px_var(--green)] animate-[pulse_1.6s_ease-in-out_infinite]',
  err: 'bg-[var(--red)]',
  warn: 'bg-[var(--yellow)] animate-[pulseY_1.4s_ease-in-out_infinite]',
};

const PHASE_TO_DOT: Record<UiPhase, string> = {
  idle: 'idle', connecting: 'checking', live: 'live', error: 'err',
};

const badgeColors: Record<UiPhase, string> = {
  idle: 'text-[var(--muted)]',
  connecting: 'text-[var(--accent)]',
  live: 'text-[var(--green)]',
  error: 'text-[var(--red)]',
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
    <div className="flex items-center gap-3 bg-[var(--panel)] border border-[var(--border)] rounded-lg px-3.5 py-2 text-[13px] flex-wrap">
      <span className={cn('inline-flex items-center gap-2 font-medium', badgeColors[state.phase])}>
        <span className={cn(dotBase, dotStyles[dotClass])} />
        <span>{state.badgeText}</span>
      </span>
      <span className="text-[var(--muted)] text-xs inline-flex gap-2">
        {state.hasVideo && <span className="inline-flex items-center gap-1">📷 video</span>}
        {state.hasAudio && <span className="inline-flex items-center gap-1">🎙 audio</span>}
      </span>
      {recEnabled && (
        <span className="inline-flex items-center gap-1.5 bg-[rgba(248,81,73,0.12)] border border-[rgba(248,81,73,0.35)] text-[var(--red)] rounded px-2 py-0.5 text-xs font-semibold">
          <span className={cn('w-[7px] h-[7px] rounded-full bg-[var(--red)]', recordingNow && 'animate-[pulse_1.6s_ease-in-out_infinite] shadow-[0_0_6px_var(--red)]')} />
          <span>{recordingNow ? 'REC' : 'REC configured'}</span>
        </span>
      )}
      <button
        className="ml-auto bg-transparent border border-[var(--border)] text-[var(--muted)] px-2.5 py-1 rounded-[5px] cursor-pointer text-xs hover:text-[var(--text)] hover:bg-[var(--panel2)]"
        onClick={onToggleDetails}
      >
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
    <div className="bg-[var(--panel)] border border-[var(--border)] rounded-lg px-3.5 py-3 text-[13px]">
      <div className="grid grid-cols-[130px_1fr] gap-x-3.5 gap-y-1.5">
        <div className="text-[var(--muted)]">Connection</div>
        <div className="font-mono text-xs break-all"><span className={cn(dotBase, dotStyles[connDot])} /> <span>{state.connState}</span></div>
        <div className="text-[var(--muted)]">ICE</div>
        <div className="font-mono text-xs break-all"><span className={cn(dotBase, dotStyles[iceDot])} /> <span>{state.iceState}</span></div>
        <div className="text-[var(--muted)]">Publish</div>
        <div className="font-mono text-xs break-all"><span className={cn(dotBase, dotStyles[pubDot] || '')} /> <span>{state.pubState}</span></div>
        <div className="text-[var(--muted)]">Tracks</div>
        <div className="font-mono text-xs break-all">{state.trackInfo}</div>
        <div className="text-[var(--muted)]">WHIP resource</div>
        <div className="font-mono text-xs break-all">{state.whipResource ?? '–'}</div>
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
